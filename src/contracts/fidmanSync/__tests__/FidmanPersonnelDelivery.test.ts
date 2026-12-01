jest.mock('../../../tools/ToolsDb');
import ToolsDb from '../../../tools/ToolsDb';
import Setup from '../../../setup/Setup';
import { deliverOutboxRow, drainFidmanOutbox, tryDeliverAfterCommit } from '../FidmanSync';

/** ZK-3: dostawa listy osób kontraktu - numer wersji = Id wpisu, szeregowanie jak foldery (wzorzec FidmanFoldersDelivery). */
const makeRow = (Id = 1, Kind = 'contract.personnel'): any => ({
    Id, Kind, RefId: 42, Payload: { legacyContractId: 42, personnel: [] },
    Status: 'PENDING', Attempts: 0, SkipReason: null,
});
const response = (status = 200, skipped: any[] = []): any => ({
    status, statusText: 'error', json: async () => ({ skipped }), text: async () => 'error',
});
let rows: any[];
let conn: any;
let fetchMock: jest.SpyInstance;
let lockNames: string[];

beforeEach(() => {
    rows = [makeRow()];
    lockNames = [];
    conn = {
        query: jest.fn(async (sql: string, params: any[]) => {
            if (sql.includes('GET_LOCK')) { lockNames.push(params[0]); return [[{ Acquired: 1 }]]; }
            if (sql.includes('RELEASE_LOCK')) return [[{ Released: 1 }]];
            // Starszy wpis nie jest dostarczany, gdy istnieje nowszy tego samego rodzaju i umowy.
            const kind = /newer\.Kind = '([^']+)'/.exec(sql)![1];
            return [rows.filter((r) => r.Id === params[0] && ['PENDING', 'FAILED'].includes(r.Status) &&
                !rows.some((newer) => newer.Kind === kind && newer.RefId === params[1] && newer.Id > params[2]))
                .map((r) => ({ ...r }))];
        }),
        release: jest.fn(),
        destroy: jest.fn(),
    };
    (ToolsDb.getPoolConnectionWithTimeout as jest.Mock).mockResolvedValue(conn);
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async (_sql, _conn, params) =>
        rows.filter((r) => r.Id === params[0]).map((r) => ({ ...r })));
    (ToolsDb.executeSQL as jest.Mock).mockImplementation(async (sql: string, params: any[]) => {
        const row = rows.find((r) => r.Id === params[params.length - 1]);
        expect(sql).toContain("AND Status IN ('PENDING', 'FAILED')");
        if (!['PENDING', 'FAILED'].includes(row.Status)) return { affectedRows: 0 };
        if (sql.includes("Status = 'FAILED'")) { row.Status = 'FAILED'; row.Attempts++; row.LastError = params[0]; }
        else if (sql.includes("Status = 'SKIPPED'")) { row.Status = 'SKIPPED'; row.SkipReason = params[0]; }
        else row.Status = 'SENT';
        return { affectedRows: 1 };
    });
    jest.spyOn(Setup, 'FidmanSync', 'get').mockReturnValue({ ...Setup.FidmanSync, baseUrl: 'http://fidman.test', token: 'test' });
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(response());
});

const sentBody = (i = 0) => JSON.parse(fetchMock.mock.calls[i][1].body);

it('ZK-3 lista osób niesie personnelSetVersion równy Id wpisu, bez folderSetVersion', async () => {
    rows = [makeRow(17)];
    expect(await deliverOutboxRow(rows[0])).toBe('SENT');
    expect(sentBody()).toEqual({
        kind: 'contract.personnel', payload: { legacyContractId: 42, personnel: [], personnelSetVersion: 17 },
    });
    expect(lockNames).toEqual(['fidman:contract.personnel:42']);
});

it('ZK-3 ponowienie wysyła Id wpisu, a nie numer zapamiętany w migawce', async () => {
    rows = [makeRow(5)];
    rows[0].Payload = { ...rows[0].Payload, personnelSetVersion: 99 };
    expect(await deliverOutboxRow(rows[0])).toBe('SENT');
    expect(sentBody().payload.personnelSetVersion).toBe(5);
});

it('ZK-3 starszy wpis po nowszym nie jest dostarczany', async () => {
    rows = [{ ...makeRow(1), Status: 'FAILED' }, { ...makeRow(2), Status: 'SENT' }];
    await tryDeliverAfterCommit(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rows.map((r) => r.Status)).toEqual(['FAILED', 'SENT']);
});

it('ZK-3 listy dwóch umów nie czekają na siebie, a lista i foldery tej samej umowy mają osobne blokady', async () => {
    rows = [makeRow(1), makeRow(2, 'contract.folders'), { ...makeRow(3), RefId: 43 }];
    for (const row of [...rows]) await deliverOutboxRow(row);
    expect(lockNames).toEqual(['fidman:contract.personnel:42', 'fidman:contract.folders:42', 'fidman:contract.personnel:43']);
});

it('ZK-3 STALE_PERSONNEL_SET z FIDmana kończy wpis jako SKIPPED z tym powodem, bez ponowień', async () => {
    fetchMock.mockResolvedValue(response(200, [{ reason: 'STALE_PERSONNEL_SET' }]));
    expect(await deliverOutboxRow(rows[0])).toBe('SKIPPED');
    expect(rows[0]).toMatchObject({ Status: 'SKIPPED', SkipReason: 'STALE_PERSONNEL_SET', Attempts: 0 });
});

it('ZK-3 spóźniony wynik nie zmienia wpisu już zastąpionego', async () => {
    fetchMock.mockImplementation(async () => {
        Object.assign(rows[0], { Status: 'SKIPPED', SkipReason: 'SUPERSEDED' });
        return response(500);
    });
    await tryDeliverAfterCommit(1);
    expect(rows[0]).toMatchObject({ Status: 'SKIPPED', SkipReason: 'SUPERSEDED', Attempts: 0 });
});

it('ZK-3 drainer dostarcza listę osób przez ścieżkę z blokadą', async () => {
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async () => rows.map((r) => ({ ...r })));
    expect(await drainFidmanOutbox()).toEqual({ processed: 1, sent: 1, failed: 0, skipped: 0 });
    expect(lockNames).toEqual(['fidman:contract.personnel:42']);
});
