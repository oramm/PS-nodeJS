jest.mock('../../../tools/ToolsDb', () => ({ __esModule: true, default: { getQueryCallbackAsync: jest.fn(), sqlToString: (v: string) => v ?? '' } }));
jest.mock('../../../persons/PersonsController', () => ({ __esModule: true, default: { editFromDto: jest.fn() } }));
jest.mock('../../../mailboxes/MailboxController', () => ({ __esModule: true, default: { readableMailboxIds: async () => [1] } }));
jest.mock('../../incomingMails/CorrespondenceController', () => ({ CorrespondenceError: class extends Error { constructor(message: string, readonly status: number) { super(message); } } }));
const visibleMessage = jest.fn();
jest.mock('../../incomingMails/CorrespondenceRepository', () => ({ __esModule: true, default: class { visibleMessage = visibleMessage; } }));
jest.mock('../MailContacts', () => ({ NO_COMPANY: 'brak', findEntity: jest.fn(async (address: string) => ({ found: address.endsWith('@gmina.pl') ? { id: 7, name: 'Gmina' } : undefined })) }));
import PersonsController from '../../../persons/PersonsController';
import ToolsDb from '../../../tools/ToolsDb';
import { decideContact, suggestContacts } from '../ContactSuggestions';

const user = { enviId: 3 } as any;
let mail: any, person: any, writes: [string, any][];
beforeEach(() => {
    jest.clearAllMocks();
    visibleMessage.mockResolvedValue({ id: 5 });
    writes = [];
    person = { id: 1, name: 'Anna', surname: 'Nowak', email: 'Anna@gmina.pl, a2@gmina.pl', entityId: 7, entity: 'Gmina' };
    mail = { sender: 'Jan <jan@gmina.pl>', recipients: '"Zięba, Anna" <a.zieba@gmina.pl>, nysa.ik@envi.com.pl, a2@gmina.pl', cc: 'noreply@gmina.pl, urzad@gmina.pl, pominiety@x.pl, nowak@op.pl', body: '', checked: null };
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async (sql: string, _c: unknown, params: any) => {
        if (/^(INSERT|DELETE)/.test(sql)) { writes.push([sql, params]); return []; }
        if (sql.includes('FROM IncomingMails')) return [mail];
        if (sql.includes('FROM Persons WHERE Id=?')) return person ? [person] : [];
        if (sql.includes('FROM Persons')) return [person];
        if (sql.includes('FROM Entities')) return [{ id: 7, name: 'Gmina', email: 'urzad@gmina.pl' }, { id: 54, name: 'brak', email: null }];
        if (sql.includes('FROM ContactAddresses')) return [{ address: 'pominiety@x.pl' }];
        return [];
    });
});

test('tylko odbiorcy spoza ENVI, kontaktów i pominiętych, z propozycją danych', async () => {
    expect(await suggestContacts(user, 5)).toEqual({ noCompanyId: 54, items: [
        { address: 'a.zieba@gmina.pl', name: 'Anna', surname: 'Zięba', entity: { id: 7, name: 'Gmina' }, similar: [] },
        { address: 'nowak@op.pl', name: '', surname: '', entity: null, similar: [{ id: 1, name: 'Anna', surname: 'Nowak', entity: 'Gmina' }] },
    ] });
});
test('nadawcę podpowiada dopiero, gdy automat już sprawdził mail i go nie dodał', async () => {
    mail.checked = 5;
    expect((await suggestContacts(user, 5)).items.map(i => i.address)).toContain('jan@gmina.pl');
});
test('cudza wiadomość to 404', async () => {
    visibleMessage.mockResolvedValue(undefined);
    await expect(suggestContacts(user, 5)).rejects.toMatchObject({ status: 404 });
});
test('kolejny adres osoby nie zmienia adresu w kontaktach', async () => {
    await decideContact(user, { address: 'Nowak@op.pl', personId: 1 });
    expect(writes).toEqual([[expect.stringContaining('INSERT INTO ContactAddresses'), [['nowak@op.pl', 1, 3]]]]);
    expect(PersonsController.editFromDto).not.toHaveBeenCalled();
});
test('osoba bez adresu dostaje go w zwykłym polu', async () => {
    person.email = null;
    await decideContact(user, { address: 'nowak@op.pl', personId: 1 });
    expect(PersonsController.editFromDto).toHaveBeenCalledWith(expect.objectContaining({ email: 'nowak@op.pl', _entity: { id: 7 } }), ['email']);
    expect(writes).toEqual([]);
});
test('pominięcie i cofnięcie nie ruszają adresu przypisanego osobie', async () => {
    await decideContact(user, { address: 'x@y.pl', personId: null });
    await decideContact(user, { address: 'x@y.pl', undo: true });
    expect(writes[0][0]).toContain('INSERT IGNORE');
    expect(writes[1][0]).toContain('PersonId IS NULL');
});
test('złe dane i nieistniejąca osoba', async () => {
    await expect(decideContact(user, { address: 'x', personId: null })).rejects.toMatchObject({ status: 400 });
    await expect(decideContact(user, { address: 'x@y.pl' })).rejects.toMatchObject({ status: 400 });
    person = undefined;
    await expect(decideContact(user, { address: 'x@y.pl', personId: 9 })).rejects.toMatchObject({ status: 404 });
});
