import { SystemRoleName, UserData } from '../../../types/sessionTypes';

jest.mock('../../../tools/ToolsDb');
jest.mock('../../../persons/PersonsController');

import ToolsDb from '../../../tools/ToolsDb';
import PersonsController from '../../../persons/PersonsController';
import IncomingMail from '../IncomingMail';
import IncomingMailsController from '../IncomingMailsController';
import CorrespondenceController from '../CorrespondenceController';

/**
 * Idempotencja skanu skrzynki stoi na jednym `UNIQUE (MessageId)` i na tym, że duplikat klucza
 * jest normalnym wynikiem, a nie awarią. Jeśli to się zepsuje — czy przez zdjęcie ograniczenia,
 * czy przez połknięcie błędu jako sukcesu — powtórzony skan założy drugą kopertę i drugie pismo.
 */

const USER: UserData = {
    enviId: 614,
    googleId: 'g-614',
    systemEmail: 'agent@ps.envi.com.pl',
    userName: 'Agent PS',
    picture: '',
    systemRoleName: SystemRoleName.ENVI_EMPLOYEE,
    systemRoleId: 3,
} as UserData;

const MESSAGE_ID = '<zapytanie-2026-07-31@nadawca.example>';

function makeMail() {
    return new IncomingMail({
        messageId: MESSAGE_ID,
        account: 'envi',
        subject: 'Zapytanie o termin',
        body: 'Treść wiadomości',
        from: 'nadawca@example.com',
        to: 'marek@envi.com.pl',
        date: '2026-07-31 09:15:00',
    });
}

/** Błąd, którym MariaDB odpowiada na powtórzony MessageId */
function duplicateEntryError() {
    return Object.assign(new Error('Duplicate entry'), {
        code: 'ER_DUP_ENTRY',
        errno: 1062,
    });
}

beforeEach(() => {
    (PersonsController.getPersonFromSessionUserData as jest.Mock).mockResolvedValue(
        { id: 614, name: 'Agent', surname: 'PS' }
    );
});

test('pierwsza rejestracja maila zakłada kopertę', async () => {
    (ToolsDb.addInDb as jest.Mock).mockImplementation(async (_table, object) => {
        object.id = 41;
        return object;
    });

    const result = await IncomingMailsController.register(makeMail(), USER);

    expect(result.isNew).toBe(true);
    expect(result.mail.id).toBe(41);
    expect(result.mail.editorId).toBe(614);
});

test('powtórzony mail nie zakłada drugiej koperty i wraca jako pominięcie', async () => {
    (ToolsDb.addInDb as jest.Mock).mockRejectedValue(duplicateEntryError());
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValue([
        {
            Id: 41,
            MessageId: MESSAGE_ID,
            Account: 'envi',
            Subject: 'Zapytanie o termin',
            Body: 'Treść wiadomości',
            From: 'nadawca@example.com',
            To: 'marek@envi.com.pl',
            Date: '2026-07-31 09:15:00',
            EditorId: 614,
            LastUpdated: '2026-07-31 09:20:00',
            LettersCount: 1,
        },
    ]);

    const result = await IncomingMailsController.register(makeMail(), USER);

    // isNew=false to sygnał dla wywołującego, żeby NIE rejestrował pisma drugi raz
    expect(result.isNew).toBe(false);
    expect(result.mail.id).toBe(41);
    expect(result.mail._lettersCount).toBe(1);
});

test('data bez strefy trafia do bazy dosłownie, bez przesunięcia o offset maszyny', () => {
    expect(IncomingMail.toSqlDateTime('2026-07-31 09:15:00')).toBe(
        '2026-07-31 09:15:00'
    );
    expect(IncomingMail.toSqlDateTime('2026-07-31T09:15:00.000Z')).toBe(
        '2026-07-31 09:15:00'
    );
});

test('błąd inny niż duplikat klucza nie udaje pominięcia', async () => {
    (ToolsDb.addInDb as jest.Mock).mockRejectedValue(
        Object.assign(new Error('Connection lost'), { errno: 2013 })
    );

    await expect(
        IncomingMailsController.register(makeMail(), USER)
    ).rejects.toThrow('Connection lost');
});

describe('wiersz założony przez synchronizację poczty (AgentRegisteredAt NULL)', () => {
    const syncRow = (agentRegisteredAt: string | null, lettersCount = 0) => ({
        Id: 77, MessageId: MESSAGE_ID, Account: 'envi', Subject: 'Zapytanie', Body: '', From: 'a@b.pl', To: 'c@d.pl',
        Date: '2026-07-31 09:15:00', EditorId: null, AgentRegisteredAt: agentRegisteredAt, LettersCount: lettersCount,
    });

    beforeEach(() => {
        (ToolsDb.addInDb as jest.Mock).mockRejectedValue(duplicateEntryError());
    });

    test('pierwszy register przejmuje wiersz i widzi mail jako nowy', async () => {
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockClear();
        (ToolsDb.getQueryCallbackAsync as jest.Mock)
            .mockResolvedValueOnce([syncRow(null)])
            .mockResolvedValueOnce([{ 1: 1 }]) // korespondencja skrzynki: agent systemowy ją czyta
            .mockResolvedValueOnce({ affectedRows: 1 });
        const result = await IncomingMailsController.register(makeMail(), USER);
        expect(result.isNew).toBe(true);
        // pkt 16: przejęcie atomowe z warunkiem braku pisma w tej samej instrukcji
        const claim = (ToolsDb.getQueryCallbackAsync as jest.Mock).mock.calls[2];
        expect(claim[0]).toMatch(/AgentRegisteredAt IS NULL AND NOT EXISTS \(SELECT 1 FROM Letters WHERE Letters.IncomingMailId = \?\)/);
        expect(claim[2]).toEqual([614, 77, 77]);
    });

    test('drugi register (przejęcie przegrane) widzi mail jako przerobiony', async () => {
        (ToolsDb.getQueryCallbackAsync as jest.Mock)
            .mockResolvedValueOnce([syncRow(null)])
            .mockResolvedValueOnce([{ 1: 1 }])
            .mockResolvedValueOnce({ affectedRows: 0 });
        expect((await IncomingMailsController.register(makeMail(), USER)).isNew).toBe(false);
    });

    test('mail z pismem albo już przejęty nie jest nowy i nie dotyka bazy zapisem', async () => {
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockClear();
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValueOnce([syncRow(null, 1)]).mockResolvedValueOnce([{ 1: 1 }]);
        expect((await IncomingMailsController.register(makeMail(), USER)).isNew).toBe(false);
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValueOnce([syncRow('2026-07-31 10:00:00')]).mockResolvedValueOnce([{ 1: 1 }]);
        expect((await IncomingMailsController.register(makeMail(), USER)).isNew).toBe(false);
        // tylko odczyty: wiersz i reguła ochrony korespondencji, bez UPDATE
        expect((ToolsDb.getQueryCallbackAsync as jest.Mock).mock.calls.every(([sql]) => /^\s*SELECT/i.test(sql))).toBe(true);
    });

    test('pkt 4: osoba bez dostepu do skrzynki dostaje przy duplikacie tylko id i isNew:false (bez liczby pism i koperty)', async () => {
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValueOnce([syncRow(null, 2)]);
        const spy = jest.spyOn(CorrespondenceController, 'canReadMail').mockResolvedValue(false);
        const result = await IncomingMailsController.register(makeMail(), USER);
        expect(JSON.parse(JSON.stringify(result))).toEqual({ isNew: false, mail: { id: 77 } });
        spy.mockRestore();
    });
});
