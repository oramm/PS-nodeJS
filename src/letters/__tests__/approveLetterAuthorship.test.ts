import { SystemRoleName, UserData } from '../../types/sessionTypes';

jest.mock('../../persons/PersonsController');

import LettersController from '../LettersController';
import PersonsController from '../../persons/PersonsController';
import ToolsDb from '../../tools/ToolsDb';
import LetterRepository from '../LetterRepository';

const APPROVER = {
    id: 125,
    name: 'Marek',
    surname: 'Gazda',
} as any;

const APPROVER_SESSION: UserData = {
    enviId: 125,
    googleId: 'g-125',
    systemEmail: 'oramwp@gmail.com',
    userName: 'Marek Gazda',
    picture: '',
    systemRoleName: SystemRoleName.ENVI_EMPLOYEE,
    systemRoleId: 3,
} as UserData;

/** Pismo zarejestrowane bezgłowo przez konto agenta — autorem wiersza jest agent (614). */
const agentRegisteredLetter = () =>
    ({
        id: 6166,
        editorId: 614,
        status: 'Utworzony',
        _editor: { id: 614, name: 'Agent', surname: 'automatyczny' },
    } as any);

describe('approveLetter — stan obiektu pisma mówi prawdę z bazy', () => {
    let edit: jest.SpyInstance;
    let approve: jest.SpyInstance;
    const conn = {} as any;

    beforeEach(() => {
        jest.clearAllMocks();
        (
            PersonsController.getPersonFromSessionUserData as jest.Mock
        ).mockResolvedValue(APPROVER);
        jest.spyOn(ToolsDb, 'transaction').mockImplementation(((cb: any) =>
            cb(conn)) as any);
        approve = jest
            .spyOn(LetterRepository.prototype, 'approve')
            .mockResolvedValue({
                approved: true,
                eventAdded: true,
                status: 'Zatwierdzony',
            });
        edit = jest
            .spyOn(LettersController, 'edit')
            .mockResolvedValue(undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    it('zatwierdza regułą z repozytorium w transakcji, na osobę zatwierdzającą, i nie ufa statusowi z ciała żądania', async () => {
        const letter = agentRegisteredLetter();
        letter.status = 'Wysłany'; // deklaracja klienta nie ma znaczenia

        await LettersController.approveLetter(letter, APPROVER_SESSION);

        expect(approve).toHaveBeenCalledWith(6166, 125, null, conn, undefined);
        expect(letter.status).toBe('Zatwierdzony');
    });

    it('przepisuje autora z agenta na człowieka, który zatwierdził, i podaje zdarzenie APPROVED', async () => {
        const letter = agentRegisteredLetter();

        await LettersController.approveLetter(letter, APPROVER_SESSION);

        expect(letter.editorId).toBe(125);
        expect(letter._editor).toBe(APPROVER);
        expect(letter._lastEvent.eventType).toBe('APPROVED');
        expect(letter._lastEvent._editor).toBe(APPROVER);
        // autor idzie tą samą transakcją, nie osobnym edit() (ten bez listy pól kasuje powiązania)
        expect(edit).not.toHaveBeenCalled();
    });

    it('pismo wysłane zostaje wysłane: status z bazy, autor i zdarzenie bez zmian', async () => {
        approve.mockResolvedValue({ approved: false, eventAdded: false, status: 'Wysłany' });
        const letter = agentRegisteredLetter();
        letter.status = 'Zatwierdzony';

        await LettersController.approveLetter(letter, APPROVER_SESSION);

        expect(letter.status).toBe('Wysłany');
        expect(letter.editorId).toBe(614);
        expect(letter._lastEvent).toBeUndefined();
    });

    it('uzupełnienie statusu starego pisma nie dopisuje zdarzenia obiektowi', async () => {
        approve.mockResolvedValue({ approved: true, eventAdded: false, status: 'Zatwierdzony' });
        const letter = agentRegisteredLetter();

        await LettersController.approveLetter(letter, APPROVER_SESSION);

        expect(letter.editorId).toBe(125);
        expect(letter._lastEvent).toBeUndefined();
    });

    it('przekazuje status sprzed edycji (ścieżka edycji)', async () => {
        await LettersController.approveLetter(agentRegisteredLetter(), APPROVER_SESSION, 'Zatwierdzony');

        expect(approve).toHaveBeenCalledWith(6166, 125, null, conn, 'Zatwierdzony');
    });

    it('autoApprove() nadal NIE dotyka autorstwa wiersza pisma', () => {
        // Przelot porządkowy dopisuje brakujące zdarzenia APPROVED hurtowo, z zaszytym
        // EditorId 125. Gdyby kiedykolwiek zaczął ruszać `Letters`, jeden przebieg
        // przepisałby autorstwo setek pism na jedną osobę.
        const sql = LetterRepository.prototype.autoApprove.toString();

        expect(sql).toContain('INSERT INTO LetterEvents');
        expect(sql).not.toMatch(/UPDATE\s+Letters\b/i);
        expect(sql).not.toMatch(/INSERT\s+INTO\s+Letters\b/i);
    });
});
