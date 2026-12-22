jest.mock('../../../index', () => ({ app: require('express')() }));
jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), sqlToString: (value: unknown) => value }));
import { once } from 'events';
import { AddressInfo } from 'net';
import { app } from '../../../index';
import ToolsDb from '../../../tools/ToolsDb';

let session: any;
let scope: any;
app.use((req: any, _res: unknown, next: () => void) => { req.session = session; req.projectScope = scope; next(); });
require('../FavoriteProjectsRouters');
app.use((error: any, _req: unknown, res: any, _next: unknown) => res.status(error.status ?? 500).send({}));

const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
const row = { id: 7, ourId: 'PR.1', alias: 'Drogi', name: 'Budowa' };

async function call(method: string, path = '') {
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/favorite-projects${path}`, { method });
        return { status: response.status, body: await response.json() };
    } finally { server.close(); }
}

beforeEach(() => {
    session = { userData: { enviId: 8 } };
    scope = undefined;
    query.mockReset().mockResolvedValue([row]);
});

test('odczyt oddaje ulubione osoby z sesji w kolejności dodania', async () => {
    expect(await call('GET')).toEqual({ status: 200, body: [row] });
    expect(query.mock.calls[0][0]).toMatch(/f\.PersonId = 8[\s\S]*ORDER BY f\.Id/);
});

test.each([['PUT', /INSERT INTO PersonFavoriteProjects[\s\S]*SELECT 8, p\.OurId[\s\S]*p\.OurId = 'PR\.1'/], ['DELETE', /DELETE FROM PersonFavoriteProjects WHERE PersonId = 8 AND ProjectOurId = 'PR\.1'/]])(
    '%s zmienia ulubione tylko osoby z sesji i oddaje nową listę', async (method, sql) => {
        expect(await call(method, '/PR.1')).toEqual({ status: 200, body: [row] });
        expect(query.mock.calls[0][0]).toMatch(sql);
    });

test('rola zakresowa widzi i dodaje tylko projekty ze swojego zakresu', async () => {
    scope = { projectOurIds: ['PR.2'] };
    await call('PUT', '/PR.1');
    for (const [sql] of query.mock.calls) expect(sql).toContain("AND p.OurId IN ('PR.2')");
    expect(query).toHaveBeenCalledTimes(2);
});

test('bez osoby w sesji nie ma dostępu do bazy', async () => {
    session = { userData: {} };
    expect((await call('GET')).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
});
