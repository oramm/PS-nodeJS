jest.mock('../LetterDispatchGuard', () => ({ withMutableLetter: (_id: unknown, work: () => unknown) => work() }));
import { OAuth2Client } from 'google-auth-library';

/**
 * Edycja pełnym formularzem zapisuje już "Zatwierdzony" (edit()), zanim przyjdzie krok
 * zatwierdzenia. O tym, czy to NOWE zatwierdzenie, decyduje status sprzed edycji.
 */

const findEditContextById = jest.fn();
const editInDb = jest.fn();

jest.mock('../../tools/ToolsDb', () => ({
    __esModule: true,
    default: {
        transaction: async (callback: (conn: unknown) => Promise<unknown>) => callback({}),
        sqlToString: (value: unknown) => value,
    },
}));

jest.mock('../../contracts/milestones/consolidation/ConsolidationWriteGuardController', () => ({
    __esModule: true,
    default: { letterEdit: async (_id: unknown, _cases: unknown[], action: (conn: unknown) => Promise<unknown>) => action({}) },
}));

jest.mock('../LetterRepository', () => ({
    __esModule: true,
    default: class {
        editInDb = editInDb;
        findEditContextById = findEditContextById;
    },
}));

jest.mock('../../tools/ToolsMail', () => ({
    __esModule: true,
    default: { sendServerErrorReport: jest.fn() },
}));

import LettersController from '../LettersController';
import OurLetter from '../OurLetter';

const auth = {} as OAuth2Client;
const userData = { systemRoleName: 'ENVI_EMPLOYEE', enviId: 125 } as any;

const dbContext = (status: string | null) => ({
    id: 6889,
    projectId: null,
    isOur: true,
    number: '6889',
    description: 'Opis',
    creationDate: '2026-07-30',
    registrationDate: '2026-07-30',
    status,
    gdDocumentId: 'doc-1',
    gdFolderId: 'letter-folder-1',
    entityKeys: [],
});

const makeLetter = (status: string) => {
    const letter = Object.create(OurLetter.prototype);
    return Object.assign(letter, {
        id: 6889,
        number: 6889,
        description: 'Opis',
        status,
        _cases: [],
        _entitiesMain: [],
        _entitiesCc: [],
    });
};

let approveLetter: jest.SpyInstance;

beforeEach(() => {
    jest.clearAllMocks();
    editInDb.mockResolvedValue({});
    approveLetter = jest.spyOn(LettersController, 'approveLetter').mockResolvedValue(undefined);
    jest.spyOn(LettersController.getInstance() as any, 'registerApprovedDocumentation').mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

describe('editLetter — zatwierdzenie przy zmianie statusu', () => {
    it.each([
        ['Zatwierdzony', 'Zatwierdzony'],
        ['Wysłany', 'Wysłany'],
        ['Do poprawy', 'Do poprawy'],
        [null, ''],
    ])('przekazuje regule status sprzed edycji (%s)', async (before, expected) => {
        findEditContextById.mockResolvedValue(dbContext(before));

        await LettersController.editLetter(makeLetter('Zatwierdzony'), [], userData, ['status'], auth);

        expect(approveLetter).toHaveBeenCalledTimes(1);
        expect(approveLetter.mock.calls[0][2]).toBe(expected);
    });

    it('błąd Dysku nie gubi zatwierdzenia: jest zapisane, zanim trasa odda błąd', async () => {
        findEditContextById.mockResolvedValue(dbContext('Do poprawy'));
        const letter = makeLetter('Zatwierdzony');
        letter.editLetterGdElements = jest.fn().mockRejectedValue(new Error('429'));

        await expect(
            LettersController.editLetter(letter, [], userData, ['status', 'creationDate'], auth)
        ).rejects.toThrow('429');

        expect(approveLetter).toHaveBeenCalledTimes(1);
    });

    it('błąd zatwierdzenia wraca do wołającego, ale nie przerywa dalszych kroków edycji', async () => {
        findEditContextById.mockResolvedValue(dbContext('Do poprawy'));
        approveLetter.mockRejectedValue(new Error('blokada'));
        const letter = makeLetter('Zatwierdzony');
        letter.editLetterGdElements = jest.fn().mockResolvedValue(undefined);

        await expect(
            LettersController.editLetter(letter, [], userData, ['status', 'creationDate'], auth)
        ).rejects.toThrow('blokada');

        expect(letter.editLetterGdElements).toHaveBeenCalledTimes(1);
    });

    it('nie zatwierdza, gdy status się nie zmienia w tej edycji albo nie jest Zatwierdzony', async () => {
        findEditContextById.mockResolvedValue(dbContext('Utworzony'));

        await LettersController.editLetter(makeLetter('Do poprawy'), [], userData, ['status'], auth);
        await LettersController.editLetter(makeLetter('Zatwierdzony'), [], userData, ['description'], auth);

        expect(approveLetter).not.toHaveBeenCalled();
    });
});
