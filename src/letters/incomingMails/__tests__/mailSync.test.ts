jest.mock('../../../tools/ToolsDb');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: () => 'x'.repeat(48) }));

import MailSyncController, { MailSyncDeps, MailSyncStore } from '../MailSyncController';
import { MailGateway, RawMeta } from '../ImapMailboxGateway';
import { SyncedLocation, SyncedMessage, SyncMailbox } from '../MailboxMessageRepository';

/** Pamięciowy odpowiednik repozytorium z tym samym kontraktem (kolizje, wiersz agenta, kursor). SQL sprawdza test integracyjny na bazie lokalnej. */
class FakeStore implements MailSyncStore {
    mails = new Map<string, { id: number; msg: SyncedMessage; agent: boolean; locations: number }>();
    locations: (SyncedLocation & { mailId: number; deletedAt?: boolean })[] = [];
    states = new Map<string, { uidValidity: string; lastUid: number; error?: string | null; runs: number }>();
    locked = new Set<string>();
    boxes: SyncMailbox[] = [{ id: 1, code: 'p1', address: 'p1@envi.com.pl', passwordVersion: 1 }];
    key = (m: number, f: string) => `${m}|${f}`;

    async syncableMailboxes(ids?: number[]) { return this.boxes.filter((b) => !ids || ids.includes(b.id)); }
    async tryLock(name: string) {
        if (this.locked.has(name)) return null;
        this.locked.add(name);
        return { release: async () => void this.locked.delete(name) };
    }
    async getState(m: number, f: string) { const s = this.states.get(this.key(m, f)); return s && { uidValidity: s.uidValidity, lastUid: s.lastUid }; }
    async resetFolder(_c: any, m: number, f: string, uv: string) {
        this.locations = this.locations.filter((l) => !(l.mailboxId === m && l.folder === f && l.uidValidity !== uv));
        this.states.set(this.key(m, f), { uidValidity: uv, lastUid: 0, runs: this.states.get(this.key(m, f))?.runs ?? 0 });
    }
    async advanceCursor(_c: any, m: number, f: string, uv: string, uid: number) {
        const s = this.states.get(this.key(m, f));
        if (s && s.uidValidity === uv) s.lastUid = Math.max(s.lastUid, uid);
    }
    async recordRun(m: number, f: string, error: string | null) {
        const s = this.states.get(this.key(m, f)) ?? { uidValidity: '0', lastUid: 0, runs: 0 };
        this.states.set(this.key(m, f), { ...s, error, runs: s.runs + 1 });
    }
    async statuses(ids: number[]) {
        return ids.map((id) => ({ mailboxId: id, lastRunAt: new Date(), error: [...this.states].find(([k, s]) => k.startsWith(`${id}|`) && s.error)?.[1].error ?? null }));
    }
    async partialUids(m: number, f: string, uv: string, limit: number) {
        return this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && this.mails.get(this.byId(l.mailId)!)!.msg.status === 'PARTIAL').map((l) => l.uid).slice(0, limit);
    }
    byId(id: number) { return [...this.mails.entries()].find(([, v]) => v.id === id)?.[0]; }
    async liveUids(m: number, f: string, uv: string) { return this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && !l.deletedAt).map((l) => l.uid); }
    async markDeleted(m: number, f: string, uv: string, uids: number[]) {
        this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && uids.includes(l.uid)).forEach((l) => (l.deletedAt = true));
    }
    async parentThreadKey(id: string | null) { return id && this.mails.has(id) ? this.mails.get(id)!.msg.threadKey : null; }
    async adoptChildren() { /* pokryte testem integracyjnym */ }
    async storeMessage(_c: any, message: SyncedMessage, loc: SyncedLocation, collisionId: (id: string) => string) {
        let current = message;
        let collision = false;
        let row = this.mails.get(current.messageId);
        if (row && row.locations > 0 && !row.agent && row.msg.contentHash !== current.contentHash) {
            collision = true;
            current = { ...current, messageId: collisionId(current.messageId) };
            row = this.mails.get(current.messageId);
        }
        if (!row) {
            row = { id: this.mails.size + 1, msg: current, agent: false, locations: 0 };
            this.mails.set(current.messageId, row);
        } else if (row.msg.status === 'PARTIAL' && current.status === 'COMPLETE') row.msg = current;
        if (!this.locations.some((l) => l.mailboxId === loc.mailboxId && l.folder === loc.folder && l.uidValidity === loc.uidValidity && l.uid === loc.uid)) {
            this.locations.push({ ...loc, mailId: row.id });
            row.locations++;
        }
        return { incomingMailId: row.id, messageId: current.messageId, collision };
    }
}

type Msg = { uid: number; messageId?: string; subject?: string; inReplyTo?: string };
class FakeGateway implements MailGateway {
    opened: Array<{ path: string; readOnly: boolean }> = [];
    folders: Record<string, { uidValidity: string; messages: Msg[] }> = { INBOX: { uidValidity: '10', messages: [] }, Sent: { uidValidity: '20', messages: [] } };
    current = 'INBOX';
    failBody = false;
    searchFails = false;
    async sentFolderPath() { return 'Sent'; }
    async openReadOnly(path: string) { this.opened.push({ path, readOnly: true }); this.current = path; return { uidValidity: this.folders[path].uidValidity, uidNext: 1 }; }
    private msgs() { return this.folders[this.current].messages; }
    async searchUidsFrom(from: number) { if (this.searchFails) throw new Error('Serwer poczty nie zwrócił wyniku wyszukiwania.'); return this.msgs().map((m) => m.uid).filter((u) => u >= from).sort((a, b) => a - b); }
    async searchAllUids() { return this.msgs().map((m) => m.uid); }
    async fetchMeta(uids: number[]): Promise<RawMeta[]> {
        return this.msgs().filter((m) => uids.includes(m.uid)).sort((a, b) => a.uid - b.uid).map((m) => ({
            uid: m.uid, size: 100 + m.uid, internalDate: new Date('2026-01-01T10:00:00Z'), referencesHeader: null,
            envelope: { messageId: m.messageId, subject: m.subject ?? 'Temat', date: new Date('2026-01-01T09:00:00Z'), from: [{ address: 'a@x.pl' }], to: [{ address: 'p1@envi.com.pl' }], inReplyTo: m.inReplyTo },
            bodyStructure: { type: 'text/plain', size: 10 },
        }));
    }
    async downloadText() { if (this.failBody) throw new Error('timeout'); return { text: 'treść', truncated: false }; }
    async downloadStream(): Promise<any> { throw new Error('nie uzywane'); }
    async logout() { /* */ }
}

let store: FakeStore;
let gateway: FakeGateway;
let clock: number;
const deps = (extra: Partial<MailSyncDeps> = {}): MailSyncDeps => ({
    store, connect: async () => gateway, transaction: (work) => work(undefined as any), now: () => clock, ...extra,
});
const run = (budgetMs = 60000, d: Partial<MailSyncDeps> = {}) => new MailSyncController(deps(d)).run({ budgetMs });

beforeEach(() => {
    store = new FakeStore();
    gateway = new FakeGateway();
    clock = 1000;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('nowy mail daje jedna wiadomosc i jedno polozenie, ponowny przebieg nic nie dodaje', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    await run();
    expect([store.mails.size, store.locations.length]).toEqual([1, 1]);
    await run();
    expect([store.mails.size, store.locations.length]).toEqual([1, 1]);
    expect(store.states.get('1|INBOX')!.lastUid).toBe(1);
});

test('ten sam Message-ID w INBOX i Sent to jedna wiadomosc i dwa polozenia', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>' }];
    await run();
    expect([store.mails.size, store.locations.length]).toEqual([1, 2]);
    expect(store.locations.map((l) => l.direction).sort()).toEqual(['IN', 'OUT']);
});

test('inna wiadomosc z tym samym Message-ID dostaje klucz pochodny, nie nadpisuje pierwszej', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', subject: 'Pierwszy' }, { uid: 2, messageId: '<a@x>', subject: 'Drugi' }];
    await run();
    expect(store.mails.size).toBe(2);
    expect(store.mails.get('<a@x>')!.msg.subject).toBe('Pierwszy');
});

test('usuniety UID dostaje DeletedAt, reszta zostaje', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }, { uid: 2, messageId: '<b@x>' }];
    await run();
    gateway.folders.INBOX.messages = [{ uid: 2, messageId: '<b@x>' }];
    await run();
    expect(store.locations.map((l) => [l.uid, !!l.deletedAt])).toEqual([[1, true], [2, false]]);
});

test('zmiana UIDVALIDITY: stare polozenia znikaja, nowe powstaja, liczba wiadomosci bez zmian', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    await run();
    gateway.folders.INBOX = { uidValidity: '11', messages: [{ uid: 7, messageId: '<a@x>' }] };
    await run();
    expect(store.mails.size).toBe(1);
    expect(store.locations.filter((l) => l.folder === 'INBOX').map((l) => [l.uidValidity, l.uid])).toEqual([['11', 7]]);
});

test('wyczerpany budzet: remaining>0, kursor = ostatni zapisany, nastepny przebieg bez dziur', async () => {
    gateway.folders.INBOX.messages = Array.from({ length: 45 }, (_, i) => ({ uid: i + 1, messageId: `<m${i}@x>` }));
    let ticks = 0;
    const report = await run(250, { now: () => 1000 + ticks++ * 100 });
    expect(report.remaining).toBeGreaterThan(0);
    const cursor = store.states.get('1|INBOX')!.lastUid;
    expect(cursor).toBeLessThan(45);
    expect(store.locations.length).toBe(cursor);
    await run();
    expect(store.mails.size).toBe(45);
    expect(store.states.get('1|INBOX')!.lastUid).toBe(45);
});

test('mail bez Message-ID ma stabilny klucz i nie dubluje sie', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1 }];
    await run();
    gateway.folders.INBOX = { uidValidity: '11', messages: [{ uid: 1 }] };
    await run();
    expect(store.mails.size).toBe(2); // inna numeracja = inne polozenie = inny klucz (akceptowane, rzadkie)
    await run();
    expect(store.mails.size).toBe(2);
});

test('blad pobrania tresci zapisuje sama koperte jako PARTIAL, a nastepny przebieg ja uzupelnia', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    gateway.failBody = true;
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'PARTIAL', body: '' });
    expect(store.states.get('1|INBOX')!.lastUid).toBe(1);
    gateway.failBody = false;
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'COMPLETE', body: 'treść' });
});

test('blad logowania jednej skrzynki nie zatrzymuje drugiej i zostaje w stanie', async () => {
    store.boxes.push({ id: 2, code: 'p2', address: 'p2@envi.com.pl', passwordVersion: 1 });
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    const report = await run(60000, { connect: async (b) => { if (b.id === 1) throw Object.assign(new Error('x'), { authenticationFailed: true }); return gateway; } });
    expect(report.mailboxes.find((m) => m.id === 1)!.error).toMatch(/Logowanie/);
    expect(store.mails.size).toBe(1);
});

test('wyszukiwanie zwracajace blad nie jest traktowane jak pusty folder: nic nie jest oznaczone jako usuniete', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    await run();
    gateway.searchFails = true;
    const report = await run();
    expect(store.locations.every((l) => !l.deletedAt)).toBe(true);
    expect(report.mailboxes[0].error).toMatch(/wyszukiwania/);
});

test('zajeta blokada folderu: folder pominiety, zgloszone busy', async () => {
    const { lockName } = jest.requireActual('../MailboxMessageRepository');
    store.locked.add(lockName(1, 'INBOX'));
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    const report = await run();
    expect(report.mailboxes[0].busy).toBe(true);
    expect(store.mails.size).toBe(0);
});

test('wszystkie foldery otwierane tylko do odczytu', async () => {
    await run();
    expect(gateway.opened.length).toBe(2);
    expect(gateway.opened.every((o) => o.readOnly)).toBe(true);
});
