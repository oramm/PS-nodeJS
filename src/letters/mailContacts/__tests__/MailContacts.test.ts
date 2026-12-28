jest.mock('../../../tools/ToolsDb', () => ({ __esModule: true, default: { getQueryCallbackAsync: jest.fn(), sqlToString: (v: string) => v ?? '' } }));
jest.mock('../../../ai/aiTasks', () => ({ complete: jest.fn() }));
jest.mock('../../../entities/EntitiesController', () => ({ __esModule: true, default: { find: jest.fn(), edit: jest.fn(), add: jest.fn() } }));
jest.mock('../../../persons/PersonsController', () => ({ __esModule: true, default: { addFromDto: jest.fn(), editFromDto: jest.fn() } }));
jest.mock('../../../repositories/NamedLockRepository', () => ({ __esModule: true, default: class { tryLock = async () => ({ release }) } }));
import { complete } from '../../../ai/aiTasks';
import EntitiesController from '../../../entities/EntitiesController';
import PersonsController from '../../../persons/PersonsController';
import ToolsDb from '../../../tools/ToolsDb';
import { contactsFromMails } from '../MailContacts';

const release = jest.fn();
const model = complete as jest.Mock;
const entity = EntitiesController as jest.Mocked<typeof EntitiesController>;
const person = PersonsController as jest.Mocked<typeof PersonsController>;
let db: { sender: string; body: string; wrote: number; people: any[]; entities: any[]; colleagues: any[]; removed: boolean };
let saved: any[][];
beforeEach(() => {
    jest.clearAllMocks();
    saved = [];
    db = { sender: 'Jan Łoś <jan@testbud.pl>', body: 'Jan Łoś\nKierownik\ntel. 501 222 333\nTestbud S.A.\nNIP 1234563218', wrote: 1, people: [], entities: [], colleagues: [], removed: false };
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async (sql: string, _conn: unknown, params: any[]) => {
        if (sql.startsWith('INSERT INTO MailContactChecks')) { saved.push(params[0]); return []; }
        if (sql.includes('LEFT JOIN MailContactChecks')) return [{ id: 1, sender: db.sender, date: new Date('2026-12-28T10:00:00Z') }];
        if (sql.includes('EXISTS(SELECT 1 FROM IncomingMails')) return [{ wrote: db.wrote, letter: 0, domain: 0 }];
        if (sql.startsWith('SELECT 1 FROM MailContactChecks')) return db.removed ? [{}] : [];
        if (sql.startsWith('SELECT Body')) return [{ body: db.body }];
        if (sql.startsWith('SELECT DISTINCT e.Id')) return db.colleagues;
        if (sql.startsWith('SELECT Id id, Name name, TaxNumber')) return db.entities;
        if (sql.startsWith('SELECT Id id FROM Entities WHERE Name=')) return [{ id: 54 }];
        if (sql.includes('LOCATE(?, LOWER(p.Email))')) return db.people;
        return [];
    });
    model.mockResolvedValue(JSON.stringify({ name: 'Jan', surname: 'Łoś', position: 'Kierownik', cellphone: '501 222 333', company: 'Testbud S.A.', nip: '1234563218' }));
    entity.add.mockResolvedValue({ id: 70 } as any);
    person.addFromDto.mockResolvedValue({ id: 90 } as any);
});
const run = () => contactsFromMails(Date.now() + 5000);

test('nowy nadawca z nowej firmy: podmiot i osoba bez konta w systemie', async () => {
    await run();
    expect(entity.add).toHaveBeenCalledWith({ name: 'Testbud S.A.', taxNumber: '1234563218' });
    const dto = person.addFromDto.mock.calls[0][0] as any;
    expect(dto).toMatchObject({ name: 'Jan', surname: 'Łoś', email: 'jan@testbud.pl', _entity: { id: 70 } });
    expect(dto.systemRoleId ?? dto.systemEmail).toBeUndefined();
    expect(saved).toEqual([[1, 'jan@testbud.pl', 90, 70, true, 'dodano podmiot „Testbud S.A.”; dodano osobę']]);
    expect(release).toHaveBeenCalled();
});
test('istniejąca osoba i firma dostają tylko brakujące dane', async () => {
    db.people = [{ id: 5, name: 'Jan', surname: 'Łoś', position: 'Dyrektor', cellphone: '', phone: '', email: 'jan@testbud.pl', entityId: 7, entity: 'TESTBUD SA' }];
    db.entities = [{ id: 7, name: 'TESTBUD SA', nip: null }];
    db.colleagues = [{ id: 7, name: 'TESTBUD SA' }];
    entity.find.mockResolvedValue([{ id: 7, name: 'TESTBUD SA', address: 'Stary adres' }] as any);
    await run();
    expect(entity.edit).toHaveBeenCalledWith({ id: 7, name: 'TESTBUD SA', address: 'Stary adres', taxNumber: '1234563218' });
    expect(person.editFromDto).toHaveBeenCalledWith(expect.objectContaining({ position: 'Dyrektor', cellphone: '501 222 333' }), ['cellphone']);
    expect(person.addFromDto).not.toHaveBeenCalled();
});
test('kilka podmiotów z tą domeną: osoba bez firmy, podmiot nie powstaje', async () => {
    model.mockResolvedValue(JSON.stringify({ name: 'Jan', surname: 'Łoś' }));
    db.colleagues = [{ id: 1, name: 'Gmina' }, { id: 2, name: 'Urząd' }];
    await run();
    expect(entity.add).not.toHaveBeenCalled();
    expect((person.addFromDto.mock.calls[0][0] as any)._entity).toEqual({ id: 54 });
});
test('obcy nadawca i robot nie są ani dodawani, ani czytani przez model', async () => {
    db.wrote = 0;
    await run();
    db.wrote = 1;
    db.sender = 'Google <noreply@google.com>';
    await run();
    expect(model).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
});
test('skasowany kontakt nie wraca, a mail bez modelu czeka na następny przebieg', async () => {
    db.removed = true;
    await run();
    expect(model).not.toHaveBeenCalled();
    expect(person.addFromDto).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    db.removed = false;
    model.mockRejectedValue(new Error('limit'));
    jest.spyOn(console, 'error').mockImplementation();
    await run();
    expect(saved).toHaveLength(1);
});
