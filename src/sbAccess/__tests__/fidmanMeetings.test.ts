import type { Request, Response as ExpressResponse } from 'express';
import { fidmanMeetings, meetingsRoleEnabled } from '../fidmanMeetings';
import { agentRefusalReason, agentRoutesFor } from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_MEETINGS;
beforeEach(() => { process.env.FIDMAN_MEETINGS = '1'; });
afterEach(() => { if (previous === undefined) delete process.env.FIDMAN_MEETINGS; else process.env.FIDMAN_MEETINGS = previous; });

const meetingId = '11111111-2222-3333-4444-555555555555';
const view = { contractId: 207, meetingId, title: 'Rada', startsAt: '', state: 'AGENDA_CLOSED', scratch: '', scratchVersion: 1, participants: [], points: [], matters: [], openProposals: [] };
const psCases = [{ id: 912, label: 'S07 · Karty materiałowe', topics: ['Materiały'] }];
const items = { scratchVersion: 1, items: [{ type: 'LINK' }] };
const user = { isPersonAgent: true, enviId: 22, systemRoleName: 'ENVI_EMPLOYEE', personAgentPsDb: 'rw' };

async function run(changes: { params?: Record<string, string>; who?: Partial<typeof user>; enabled?: boolean; machine?: boolean; method?: string; sent?: unknown; reply?: unknown; status?: number; baseUrl?: string } = {}) {
    const req = { method: changes.method ?? 'GET', params: { contractId: '207', meetingId, ...changes.params }, body: changes.sent, is: () => true,
        headers: { 'x-envi-sb-agent-key': 'fixture', 'x-ps-person-id': '1' }, session: { userData: { ...user, ...changes.who } } } as unknown as Request;
    const res = { locals: { authenticatedMachine: changes.machine ?? true }, setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };
    const send = jest.fn(async (_url: unknown, _options?: RequestInit) => new Response(JSON.stringify(changes.reply ?? view), { status: changes.status ?? 200 }));
    await fidmanMeetings({ cases: async (id) => (id === 207 ? psCases : []), enabled: async (id) => id === 22 && (changes.enabled ?? true), send, target: () => ({ baseUrl: changes.baseUrl ?? 'https://nowy.fidman.eu', token: 'test-only' }) })(req, res as unknown as ExpressResponse);
    return { res, send };
}

test('wyłącznik, rola i poziom klucza decydują o trasach i połączeniu', async () => {
    const paths = (level: 'ro' | 'rw', on: boolean) => agentRoutesFor(level, false, false, false, false, false, false, on).filter((r) => r.path.startsWith('/fidmanMeetings/') && r.allowed).map((r) => r.method);
    expect([paths('rw', false), paths('ro', true), paths('rw', true)]).toEqual([[], ['GET', 'GET'], ['GET', 'GET', 'POST']]);
    expect(agentRefusalReason('ro', 'POST', '/fidmanMeetings/207/' + meetingId)).toBeTruthy();
    expect(['ADMIN', 'ENVI_EMPLOYEE', 'ENVI_COOPERATOR', null].map(meetingsRoleEnabled)).toEqual([true, true, false, false]);
    const refused: Parameters<typeof run>[0][] = [{ machine: false }, { enabled: false }, { who: { isPersonAgent: false } }, { who: { systemRoleName: 'CLIENT' } }, { params: { contractId: '0' } }, { params: { meetingId: '../start' } },
        { method: 'DELETE' }, { method: 'POST', sent: items, who: { personAgentPsDb: 'ro' } }];
    for (const change of refused) {
        const { res, send } = await run(change);
        expect(send).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
    }
    delete process.env.FIDMAN_MEETINGS;
    expect((await run()).send).not.toHaveBeenCalled();
});

test('przekazuje osobę z sesji i sprawdza, że odpowiedź dotyczy tego spotkania', async () => {
    const read = await run();
    expect(read.send.mock.calls[0][0]).toBe('https://nowy.fidman.eu/api/ps-sync/meetings/207/' + meetingId);
    expect(read.send.mock.calls[0][1]?.headers).toMatchObject({ 'X-PS-Person-Id': '22', 'X-PS-System-Role': 'ENVI_EMPLOYEE' });
    expect(read.res.send).toHaveBeenCalledWith({ ...view, psCases });
    const saved = { contractId: 207, meetingId, saved: 1 };
    const write = await run({ method: 'POST', sent: items, reply: saved });
    expect(write.send.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify(items) });
    expect(write.res.send).toHaveBeenCalledWith(saved);
    for (const reply of [{ ...view, contractId: 208 }, { ...view, meetingId: 'x' }, { ...view, email: 'a' }]) expect((await run({ reply })).res.status).toHaveBeenCalledWith(503);
    expect((await run({ baseUrl: 'https://inny.example' })).send).not.toHaveBeenCalled();
    expect((await run({ method: 'POST', sent: { ...items, extra: 1 } })).res.status).toHaveBeenCalledWith(422);
});

test('sprawa PS w propozycji musi być z tej umowy, a jej nazwę wpisuje PS', async () => {
    const link = (id: unknown) => ({ scratchVersion: 1, items: [{ type: 'NEW' }, { type: 'LINK', matterId: null, psCase: { id, label: 'zmyślona' } }] });
    const good = await run({ method: 'POST', sent: link(912), reply: { contractId: 207, meetingId, saved: 2 } });
    expect(JSON.parse(String(good.send.mock.calls[0][1]?.body)).items).toEqual([{ type: 'NEW' }, { type: 'LINK', matterId: null, psCase: { id: 912, label: psCases[0].label } }]);
    for (const id of [913, '912', null]) {
        const bad = await run({ method: 'POST', sent: link(id) });
        expect(bad.send).not.toHaveBeenCalled();
        expect(bad.res.send).toHaveBeenCalledWith(expect.objectContaining({ reasons: ['Pozycja 2: nie ma takiej sprawy PS na tej umowie'] }));
    }
});

test('odmowa FIDmana wraca z powodami, a nie jako zapis', async () => {
    const refused = await run({ method: 'POST', sent: items, status: 422, reply: { reasons: ['Pozycja 1: cytatu nie ma w brudnopisie'] } });
    expect(refused.res.status).toHaveBeenCalledWith(422);
    expect(refused.res.send).toHaveBeenCalledWith(expect.objectContaining({ reasons: ['Pozycja 1: cytatu nie ma w brudnopisie'] }));
    expect((await run({ status: 404 })).res.status).toHaveBeenCalledWith(403);
    expect((await run({ method: 'POST', sent: items, status: 500 })).res.status).toHaveBeenCalledWith(503);
});
