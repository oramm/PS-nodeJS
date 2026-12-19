import { fidmanStart } from '../fidmanStart';
import { agentRoutesFor } from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_NYSA_START;
const send = jest.fn();
const enabled = jest.fn();
const linked = jest.fn();
const handler = fidmanStart({ enabled, linked, send, target: () => ({ baseUrl: 'https://nowy.fidman.eu', token: 'service' }) });
const payload = { mode: 'preview', section: 'prices', data: { rows: [] } };
const response = { mode: 'preview', section: 'prices', contractId: 207, psContractId: 2029, result: { count: 56 } };
beforeEach(() => {
    process.env.FIDMAN_NYSA_START = 'preview';
    send.mockReset().mockResolvedValue(Response.json(response));
    enabled.mockReset().mockResolvedValue(true);
    linked.mockReset().mockResolvedValue(true);
});
afterEach(() => {
    if (previous === undefined) delete process.env.FIDMAN_NYSA_START;
    else process.env.FIDMAN_NYSA_START = previous;
});

async function request(body: unknown = payload, method = 'POST', enviId = 125, level = 'rw', machine = true) {
    const userData = { enviId, isPersonAgent: true, personAgentPsDb: level, systemRoleName: 'ADMIN' };
    const res: any = { locals: { authenticatedMachine: machine }, setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };
    await handler({ method, session: { userData }, body, is: () => true,
        headers: { 'x-envi-sb-agent-key': 'key', 'x-ps-person-id': '999' } } as any, res);
    return res;
}

test('nie rozszerza pilota ani domyślnej listy tras', () => {
    expect(agentRoutesFor('rw', true, true, true).some(r => r.path.startsWith('/fidmanStart'))).toBe(false);
    const routes = agentRoutesFor('ro', false, false, false, true).filter(r => r.path.startsWith('/fidman'));
    expect(routes.filter(r => r.allowed && r.path === '/fidmanStart/207').map(r => r.method)).toEqual(['GET']);
    expect(routes.some(r => r.path.includes('Pilot'))).toBe(false);
});

test('zaufana tożsamość z sesji i ustalony adres, bez przekazywania dodatkowych pól', async () => {
    send.mockResolvedValueOnce(Response.json({ ...response, extra: 'private' }));
    expect((await request()).send).toHaveBeenCalledWith(response);
    expect(send).toHaveBeenCalledWith('https://nowy.fidman.eu/api/ps-sync/start/207', expect.objectContaining({
        method: 'POST', body: JSON.stringify(payload), redirect: 'error',
        headers: { 'X-PS-Person-Id': '125', Authorization: 'Bearer service', 'Content-Type': 'application/json' },
    }));
});

test('brak aktywacji, inna osoba, klucz ro, nieaktywne konto lub brak powiązania zamyka zapis', async () => {
    for (const value of ['', 'true', 'off', 'APPLY']) {
        process.env.FIDMAN_NYSA_START = value;
        expect((await request()).status).toHaveBeenCalledWith(403);
    }
    process.env.FIDMAN_NYSA_START = 'preview';
    expect((await request({ ...payload, mode: 'apply' })).status).toHaveBeenCalledWith(403);
    expect((await request(payload, 'GET', 999)).status).toHaveBeenCalledWith(403);
    expect((await request(payload, 'POST', 125, 'ro')).status).toHaveBeenCalledWith(403);
    expect((await request(payload, 'GET', 125, 'ro', false)).status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await request()).status).toHaveBeenCalledWith(403);
    linked.mockResolvedValueOnce(false);
    expect((await request()).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
});

test('odczyt stanu z ro i jawnie włączony zapis z rw', async () => {
    const status = { ...response, mode: 'status', section: 'all' };
    send.mockResolvedValueOnce(Response.json(status));
    expect((await request(null, 'GET', 125, 'ro')).send).toHaveBeenCalledWith(status);
    process.env.FIDMAN_NYSA_START = 'apply';
    send.mockResolvedValueOnce(Response.json({ ...response, mode: 'apply' }));
    expect((await request({ ...payload, mode: 'apply' })).send).toHaveBeenCalledWith({ ...response, mode: 'apply' });
});

test('odrzuca nieznane pola, sekcje, tryby i nadmiar danych', async () => {
    for (const bad of [{ ...payload, contractId: 188 }, { ...payload, section: 'all' }, { ...payload, mode: 'approve' }])
        expect((await request(bad)).status).toHaveBeenCalledWith(422);
    expect((await request({ ...payload, data: 'ą'.repeat(1024 * 1024) })).status).toHaveBeenCalledWith(413);
    expect(send).not.toHaveBeenCalled();
});

test('odpowiedź innego kontraktu, konflikt i brak potwierdzenia nie powodują ponowień', async () => {
    send.mockResolvedValueOnce(Response.json({ ...response, psContractId: 2028 }))
        .mockResolvedValueOnce(new Response('private', { status: 409 })).mockRejectedValueOnce(new Error('private'));
    for (const code of [403, 409, 502]) {
        const res = await request();
        expect(res.status).toHaveBeenCalledWith(code);
        expect(JSON.stringify(res.send.mock.calls)).not.toContain('private');
    }
    expect(send).toHaveBeenCalledTimes(3);
});
