import type { Request, Response as ExpressResponse } from 'express';
import { fidmanProcedure, procedureRoleEnabled } from '../fidmanProcedure';
import { agentRefusalReason, agentRoutesFor } from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_PROCEDURE;
beforeEach(() => { process.env.FIDMAN_PROCEDURE = '1'; });
afterEach(() => {
    if (previous === undefined) delete process.env.FIDMAN_PROCEDURE;
    else process.env.FIDMAN_PROCEDURE = previous;
});

const base = 'https://nowy.fidman.eu/api/ps-sync/start/207';
const context = { contractId: 207, number: null, name: 'Umowa' };
const state = {
    ...context, revision: 3, canPropose: true, delivery: { designer: 'CONTRACTOR' },
    procedure: { state: 'draft', tasks: [] }, protocols: [], securities: { requirements: [] }, proposals: { latest: { version: 2 }, approved: null },
};
const version = 'a'.repeat(64);
const file = { fileId: 'abc-A_1', version };
const item = { ...file, name: 'A.pdf', mimeType: 'application/pdf', caseType: 19, origin: null, readable: true };
const pinned = { ...item, fileId: 'b', caseType: null, origin: 'Pismo' };
const list = { ...context, section: 'documents', offset: 0, total: 2, next: null, incomplete: false, skipped: 0, items: [item, pinned] };
const text = { ...context, section: 'document', ...file, fileName: 'A.pdf', offset: 1, total: 5, next: 4, text: 'abc' };
const proposal = { baseRevision: 3, previousVersion: 2, payload: { kind: 'procedure', tasks: [] } };
const saved = { contractId: 207, version: 3, baseRevision: 3, kind: 'procedure' };
const user = { isPersonAgent: true, enviId: 22, systemRoleName: 'ENVI_EMPLOYEE', personAgentPsDb: 'ro' };

async function run(changes: {
    area?: "takeover"; params?: Record<string, string>; who?: Partial<typeof user>; enabled?: boolean; machine?: boolean; key?: string;
    method?: string; json?: boolean; sent?: unknown; reply?: unknown; status?: number; baseUrl?: string; fails?: boolean;
} = {}) {
    const req = {
        method: changes.method ?? 'GET', params: { contractId: '207', ...changes.params }, body: changes.sent,
        is: () => changes.json ?? true,
        headers: { 'x-envi-sb-agent-key': changes.key ?? 'fixture', 'x-ps-person-id': '1', 'x-ps-system-role': 'ADMIN' },
        session: { userData: { ...user, ...changes.who } },
    } as unknown as Request;
    const res = { locals: { authenticatedMachine: changes.machine ?? true }, setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(), send: jest.fn() };
    const send = jest.fn(async (_url: unknown, _options?: RequestInit) => {
        if (changes.fails) throw new Error('sekret z sieci');
        const reply = changes.reply ?? state;
        return new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), { status: changes.status ?? 200 });
    });
    const target = () => ({ baseUrl: changes.baseUrl ?? 'https://nowy.fidman.eu', token: 'test-only' });
    await fidmanProcedure({ enabled: async id => id === 22 && (changes.enabled ?? true), send, target }, changes.area)(req, res as unknown as ExpressResponse);
    return { res, send };
}
const post = (changes: Parameters<typeof run>[0] = {}) =>
    run({ method: 'POST', sent: proposal, reply: saved, ...changes, who: { personAgentPsDb: 'rw', ...changes.who } });

test('wyłącznik i rola: bez FIDMAN_PROCEDURE=1 nie ma tras ani połączenia', async () => {
    const paths = (...args: Parameters<typeof agentRoutesFor>) =>
        agentRoutesFor(...args).filter(r => r.path.startsWith('/fidmanProcedure/'));
    for (const level of ['ro', 'rw'] as const) {
        expect(paths(level)).toEqual([]);
        expect(paths(level, true, true, true, true, true)).toEqual([]);
        expect(paths(level, false, false, false, false, false, true).filter(r => r.allowed).map(r => r.method))
            .toEqual(level === 'rw' ? ['GET', 'GET', 'GET', 'POST', 'GET', 'GET', 'GET', 'POST'] : Array(6).fill('GET'));
    }
    expect(agentRefusalReason('ro', 'GET', '/fidmanProcedure/207/start')).toBeUndefined();
    expect(agentRefusalReason('ro', 'POST', '/fidmanProcedure/207/start/proposals')).toBeTruthy();
    expect(agentRefusalReason('rw', 'POST', '/fidmanProcedure/207/start/proposals')).toBeUndefined();
    expect(['ADMIN', 'ENVI_MANAGER', 'ENVI_EMPLOYEE', 'ENVI_COOPERATOR', null].map(procedureRoleEnabled))
        .toEqual([true, true, true, false, false]);
    for (const value of [undefined, '0', 'true', '']) {
        if (value === undefined) delete process.env.FIDMAN_PROCEDURE;
        else process.env.FIDMAN_PROCEDURE = value;
        expect(procedureRoleEnabled('ADMIN')).toBe(false);
        for (const { send, res } of [await run(), await post()]) {
            expect(send).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
        }
    }
});

test('brak klucza, roli, konta, prawa zapisu lub poprawnego adresu blokuje wywołanie stałym zdaniem', async () => {
    const page = { offset: '0' };
    const denied = [
        ...await Promise.all([
            { method: 'HEAD' }, { method: 'PUT' }, { machine: false }, { key: '' }, { enabled: false },
            { who: { isPersonAgent: false } }, { who: { personAgentPsDb: 'none' } }, { who: { systemRoleName: 'ENVI_COOPERATOR' } },
            { who: { enviId: 0 } }, ...['0', '0207', '-1', '1.5', '2147483648', 'x'].map(contractId => ({ params: { contractId } })),
            ...[{ offset: '-1' }, { offset: '01' }, { ...page, fileId: 'a/b', version }, { ...page, fileId: 'a' },
                { ...page, fileId: 'a', version: 'A'.repeat(64) }].map(params => ({ params })),
        ].map(run)),
        ...await Promise.all([{ who: { personAgentPsDb: 'ro' } }, { machine: false }, { key: '' }, { enabled: false },
            { who: { systemRoleName: 'ENVI_COOPERATOR' } }, { params: page }].map(post)),
    ];
    for (const { res, send } of denied) {
        expect(send).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    }
    for (const status of [403, 404]) for (const request of [run, post]) {
        const { res } = await request({ status, reply: { reasons: ['sekret'] } });
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.send).toHaveBeenCalledWith(denied[0].res.send.mock.calls[0][0]);
    }
    for (const baseUrl of ['https://example.org', 'http://nowy.fidman.eu', ''])
        expect((await run({ baseUrl })).send).not.toHaveBeenCalled();
});

test('odczyt Startu: tożsamość z sesji, stały adres i pełna treść', async () => {
    for (const systemRoleName of ['ADMIN', 'ENVI_MANAGER', 'ENVI_EMPLOYEE']) {
        const { send, res } = await run({ who: { systemRoleName } });
        expect(send).toHaveBeenCalledWith(base, expect.objectContaining({
            method: 'GET', redirect: 'error', signal: expect.any(AbortSignal),
            headers: { Authorization: 'Bearer test-only', 'X-PS-Person-Id': '22', 'X-PS-System-Role': systemRoleName },
        }));
        expect(res.send).toHaveBeenCalledWith(state);
    }
    const empty = { ...state, number: '1/2026', procedure: null, proposals: { latest: null, approved: null } };
    expect((await run({ reply: empty })).res.send).toHaveBeenCalledWith(empty);
});

test('dokumenty: lista z dowodami spoza spraw i tekst z ciągłością stron', async () => {
    const listed = await run({ params: { offset: '0' }, reply: list });
    expect(listed.send).toHaveBeenCalledWith(base + '/documents/list/0', expect.anything());
    expect(listed.res.send).toHaveBeenCalledWith(list);
    const read = await run({ params: { ...file, offset: '1' }, reply: text });
    expect(read.send).toHaveBeenCalledWith(`${base}/documents/read/abc-A_1/${version}/1`, expect.anything());
    expect(read.res.send).toHaveBeenCalledWith(text);
    for (const [status, expected] of [[400, 422], [409, 409], [422, 422], [403, 403], [500, 503]]) {
        const { res } = await run({ params: { ...file, offset: '1' }, status, reply: 'Conflict' });
        expect(res.status).toHaveBeenCalledWith(expected);
        expect(res.send).toHaveBeenCalledWith({ errorMessage: expect.any(String) });
    }
});

test('błędny kształt, obca umowa, nadmiarowe pola i za duża treść nie trafiają do odpowiedzi', async () => {
    const { name: _name, ...unnamed } = state;
    const cases: Parameters<typeof run>[0][] = [
        ...['nie json', [], unnamed, { ...state, secret: 'x' }, { ...state, contractId: 208 }, { ...state, number: 5 },
            { ...state, revision: '3' }, { ...state, revision: -1 }, { ...state, canPropose: 'tak' }, { ...state, delivery: null },
            { ...state, procedure: [] }, { ...state, protocols: null }, { ...state, securities: null }, { ...state, protocols: ['x'] }, { ...state, proposals: null }, { ...state, proposals: { latest: null } },
            { ...state, proposals: { latest: 'x', approved: null } }, { ...state, proposals: { latest: null, approved: null, secret: 1 } },
            { ...state, delivery: { text: 'x'.repeat(1_048_576) } }].map(reply => ({ reply })),
        ...[{ ...list, secret: 'x' }, { ...list, contractId: 208 }, { ...list, offset: 30 }, { ...list, next: 2 }, { ...list, section: 'document' },
            ...[{ ...item, secret: 'x' }, { ...item, caseType: 'x' }, { ...item, origin: 5 }, { ...item, version: null }]
                .map(row => ({ ...list, items: [row, pinned] }))].map(reply => ({ reply, params: { offset: '0' } })),
        ...[{ ...text, secret: 'x' }, { ...text, fileId: 'inny' }, { ...text, version: 'b'.repeat(64) }, { ...text, next: null },
            { ...text, contractId: 208 }].map(reply => ({ reply, params: { ...file, offset: '1' } })),
    ];
    for (const input of cases) {
        const { res } = await run(input);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.send).toHaveBeenCalledTimes(1);
        expect(res.send).toHaveBeenCalledWith({ errorMessage: expect.any(String) });
    }
});

test('propozycja: przekazana bez zmian, potwierdzona zgodnie z wysłaną', async () => {
    const { send, res } = await post();
    expect(send).toHaveBeenCalledWith(base + '/proposals', expect.objectContaining({
        method: 'POST', body: JSON.stringify(proposal), redirect: 'error',
        headers: { Authorization: 'Bearer test-only', 'X-PS-Person-Id': '22', 'X-PS-System-Role': 'ENVI_EMPLOYEE', 'Content-Type': 'application/json' },
    }));
    expect(res.send).toHaveBeenCalledWith(saved);
    const findings = { ...proposal, payload: { kind: 'findings', findings: [] } };
    expect((await post({ sent: findings, reply: { ...saved, kind: 'findings' } })).res.send)
        .toHaveBeenCalledWith({ ...saved, kind: 'findings' });
    // Terminy raportu mają w FIDmanie własną kolejkę, więc numer propozycji nie musi iść zaraz po previousVersion.
    const terms = { baseRevision: 0, previousVersion: 0, payload: { kind: 'reportTerms', values: {}, quotes: {}, notes: [], sources: [] } };
    const termsSaved = { ...saved, version: 9, baseRevision: 0, kind: 'reportTerms' };
    expect((await post({ sent: terms, reply: termsSaved })).res.send).toHaveBeenCalledWith(termsSaved);
    // Wskaźniki postępu tak samo.
    const indicators = { ...terms, payload: { kind: 'indicators', objects: [], splits: [], notes: [], sources: [] } };
    const indicatorsSaved = { ...termsSaved, kind: 'indicators' };
    expect((await post({ sent: indicators, reply: indicatorsSaved })).res.send).toHaveBeenCalledWith(indicatorsSaved);
    for (const input of [{ json: false }, ...[undefined, null, [], {}, { ...proposal, approve: true }, { ...proposal, baseRevision: '3' },
        { ...proposal, previousVersion: -1 }, { ...proposal, payload: null }, { ...proposal, payload: { kind: 'approve' } }]
        .map(sent => ({ sent }))]) {
        const bad = await run({ method: 'POST', who: { personAgentPsDb: 'rw' }, sent: proposal, ...input });
        expect(bad.send).not.toHaveBeenCalled();
        expect(bad.res.status).toHaveBeenCalledWith(422);
    }
    // Limit liczony w bajtach: polskie znaki zajmują po dwa.
    const sized = (bytes: number) => {
        const sent = { ...proposal, payload: { kind: 'procedure', text: '' } };
        const left = bytes - Buffer.byteLength(JSON.stringify(sent));
        sent.payload.text = 'ą'.repeat(Math.floor(left / 2)) + 'a'.repeat(left % 2);
        return sent;
    };
    expect((await post({ sent: sized(262_144) })).send).toHaveBeenCalledTimes(1);
    const large = await post({ sent: sized(262_145) });
    expect(large.send).not.toHaveBeenCalled();
    expect(large.res.status).toHaveBeenCalledWith(413);
});

test('409 i 422 podają tylko krótkie teksty powodów', async () => {
    const reasons = ['Brak\ncytatu', 5, { secret: 'x' }, '', 'ż'.repeat(400), ...Array(30).fill('Powód')];
    for (const status of [409, 422]) {
        const { res } = await post({ status, reply: { reasons, secret: 'x' } });
        expect(res.status).toHaveBeenCalledWith(status);
        const body = res.send.mock.calls[0][0];
        expect(Object.keys(body)).toEqual(['errorMessage', 'reasons']);
        expect(body.reasons).toHaveLength(20);
        expect(body.reasons.slice(0, 3)).toEqual(['Brak cytatu', 'ż'.repeat(300), 'Powód']);
        for (const reply of ['<html>', { reasons: 'x' }, { reasons: ['x'.repeat(262_144)] }]) {
            const unreadable = await post({ status, reply });
            expect(unreadable.res.status).toHaveBeenCalledWith(status);
            expect(unreadable.res.send).toHaveBeenCalledWith({ errorMessage: expect.any(String), reasons: [] });
        }
    }
    const tooLarge = await run({ status: 422, reply: { reasons: ['Start przekracza 256 KiB.'] } });
    expect(tooLarge.res.status).toHaveBeenCalledWith(422);
    expect(tooLarge.res.send).toHaveBeenCalledWith({ errorMessage: expect.any(String), reasons: ['Start przekracza 256 KiB.'] });
});

test('niepotwierdzony zapis: 503 z zakazem ponawiania w ciemno i bez szczegółów', async () => {
    for (const input of [{ status: 503 }, { status: 500 }, { status: 401 }, { fails: true }, { reply: 'nie json' },
        ...[{ ...saved, secret: 'x' }, { ...saved, contractId: 208 }, { ...saved, version: 2 }, { ...saved, baseRevision: 4 },
            { ...saved, kind: 'findings' }].map(reply => ({ reply }))]) {
        const { res, send } = await post(input);
        expect(send).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.send).toHaveBeenCalledWith({ errorMessage: expect.stringContaining('Nie ponawiaj zapisu w ciemno') });
    }
});

test('Odbiory mają własny kontekst i dokumenty, wymagają prawa zapisu i nie przyjmują protokołu Startu', async () => {
    const area = 'takeover';
    const reply = { ...context, revision: 3, canPropose: true, procedure: null, proposals: { latest: null } };
    const reasons = ['Sprawdź powiązania folderów.'];
    const mapping = await run({area, params:{offset:'0'}, status:422, reply:{reasons}});
    expect(mapping.res.status).toHaveBeenCalledWith(422);
    expect(mapping.res.send).toHaveBeenCalledWith(expect.objectContaining({reasons}));
    expect((await run({area, reply})).res.send).toHaveBeenCalledWith(reply);
    expect((await run({area, reply: list, params: {offset:'0'}})).res.send).toHaveBeenCalledWith(list);
    expect((await post({area})).send.mock.calls[0][0]).toBe(base.replace('/start/', '/takeover/') + '/proposals');
    for (const result of [await post({area, who:{personAgentPsDb:'ro'}}), await post({area, enabled:false}),
        await post({area, sent:{...proposal, payload:{kind:'protocol'}}})]) expect(result.send).not.toHaveBeenCalled();
});
