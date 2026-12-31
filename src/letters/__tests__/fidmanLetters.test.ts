import { afterAll, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import { once } from 'events';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { RowDataPacket } from 'mysql2';
import ToolsDb from '../../tools/ToolsDb';
import { fidmanCases, fidmanLetters } from '../fidmanLetters';
import LettersController from '../LettersController';

jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), sqlToString: (value: string) => value }));
jest.mock('../../mailboxes/MailboxController', () => ({ __esModule: true, default: { readableMailboxIds: async () => [5] } }));
jest.mock('../LettersController', () => ({ __esModule: true, default: { find: jest.fn() } }));

const find = jest.mocked(LettersController.find);
const query = jest.mocked(ToolsDb.getQueryCallbackAsync);
const rows = (...data: object[]) => data as RowDataPacket[];
const account = { active: 1, fidman: 1, role: 'ENVI_EMPLOYEE' };
const input = { personId: 1, contractId: 2, fidmanContractId: 3 };
const token = 'x'.repeat(32);
const original = { ...process.env };
let server: Server;
let url: string;

beforeAll(async () => {
    const app = express();
    app.post('/fidmanLetters/list', ...fidmanLetters);
    app.post('/fidmanLetters/cases', ...fidmanCases);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/fidmanLetters/list';
});
beforeEach(() => {
    query.mockReset();
    find.mockReset();
    process.env = { ...original, FIDMAN_LETTERS_TOKEN: token, EAG_FIN_TOKEN: '', EAG_FIDMAN_TOKEN: '' };
});
afterAll(async () => {
    process.env = original;
    server.close();
    await once(server, 'close');
});

function post(body: unknown = input, headers: Record<string, string> = {}) {
    return fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body) });
}
async function denied(response: Response, status: number) {
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
}

it('odrzuca zły, brakujący lub współdzielony klucz oraz przeglądarkę i poświadczenia PS', async () => {
    for (const key of ['', 'y'.repeat(32)]) await denied(await post(input, { authorization: key && 'Bearer ' + key }), 401);
    for (const header of ['origin', 'cookie', 'referer', 'sec-fetch-site', 'sec-fetch-dest',
        'x-envi-agent-token', 'x-envi-sb-agent-key', 'x-envi-sb-device-token'])
        await denied(await post(input, { [header]: 'test' }), 401);
    for (const name of ['EAG_FIDMAN_TOKEN', 'EAG_FIN_TOKEN']) {
        process.env[name] = token;
        await denied(await post(), 401);
        delete process.env[name];
    }
    delete process.env.FIDMAN_LETTERS_TOKEN;
    await denied(await post(), 401);
    expect(query).not.toHaveBeenCalled();
});

it('odrzuca uszkodzony lub za duży JSON, złe typy, daty i nieznane pola przed odczytem', async () => {
    for (const patch of [{ personId: 0 }, { contractId: '2' }, { fidmanContractId: 1.5 }, { page: 0 },
        { page: -1 }, { direction: 'in' }, { dateFrom: '2026-02-29' }, { dateTo: '1' },
        { dateFrom: '2026-05-01', dateTo: '2026-04-30' }, { searchText: null }, { searchText: 'a'.repeat(201) }, { extra: 1 }])
        await denied(await post({ ...input, ...patch }), 400);
    for (const bad of ['{', {}, [], null, { searchText: 'x'.repeat(5000) }]) await denied(await post(bad), 400);
    await denied(await post(input, { 'content-type': 'text/plain' }), 400);
    expect(query).not.toHaveBeenCalled();
});

it('sprawdza aktywność, FIDmana i rolę niezależnie od EAG', async () => {
    for (const patch of [null, { active: 0 }, { fidman: 0 }, { role: 'ENVI_COOPERATOR' }, { role: 'CLIENT' }]) {
        query.mockResolvedValueOnce(patch ? rows({ ...account, ...patch }) : []);
        await denied(await post(), 403);
    }
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[0][0]).not.toContain('EagAccessEvents');
});

it('rozróżnia niezgodność pary, pustą stronę i awarię', async () => {
    query.mockResolvedValueOnce(rows(account)).mockResolvedValueOnce([]);
    await denied(await post(), 404);
    expect(query.mock.calls[1][0]).toContain('c.Id = ? AND c.FidmanContractId = ?');
    expect(query.mock.calls[1][2]).toEqual([2, 3, 50, 0, 2, 3]);
    query.mockResolvedValueOnce(rows({ ...account, role: 'ADMIN' })).mockResolvedValueOnce(rows({ id: null, total: 4 }));
    expect(await (await post({ ...input, page: 2 })).json()).toEqual({ letters: [], total: 4 });
    query.mockRejectedValueOnce(new Error('db'));
    await denied(await post(), 503);
});

it('składa wiersz jak na liście PS, bez spraw innych umów i pól spoza listy', async () => {
    const parent = (id: number, name: string) => ({ name, _type: { name: 'Administracja' }, _contract: { id } });
    find.mockResolvedValueOnce([
        { id: 7, number: 7, isOur: true, status: 'Wysłany', creationDate: '2026-01-01', registrationDate: '2026-01-02',
            responseDueDate: new Date(NaN), _entitiesMain: [], _entitiesCc: [], _cases: [] },
        { id: 8, number: 'A/1', isOur: false, description: 'Test', status: 'Wymaga odpowiedzi', private: 'ukryte',
            creationDate: '2026-02-01', registrationDate: '2026-02-02', responseDueDate: new Date('2026-02-20'),
            _entitiesMain: [{ name: 'A', taxNumber: 'ukryte' }], _entitiesCc: [{ name: 'B' }],
            _cases: [{ _displayNumber: 'S01', name: ' Sprawa ', _type: { name: 'Zmiany' }, _parent: parent(2, 'Etap') },
                { _displayNumber: 'S02', name: 'obca', _type: { name: 'Zmiany' }, _parent: parent(5, '.') }],
            _lastEvent: { eventType: 'CREATED', _lastUpdated: '2026-02-02T10:00:00.000Z', _editor: { name: 'Jan', surname: 'Test', email: 'ukryte' } },
            _documentOpenUrl: 'https://drive.google.com/open?id=x' },
    ] as never);
    query.mockResolvedValueOnce(rows({ ...account, role: 'ENVI_MANAGER' }))
        .mockResolvedValueOnce(rows({ id: 8, total: 52 }, { id: 7, total: 52 }))
        .mockResolvedValueOnce(rows({ LetterId: 8, SignedName: 'a.pdf', SignedGdFileId: 'f', Method: 'MANUAL_UPLOAD', CertSubjectCn: 'Jan', SignedAt: new Date(0) }))
        .mockResolvedValueOnce(rows({ letterId: 7, mailboxId: 5, state: 'SENT', sentAt: '2026-01-02T08:00:00.000Z' },
            { letterId: 8, mailboxId: 6, state: 'SENT', sentAt: '2026-01-02T08:00:00.000Z' }));
    const response = await post({ ...input, page: 2, searchText: ' !%_ abc ', direction: 'IN', dateFrom: '2026-02-01', dateTo: '2026-02-01' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as { total: number; letters: object[] };
    expect(body.total).toBe(52);
    expect(body.letters[0]).toEqual({
        id: 8, number: 'A/1', description: 'Test', status: 'Wymaga odpowiedzi', direction: 'IN', main: ['A'], cc: ['B'],
        cases: [{ milestone: 'Administracja - Etap', number: 'S01', type: 'Zmiany', name: 'Sprawa' }],
        created: '2026-02-01', registered: '2026-02-02', due: '2026-02-20',
        event: { type: 'CREATED', at: '2026-02-02T10:00:00.000Z', by: 'Jan Test' },
        byAgent: false, approvedDocumentation: false, relatedNumber: null, responseNumber: null,
        documentUrl: 'https://drive.google.com/open?id=x', folderUrl: null,
        signatures: [{ name: 'a.pdf', url: 'https://drive.google.com/open?id=f', by: 'Jan', at: '1970-01-01T00:00:00.000Z', manual: true }], delivery: null,
    });
    expect(body.letters[1]).toMatchObject({ id: 7, direction: 'OUT', due: null, signatures: [], delivery: { state: 'SENT', at: '2026-01-02T08:00:00.000Z' } });
    expect(find.mock.calls[0]).toEqual([[{ ids: [8, 7] }], 'CONTRACT', { enviId: 1, systemRoleName: 'ENVI_MANAGER' }]);
    const [sql, , params] = query.mock.calls[1];
    expect(sql).toContain('SELECT DISTINCT Letters.Id');
    expect(sql).toContain('ORDER BY letterDay DESC, Id DESC LIMIT ? OFFSET ?');
    expect(sql).not.toContain('abc');
    expect(params).toEqual([2, 3, 0, '2026-02-01', '2026-02-01', ...Array(9).fill('%!!!%!_%'), ...Array(9).fill('%abc%'), 50, 50, 2, 3]);
    expect(query.mock.calls[3][2]).toEqual([[8, 7]]);
});

it('sprawy umowy: ta sama kontrola osoby i pary umów, numer jak na ekranie PS, tematy przy sprawie', async () => {
    const cases = (body: unknown = input) => fetch(url.replace('/list', '/cases'), { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await denied(await cases({ ...input, searchText: 'x' }), 400);
    query.mockResolvedValueOnce(rows({ ...account, role: 'CLIENT' }));
    await denied(await cases(), 403);
    query.mockResolvedValueOnce(rows(account)).mockResolvedValueOnce([]);
    await denied(await cases(), 404);
    query.mockResolvedValueOnce(rows(account)).mockResolvedValueOnce(rows({ Id: 2 }))
        .mockResolvedValueOnce(rows({ id: 31, number: 7, subCaseNumber: null, parentCaseId: null, parentNumber: null, name: ' Karty ', type: 'Wnioski', milestoneType: 'Roboty', milestone: '-' }))
        .mockResolvedValueOnce(rows({ caseId: 31, title: 'Karty pomp' }));
    const response = await cases();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cases: [{ id: 31, number: 'S07', name: 'Karty', type: 'Wnioski', milestone: 'Roboty', topics: ['Karty pomp'] }] });
});

it('zawęża listę do sprawy, ale umowę sprawdza dalej', async () => {
    await denied(await post({ ...input, caseId: 0 }), 400);
    query.mockResolvedValueOnce(rows(account)).mockResolvedValueOnce(rows({ id: null, total: 0 }));
    expect((await post({ ...input, caseId: 31 })).status).toBe(200);
    const [sql, , params] = query.mock.calls[1];
    expect(sql).toContain('Cases.Id = ?');
    expect(sql).toContain('Contracts.FidmanContractId = ?');
    expect(params).toContain(31);
});
