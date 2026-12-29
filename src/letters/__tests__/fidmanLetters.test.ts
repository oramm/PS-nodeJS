import { afterAll, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import { once } from 'events';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { RowDataPacket } from 'mysql2';
import ToolsDb from '../../tools/ToolsDb';
import { fidmanLetters } from '../fidmanLetters';

jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));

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
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/fidmanLetters/list';
});
beforeEach(() => {
    query.mockReset();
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

it('zwraca tylko pola listy, składa strony pisma i przekazuje filtry oraz stronicowanie do SQL', async () => {
    const letter = { id: 8, number: null, description: 'Test', date: '2026-02-01', direction: 'IN', status: 'Wymaga odpowiedzi' };
    const row = { ...letter, total: 51, private: 'ukryte' };
    query.mockResolvedValueOnce(rows({ ...account, role: 'ENVI_MANAGER' }))
        .mockResolvedValueOnce(rows({ ...row, name: 'A', role: 'MAIN' }, { ...row, name: 'B', role: 'CC' }));
    const response = await post({ ...input, page: 2, searchText: ' !%_ abc ', direction: 'IN', dateFrom: letter.date, dateTo: letter.date });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ letters: [{ ...letter, main: ['A'], cc: ['B'] }], total: 51 });
    const [sql, , params] = query.mock.calls[1];
    expect(sql).toContain('SELECT DISTINCT Letters.Id');
    expect(sql).toContain('ORDER BY letterDay DESC, Id DESC LIMIT ? OFFSET ?');
    expect(sql).not.toContain('abc');
    expect(params).toEqual([2, 3, 0, letter.date, letter.date, ...Array(4).fill('%!!!%!_%'), ...Array(4).fill('%abc%'), 50, 50, 2, 3]);
});
