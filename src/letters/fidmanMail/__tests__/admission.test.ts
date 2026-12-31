import express from 'express';
import { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import { slots } from '../slots';
import { fidmanMail } from '../router';
import CorrespondenceController from '../../incomingMails/CorrespondenceController';
import Repo from '../FidmanMailRepository';

jest.mock('../FidmanMailRepository', () => ({
    __esModule: true,
    default: class {
        static account: jest.Mock = jest.fn(async () => ({ systemRoleName: 'ENVI_EMPLOYEE' }));
        static async target({ contractId }: { contractId: number }) {
            return { mailboxId: contractId, address: 'test@example.invalid' };
        }
        async members() { return [{ id: 1 }]; }
        async unread() { return []; }
        async contracts() { return []; }
    },
}));
jest.mock('../../../mailboxes/MailboxController', () => ({
    __esModule: true, default: { readableForActiveAccount: async () => [{ id: 1 }, { id: 2 }, { id: 3 }] },
}));
jest.mock('../../../persons/projectAssignments/ProjectAssignmentRepository', () => ({
    __esModule: true, default: { findMembership: async () => [] },
}));
jest.mock('../../incomingMails/CorrespondenceController', () => ({
    __esModule: true, default: { forReadableMailbox: jest.fn() }, CorrespondenceError: class extends Error {},
}));
jest.mock('../../incomingMails/MailboxMessageRepository', () => ({
    __esModule: true, default: class { async statuses() { return []; } },
}));
jest.mock('../../mailDispatches/DeliveryController', () => ({
    __esModule: true, default: class {
        async createDraft() { return { attachments: [] }; }
        async save() { return { attachments: [] }; }
        async upload() { return { attachments: [] }; }
        async preview() { return { filename: 'draft.txt', content: Buffer.from('draft file') }; }
        async send() { return { state: 'SENDING' }; }
    },
}));
jest.mock('../../mailDispatches/addressBook');
jest.mock('../../mailDispatches/dispatchSource');

const old = process.env.FIDMAN_MAIL_TOKEN;
const token = 'x'.repeat(48);
const app = express();
let idle = 0;
app.use((_, res, next) => {
    // Skracamy jedynie czas oczekiwania na prawdziwym gnieździe HTTP.
    if (idle) {
        const set = res.setTimeout.bind(res);
        res.setTimeout = (ms, cb) => set(ms ? idle : 0, cb);
    }
    next();
});
app.use('/fidmanMail', fidmanMail);
const server = app.listen(0, '127.0.0.1');
beforeAll(async () => {
    process.env.FIDMAN_MAIL_TOKEN = token;
    if (!server.listening) await new Promise<void>((ok) => server.once('listening', ok));
});
afterAll(() => {
    server.close();
    if (old === undefined) delete process.env.FIDMAN_MAIL_TOKEN;
    else process.env.FIDMAN_MAIL_TOKEN = old;
});
const call = (op: string, extra = {}, signal?: AbortSignal, headers = {}) =>
    fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/fidmanMail/' + op, {
        signal, method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ personId: 1, contractId: 1, fidmanContractId: 1, ...extra }),
    });
const file = (signal?: AbortSignal) => call('attachment', { messageId: 1, part: '2' }, signal);
const write = () => Promise.all([
    call('draft/save', { draftId: 1, version: 1, bodyText: 'x' }),
    call('draft/create', { kind: 'NEW' }),
    call('draft/send', { draftId: 1, version: 1 }),
]);
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const streams: PassThrough[] = [];
let release: () => void;
const sync = jest.fn();
const close = jest.fn(async () => {});
beforeEach(() => {
    jest.clearAllMocks();
    const blocked = new Promise<void>((ok) => (release = ok));
    sync.mockImplementation(async (_user, { mailboxIds: [id] }) => {
        await blocked;
        return { mailboxes: [{ id, lastSuccessAt: new Date(0) }] };
    });
    (CorrespondenceController.forReadableMailbox as jest.Mock).mockReturnValue({
        sync,
        openAttachment: async () => {
            const content = new PassThrough();
            streams.push(content);
            content.write('A');
            return { filename: 'a', content, close };
        },
    });
});
afterEach(async () => {
    idle = 0;
    release();
    for (const stream of streams.splice(0)) stream.end();
    await wait(20);
});

test('porzucone wysyłki natychmiast opuszczają kolejkę bez uruchamiania operacji', async () => {
    const acquire = slots(3, 2);
    const first = await acquire(true);
    const second = await acquire(true);
    const controller = new AbortController();
    const cancelled = acquire(true, controller.signal);
    controller.abort();
    const read = await acquire(false);
    expect(await cancelled).toBeNull();
    expect(read).toBeInstanceOf(Function);
    first?.();
    second?.();
    read?.();
});

test('dwie synchronizacje i dwa strumienie nie blokują tworzenia, zapisu ani wysyłki', async () => {
    const refreshes = [call('refresh'), call('refresh', { contractId: 2 })];
    try {
        const downloads = await Promise.all([file(), file()]);
        const saved = await write();
        expect(saved.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(downloads.map((r) => r.status)).toEqual([200, 200]);
        expect(streams).toHaveLength(2);
        expect(sync).toHaveBeenCalledTimes(2);
    } finally {
        release();
        await Promise.all(refreshes);
    }
}, 12000);

test('12 osób dostaje wspólny wynik po kontroli dostępu każdej osoby', async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => call('refresh', { personId: i + 1 }));
    await wait(3200);
    release();
    const all = await Promise.all(tasks);
    expect(all.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(await Promise.all(all.map((r) => r.json()))).toEqual(Array(12).fill({ ok: true, syncedAt: new Date(0).toISOString() }));
    expect(sync).toHaveBeenCalledTimes(1);
    expect(Repo.account).toHaveBeenCalledTimes(12);
}, 10000);

test('trzecia skrzynka czeka, współdzielone odświeżenie nie uruchamia kolejnego pobrania', async () => {
    const tasks = [1, 2, 3, 1].map((contractId) => call('refresh', { contractId }));
    for (let i = 0; i < 100 && (Repo.account as jest.Mock).mock.calls.length < 4; i++) await wait(10);
    const active = sync.mock.calls.length;
    const users = (Repo.account as jest.Mock).mock.calls.length;
    release();
    const all = await Promise.all(tasks);
    expect(users).toBe(4);
    expect(active).toBe(2);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(all.every((r) => r.status === 200)).toBe(true);
});

test('miniatury wiadomości i szkicu dzielą jedno miejsce, pobranie i upload korzystają z drugiego', async () => {
    const thumb = { 'X-Mail-Thumb': '1' };
    const mail = { messageId: 1, part: '2' };
    const draft = { draftId: 1, version: 1, index: 0 };
    const active = await call('attachment', mail, undefined, thumb);
    expect(active.status).toBe(200);
    const queued = [
        call('draft/file', draft, undefined, thumb),
        call('attachment', mail, undefined, thumb),
        call('draft/file', draft, undefined, thumb),
    ];
    const download = await call('draft/file', draft);
    const upload = await call('draft/upload', {
        draftId: 1, version: 1, uploadId: 'a', contentType: 'text/plain', filename: 'a', base64: 'YQ==',
    });
    const extra = await Promise.all(queued);
    expect([download.status, upload.status, ...extra.map((r) => r.status)]).toEqual([200, 200, 503, 503, 503]);
    expect(await download.text()).toBe('draft file');
    for (const r of extra) expect(await r.json()).toEqual({ error: 'UNAVAILABLE' });
    expect(Repo.account).toHaveBeenCalledTimes(3);
    streams[0].end();
    expect(await active.text()).toBe('A');
    expect((await call('draft/file', draft, undefined, thumb)).status).toBe(200);
}, 12000);

test('nadmiarowy upload dostaje 503, zwykły odczyt przechodzi', async () => {
    // Bez uchwytu do odpowiedzi sprzątanie pamięci zamyka strumień i zwalnia miejsce w kolejce.
    const open = await Promise.all([file(), file()]);
    expect((await call('state')).status).toBe(200);
    const result = await call('draft/upload', { draftId: 1, version: 1, uploadId: 'a', contentType: 'text/plain', filename: 'a', base64: 'YQ==' });
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'UNAVAILABLE' });
    expect(Repo.account).toHaveBeenCalledTimes(3);
    expect(open.map((r) => r.status)).toEqual([200, 200]);
}, 10000);

test('zerwane i bezczynne połączenie oddają oba miejsca', async () => {
    idle = 150;
    const abort = new AbortController();
    await Promise.all([file(abort.signal), file()]);
    abort.abort();
    for (let i = 0; i < 100 && close.mock.calls.length < 2; i++) await wait(10);
    expect(close).toHaveBeenCalledTimes(2);
    expect(streams.every((stream) => stream.destroyed)).toBe(true);
    idle = 0;
    expect((await Promise.all([file(), file()])).map((r) => r.status)).toEqual([200, 200]);
});
