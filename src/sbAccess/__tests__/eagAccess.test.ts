import { afterEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import { once } from 'events';
import type { RowDataPacket } from 'mysql2';
import type { Request, Response } from 'express';
import { SystemRoleName } from '../../types/sessionTypes';
import EagAccessRepository, { EagAccount } from '../EagAccessRepository';
import { changeInput, checkEagAccess, eagEntry, eagFidmanAccount } from '../eagAccess';
import ToolsDb from '../../tools/ToolsDb';

jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));

const person: EagAccount = {
    personId: 12, label: 'Test', active: 1, fin: 0, fidman: 1, role: SystemRoleName.ENVI_EMPLOYEE,
    mode: 'inherit', revision: 0, reason: null, updatedAt: null, updatedBy: null,
};
const original = { ...process.env };
afterEach(() => {
    process.env = { ...original };
    jest.restoreAllMocks();
    jest.resetAllMocks();
});

describe('EAG – reguła PS i wyjątki', () => {
    it('rozróżnia rolę, wyjątek i nieaktywne konto', () => {
        for (const role of Object.values(SystemRoleName)) {
            const user = { ...person, role };
            expect(eagEntry(user).allowed).toBe(['ENVI_EMPLOYEE', 'ENVI_MANAGER', 'ADMIN'].includes(role));
            expect(eagEntry({ ...user, mode: 'deny' }).allowed).toBe(false);
            expect(eagEntry({ ...user, mode: 'grant' }).allowed).toBe(true);
            expect(eagEntry({ ...user, mode: 'grant', active: 0 }).allowed).toBe(false);
        }
        expect(Object.keys(eagEntry(person)).sort()).toEqual(
            ['allowed','defaultAllowed','label','mode','personId','reason','revision','updatedAt','updatedBy'],
        );
    });

    it('waliduje dane edycji bez obsługi pól osoby i autora z żądania', () => {
        const input = { mode: 'inherit', revision: 0, reason: '  Test  ' };
        expect(changeInput(input).reason).toBe('Test');
        for (const patch of [{ mode: 'bad' }, { revision: -1 }, { revision: '2' }, { reason: ' a ' },
            { reason: 'a'.repeat(501) }, { actor: 2 }]) {
            expect(() => changeInput({ ...input, ...patch })).toThrow();
        }
    });

    it('blokuje równoległą zmianę i dopisuje wersję wraz z autorem i powodem', async () => {
        const query = jest.mocked(ToolsDb.getQueryCallbackAsync);
        const conn = {} as never;
        const change = { mode: 'deny' as const, revision: 1, reason: 'Wniosek' };
        const rows = (row: Record<string, number>): RowDataPacket[] => [{ ...row, constructor: { name: 'RowDataPacket' } }];
        query.mockResolvedValueOnce(rows({ id: 33 })).mockResolvedValueOnce(rows({ revision: 2 }));
        await expect(EagAccessRepository.append(conn, 12, 8, change)).rejects.toMatchObject({ status: 409 });
        expect(query).toHaveBeenCalledTimes(2);
        query.mockResolvedValueOnce(rows({ id: 33 })).mockResolvedValueOnce(rows({ revision: 1 }));
        await EagAccessRepository.append(conn, 12, 8, change);
        expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'), conn, [12]);
        expect(query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO EagAccessEvents'), conn,
            [33, 2, 'deny', 'Wniosek', 8]);
    });
});

const fid = 'a'.repeat(32);
const fin = 'b'.repeat(32);
async function check(token: string, extra = {}, body: unknown = { personId: 12 }) {
    const req = { headers: { authorization: 'Bearer ' + token, ...extra }, body, is: () => true };
    const res = { set: jest.fn(), send: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn() };
    await checkEagAccess(req as unknown as Request, res as unknown as Response);
    return res;
}

it('Start umowy w FIDmanie: odebrane EAG i brak konta FIDmana zamykają trasę', async () => {
    const read = jest.spyOn(EagAccessRepository, 'accounts');
    for (const [rows, expected] of [
        [[person], true], [[{ ...person, mode: 'deny' as const }], false],
        [[{ ...person, fidman: 0 }], false], [[{ ...person, active: 0 }], false], [[], false],
    ] as [EagAccount[], boolean][]) {
        read.mockResolvedValueOnce(rows);
        expect(await eagFidmanAccount(12)).toBe(expected);
    }
    expect(read).toHaveBeenCalledWith(12);
});

describe('EAG – sprawdzenie przez aplikację', () => {
    it('odrzuca zły sekret, współdzielony sekret, sesję, agenta i przeglądarkę przed zapytaniem do bazy', async () => {
        const read = jest.spyOn(EagAccessRepository, 'accounts');
        delete process.env.EAG_FIN_TOKEN;
        delete process.env.EAG_FIDMAN_TOKEN;
        expect((await check(fid)).status).toHaveBeenCalledWith(401);
        process.env.EAG_FIDMAN_TOKEN = process.env.EAG_FIN_TOKEN = fid;
        expect((await check(fid)).status).toHaveBeenCalledWith(401);
        process.env.EAG_FIN_TOKEN = 'short';
        expect((await check('short')).status).toHaveBeenCalledWith(401);
        for (const key of ['origin', 'referer', 'sec-fetch-site', 'sec-fetch-dest', 'cookie', 'x-envi-sb-agent-key', 'x-envi-agent-token'])
            expect((await check(fid, { [key]: 'test' })).status).toHaveBeenCalledWith(401);
        expect((await check(fid, {}, { personId: '12' })).status).toHaveBeenCalledWith(400);
        expect(read).not.toHaveBeenCalled();
    });

    it('obsługuje natywny fetch Node, odrzuca ten sam POST z Origin', async () => {
        process.env.EAG_FIDMAN_TOKEN = fid;
        process.env.EAG_FIN_TOKEN = fin;
        const read = jest.spyOn(EagAccessRepository, 'accounts').mockResolvedValue([person]);
        const app = express();
        app.post('/eagAccess/check', express.json({ limit: '1kb' }), checkEagAccess);
        const server = app.listen(0, '127.0.0.1');
        try {
            await once(server, 'listening');
            const port = (server.address() as { port: number }).port;
            const url = 'http://127.0.0.1:' + port + '/eagAccess/check';
            const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + fid };
            const init = { method: 'POST', body: JSON.stringify({ personId: 12 }) };
            const result = await fetch(url, { ...init, headers });
            expect(result.status).toBe(200);
            expect(await result.json()).toEqual({ allowed: true, staff: true });
            expect((await fetch(url, { ...init, headers: { ...headers, Origin: 'https://example.org' } })).status).toBe(401);
            expect(read).toHaveBeenCalledTimes(1);
        } finally {
            server.close();
        }
    });

    it('wymaga właściwego znacznika aplikacji, nie ujawnia przyczyn ani danych osoby', async () => {
        process.env.EAG_FIDMAN_TOKEN = fid;
        process.env.EAG_FIN_TOKEN = fin;
        const read = jest.spyOn(EagAccessRepository, 'accounts').mockResolvedValue([person]);
        expect((await check(fid)).send).toHaveBeenCalledWith({ allowed: true, staff: true });
        expect((await check(fin)).send).toHaveBeenCalledWith({ allowed: false, staff: false });
        read.mockResolvedValueOnce([{ ...person, mode: 'deny' }]);
        expect((await check(fid)).send).toHaveBeenCalledWith({ allowed: false, staff: true });
        read.mockResolvedValueOnce([{ ...person, role: SystemRoleName.EXTERNAL_USER, fin: 1, mode: 'grant' }]);
        expect((await check(fin)).send).toHaveBeenCalledWith({ allowed: true, staff: false });
        read.mockResolvedValueOnce([]);
        expect((await check(fid)).send).toHaveBeenCalledWith({ allowed: false, staff: false });
        read.mockRejectedValueOnce(new Error('db'));
        expect((await check(fid)).status).toHaveBeenCalledWith(503);
    });
});
