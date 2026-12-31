jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), pool: {} }));
jest.mock('../../contracts/fidmanSync/FidmanSync', () => ({ isContractInspector: jest.fn() }));
jest.mock('../../letters/fidmanMail/FidmanMailRepository', () => ({ __esModule: true, default: { account: jest.fn(), target: jest.fn() } }));
jest.mock('../NoteRepository');
jest.mock('../../ai/aiTasks', () => ({ AiUnavailable: class AiUnavailable extends Error {}, complete: jest.fn(async () => { throw new Error('model'); }), modelFor: jest.fn(), transcribe: jest.fn() }));
import express from 'express';
import { once } from 'events';
import { AddressInfo } from 'net';
import { isContractInspector } from '../../contracts/fidmanSync/FidmanSync';
import FidmanMailRepository from '../../letters/fidmanMail/FidmanMailRepository';
import { fidmanNotes } from '../fidmanNotes';
import NoteRepository from '../NoteRepository';

// GLOS_INSPEKTORA-3: przejście tylko dla serwera FIDmana, z kontrolą osoby przy każdym wywołaniu.
const repo = jest.mocked(NoteRepository);
const role = jest.mocked(isContractInspector);
const { account, target } = jest.mocked(FidmanMailRepository);
const token = 'n'.repeat(48);
const TEXT = 'Wykop przy studni S4 zalany';
const who = { personId: 8, contractId: 5, fidmanContractId: 77 };
const add = { ...who, body: TEXT, requestId: 'proba-0001' };
const app = express().use('/fidmanNotes', fidmanNotes);
let rows: any[];
let errors: jest.SpyInstance;

async function call(op: string, body: unknown, headers: Record<string, string> = {}) {
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/fidmanNotes/${op}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : undefined };
    } finally {
        server.close();
    }
}

beforeEach(() => {
    jest.resetAllMocks();
    errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.FIDMAN_NOTES_TOKEN = token;
    delete process.env.FIDMAN_MAIL_TOKEN;
    account.mockResolvedValue({ systemRoleName: 'EXTERNAL_USER', systemEmail: 'x@test.invalid' } as any);
    target.mockResolvedValue({} as any);
    role.mockResolvedValue(true);
    rows = [];
    repo.columnsOf.mockResolvedValue([null, 5, null]);
    repo.byRequest.mockImplementation(async (personId, requestId) => rows.find((r) => r.personId === personId && r.requestId === requestId));
    repo.find.mockImplementation(async (id) => rows.find((r) => r.id === id));
    repo.insert.mockImplementation(async (_place, note) => rows.push({ ...note, id: rows.length + 1, version: 1, createdAt: '2026-12-31T10:00:00Z', personName: 'Iwo Inspektor', topicTitle: 'wewnętrzny', photoIds: [] }));
    repo.sentByInspector.mockResolvedValue([]);
});
afterAll(() => { delete process.env.FIDMAN_NOTES_TOKEN; });

test('zapis trafia do umowy jako notatka inspektora, a odpowiedź niesie tylko jego tekst i datę', async () => {
    expect(await call('add', add)).toEqual({ status: 200, body: { id: 1, body: TEXT, createdAt: '2026-12-31T10:00:00Z' } });
    expect(repo.columnsOf).toHaveBeenCalledWith({ contractId: 5 });
    expect(rows[0]).toMatchObject({ personId: 8, isByAgent: false, fromInspector: true, body: TEXT });
});

test('podwójne wysłanie i zgubiona odpowiedź dają jedną notatkę, inna treść pod tym samym numerem jest odrzucona', async () => {
    const first = await call('add', add);
    expect(await call('add', add)).toEqual(first);
    // Dwa równoczesne wysłania: drugie trafia na unikalny klucz w bazie.
    repo.byRequest.mockResolvedValueOnce(undefined);
    repo.insert.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
    expect(await call('add', add)).toEqual(first);
    expect(rows).toHaveLength(1);
    expect(await call('add', { ...add, body: 'Inna treść' })).toEqual({ status: 409, body: { error: 'CONFLICT' } });
});

test.each([
    ['brak konta, konto wyłączone albo zdjęty znacznik', () => account.mockResolvedValue(undefined as any)],
    ['umowa spoza PS albo inny numer w FIDmanie', () => target.mockResolvedValue(undefined as any)],
    ['cudza umowa albo rola odebrana w trakcie pisania', () => role.mockResolvedValue(false)],
])('%s: odmowa zapisu i odczytu', async (_name, arrange) => {
    arrange();
    for (const [op, body] of [['add', add], ['list', who]] as const) expect(await call(op, body)).toEqual({ status: 403, body: { error: 'FORBIDDEN' } });
    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.sentByInspector).not.toHaveBeenCalled();
});

test('zły albo wspólny klucz, przeglądarka i brak klucza po stronie PS nie wchodzą', async () => {
    const statuses = async (headers = {}) => (await call('add', add, headers)).status;
    expect(await statuses({ Authorization: `Bearer ${'z'.repeat(48)}` })).toBe(401);
    expect(await statuses({ Origin: 'https://test.invalid' })).toBe(401);
    expect(await statuses({ Cookie: 'a=b' })).toBe(401);
    process.env.FIDMAN_MAIL_TOKEN = token;
    expect(await statuses()).toBe(401);
    delete process.env.FIDMAN_MAIL_TOKEN;
    delete process.env.FIDMAN_NOTES_TOKEN;
    expect(await statuses()).toBe(401);
    expect(account).not.toHaveBeenCalled();
});

test.each([
    ['bez numeru próby', { ...add, requestId: undefined }], ['pusta', { ...add, body: '  ' }], ['za długa', { ...add, body: 'a'.repeat(10_001) }],
    ['ze zdjęciem', { ...add, photos: [] }], ['z podaną datą albo autorem', { ...add, isByAgent: true }], ['z tematem', { ...add, topicId: 3 }],
])('notatka %s jest odrzucona', async (_name, body) => {
    expect(await call('add', body)).toEqual({ status: 400, body: { error: 'INVALID' } });
    expect(repo.insert).not.toHaveBeenCalled();
});

test('lista: tylko własne, po 20, z informacją o starszych', async () => {
    repo.sentByInspector.mockResolvedValue(Array.from({ length: 21 }, (_, i) => ({ id: 30 - i, body: 'n', createdAt: 'd', personName: 'Iwo', topicTitle: 'wewnętrzny' })) as any);
    const { body } = await call('list', { ...who, before: 40 });
    expect(repo.sentByInspector).toHaveBeenCalledWith(8, 5, 21, 40);
    expect([body.notes.length, body.more, Object.keys(body.notes[0])]).toEqual([20, true, ['id', 'body', 'createdAt']]);
});

test('awaria bazy: 503, a treść notatki nie trafia do logu ani odpowiedzi', async () => {
    repo.insert.mockRejectedValue(Object.assign(new Error(`INSERT ... '${TEXT}'`), { code: 'ER_LOCK_DEADLOCK' }));
    expect(await call('add', add)).toEqual({ status: 503, body: { error: 'UNAVAILABLE' } });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(TEXT);
});
