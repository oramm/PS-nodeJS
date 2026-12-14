import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import LetterRepository from '../LetterRepository';

jest.mock('../../tools/ToolsDb', () => ({
    __esModule: true,
    default: { getQueryCallbackAsync: jest.fn(), executeSQL: jest.fn(), sqlToString: (v: unknown) => v },
}));

const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
const execute = ToolsDb.executeSQL as jest.Mock;
const conn = {} as mysql.PoolConnection;
const repository = new LetterRepository();

/** Baza: wiersz pisma (albo brak) i ewentualne wczesniejsze zdarzenie APPROVED. */
function database(letter: { Status: string | null; IsOur: number } | undefined, hasApprovedEvent = false) {
    query.mockImplementation(async (sql: string, usedConn: unknown) => {
        expect(usedConn).toBe(conn);
        if (sql.includes('FROM Letters')) return letter ? [letter] : [];
        if (sql.includes('FROM LetterEvents')) return hasApprovedEvent ? [{ Id: 1 }] : [];
        throw new Error('nieoczekiwane zapytanie: ' + sql);
    });
    execute.mockResolvedValue({ affectedRows: 1, insertId: 9 });
}

const updates = () => execute.mock.calls.filter(([sql]) => sql.includes('UPDATE Letters'));
const events = () => execute.mock.calls.filter(([sql]) => sql.includes('INSERT INTO LetterEvents'));

beforeEach(() => {
    query.mockReset();
    execute.mockReset();
});

describe('reguła zatwierdzenia pisma (LetterRepository.approve)', () => {
    it('pismo bez statusu: status, autor i zdarzenie APPROVED z komentarzem, pod blokadą wiersza', async () => {
        database({ Status: null, IsOur: 1 });

        await expect(repository.approve(6889, 125, 'Zatwierdzone podpisem', conn)).resolves.toEqual({
            approved: true,
            eventAdded: true,
            status: 'Zatwierdzony',
        });

        expect(query.mock.calls[0][0]).toContain('FOR UPDATE');
        expect(query.mock.calls[0][1]).toBe(conn);
        expect(updates()).toHaveLength(1);
        expect(updates()[0][1]).toEqual([125, 6889]);
        expect(events()[0][1]).toEqual([6889, 125, 'APPROVED', 'Zatwierdzone podpisem']);
        expect(events()[0][2]).toBe(conn);
    });

    it('pismo bez statusu, ale ze starym zdarzeniem APPROVED: tylko status i autor, bez drugiego zdarzenia', async () => {
        database({ Status: '', IsOur: 1 }, true);

        await expect(repository.approve(6990, 125, null, conn)).resolves.toEqual({
            approved: true,
            eventAdded: false,
            status: 'Zatwierdzony',
        });

        expect(updates()).toHaveLength(1);
        expect(events()).toHaveLength(0);
    });

    it.each(['Zatwierdzony', 'Wysłany'])('status %s: nic się nie zmienia', async (Status) => {
        database({ Status, IsOur: 1 }, true);

        await expect(repository.approve(6889, 125, null, conn)).resolves.toEqual({
            approved: false,
            eventAdded: false,
            status: Status,
        });

        expect(execute).not.toHaveBeenCalled();
    });

    it('Zatwierdzony bez żadnego APPROVED (status wpisany wprost, przerwane zatwierdzenie): dopisuje zdarzenie', async () => {
        database({ Status: 'Zatwierdzony', IsOur: 1 });

        await expect(repository.approve(6889, 125, null, conn)).resolves.toMatchObject({ approved: true, eventAdded: true });

        expect(updates()[0][2]).toBe(conn);
        expect(events()).toHaveLength(1);
    });

    it.each(['Do poprawy', 'Zmieniony', 'Utworzony'])(
        'z %s ponowne zatwierdzenie dodaje zdarzenie, także gdy dawne APPROVED już jest',
        async (Status) => {
            database({ Status, IsOur: 1 }, true);

            await expect(repository.approve(6889, 125, null, conn)).resolves.toMatchObject({
                approved: true,
                eventAdded: true,
            });

            expect(updates()).toHaveLength(1);
            expect(events()).toHaveLength(1);
        }
    );

    it('pismo przychodzące i brak pisma: nic', async () => {
        database({ Status: null, IsOur: 0 });
        await expect(repository.approve(1, 125, null, conn)).resolves.toMatchObject({ approved: false });
        database(undefined);
        await expect(repository.approve(2, 125, null, conn)).resolves.toMatchObject({ approved: false });

        expect(execute).not.toHaveBeenCalled();
    });

    describe('editedFrom: status sprzed edycji (edit() zapisał już Zatwierdzony)', () => {
        it('edycja pisma już zatwierdzonego nie dopisuje drugiego APPROVED', async () => {
            database({ Status: 'Zatwierdzony', IsOur: 1 }, true);

            await expect(repository.approve(6889, 125, null, conn, 'Zatwierdzony')).resolves.toMatchObject({
                approved: false,
                eventAdded: false,
            });

            expect(execute).not.toHaveBeenCalled();
        });

        it('świadome przejście Wysłany -> Zatwierdzony w edycji daje zdarzenie', async () => {
            database({ Status: 'Zatwierdzony', IsOur: 1 }, true);

            await expect(repository.approve(6889, 125, null, conn, 'Wysłany')).resolves.toMatchObject({
                approved: true,
                eventAdded: true,
            });

            expect(events()).toHaveLength(1);
        });

        it('z pustego statusu (null) bez wcześniejszego APPROVED: zdarzenie; z istniejącym: bez', async () => {
            database({ Status: 'Zatwierdzony', IsOur: 1 }, false);
            await expect(repository.approve(6889, 125, null, conn, null)).resolves.toMatchObject({ eventAdded: true });

            execute.mockClear();
            database({ Status: 'Zatwierdzony', IsOur: 1 }, true);
            await expect(repository.approve(6889, 125, null, conn, '')).resolves.toMatchObject({
                approved: true,
                eventAdded: false,
            });
            expect(events()).toHaveLength(0);
        });
    });
});
