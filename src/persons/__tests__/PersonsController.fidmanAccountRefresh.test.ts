jest.mock('../../tools/ToolsDb');
jest.mock('../../contracts/fidmanSync/FidmanSync', () => ({
    enqueueFidmanPersonnelForPerson: jest.fn(async () => []),
    enqueueFinUserRefresh: jest.fn(async () => 77),
    tryDeliverAfterCommit: jest.fn(async () => undefined),
}));
import ToolsDb from '../../tools/ToolsDb';
import PersonRepository from '../PersonRepository';
import PersonsController from '../PersonsController';
import { enqueueFinUserRefresh, tryDeliverAfterCommit } from '../../contracts/fidmanSync/FidmanSync';

/** GLOS_INSPEKTORA-2: konto FIDmana zależy od firmy osoby, więc zmiana firmy musi je dosłać. */
describe('PersonsController.edit - konto FIDmana po zmianie firmy', () => {
    const conn = {} as any;
    beforeEach(() => {
        jest.clearAllMocks();
        (ToolsDb.transaction as jest.Mock).mockImplementation((callback: any) => callback(conn));
        jest.spyOn(PersonRepository.prototype, 'editInDb').mockResolvedValue(undefined as any);
    });

    it.each([[['entityId'], 1], [['name', 'entityId'], 1], [['name', 'cellphone'], 0]])('pola %j -> dosłanych kont: %i', async (fields, count) => {
        await PersonsController.edit({ id: 5, name: 'Anna', surname: 'Testowa' } as any, fields);
        expect((enqueueFinUserRefresh as jest.Mock).mock.calls.map((call) => [call[0], call[1], call[3]])).toEqual(Array(count).fill([conn, 5, 'fidman']));
        expect(tryDeliverAfterCommit).toHaveBeenCalledTimes(count);
    });

    it('błąd kolejki nie cofa zapisu osoby', async () => {
        const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        (enqueueFinUserRefresh as jest.Mock).mockImplementationOnce(async () => { throw new Error('baza'); });
        await expect(PersonsController.edit({ id: 5 } as any, ['entityId'])).resolves.toMatchObject({ id: 5 });
        log.mockRestore();
    });
});
