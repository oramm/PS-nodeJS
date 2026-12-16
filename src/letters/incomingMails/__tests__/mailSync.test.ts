jest.mock('../../../tools/ToolsDb');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: () => 'x'.repeat(48) }));

import MailSyncController, { MailSyncDeps, MailSyncStore } from '../MailSyncController';
import { MailGateway, RawMeta } from '../ImapMailboxGateway';
import { SyncedLocation, SyncedMessage, SyncMailbox } from '../MailboxMessageRepository';
import { decideStore } from '../mailSyncRules';

const LOCK_CONN = { lock: true } as any;

/**
 * Pamięciowy odpowiednik repozytorium. Decyzję zapisu (kolizja, nadpisanie PARTIAL) podejmuje ta sama funkcja
 * `decideStore` co w repozytorium; SQL (kolejka PARTIAL, przejmowanie wątków) sprawdza skrypt na MariaDB.
 */
class FakeStore implements MailSyncStore {
    mails = new Map<string, { id: number; msg: SyncedMessage; agent: boolean }>();
    locations: (SyncedLocation & { mailId: number; deletedAt?: boolean })[] = [];
    states = new Map<string, { uidValidity: string; lastUid: number; error?: string | null; runs: number }>();
    locked = new Set<string>();
    retried: number[] = [];
    conns = new Set<unknown>();
    boxes: SyncMailbox[] = [{ id: 1, code: 'p1', address: 'p1@envi.com.pl', passwordVersion: 1 }];
    key = (m: number, f: string) => `${m}|${f}`;
    private seen(conn: unknown) { this.conns.add(conn); }

    async syncableMailboxes(ids?: number[]) { return this.boxes.filter((b) => !ids || ids.includes(b.id)); }
    async tryLock(name: string) {
        if (this.locked.has(name)) return null;
        this.locked.add(name);
        return { conn: LOCK_CONN, release: async () => void this.locked.delete(name) };
    }
    async getState(c: any, m: number, f: string) { this.seen(c); const s = this.states.get(this.key(m, f)); return s && { uidValidity: s.uidValidity, lastUid: s.lastUid }; }
    async resetFolder(c: any, m: number, f: string, uv: string) {
        this.seen(c);
        this.locations = this.locations.filter((l) => !(l.mailboxId === m && l.folder === f && l.uidValidity !== uv));
        this.states.set(this.key(m, f), { uidValidity: uv, lastUid: 0, runs: this.states.get(this.key(m, f))?.runs ?? 0 });
    }
    async advanceCursor(c: any, m: number, f: string, uv: string, uid: number) {
        this.seen(c);
        const s = this.states.get(this.key(m, f));
        if (s && s.uidValidity === uv) s.lastUid = Math.max(s.lastUid, uid);
    }
    async recordRun(c: any, m: number, f: string, error: string | null) {
        if (c) this.seen(c);
        const s = this.states.get(this.key(m, f)) ?? { uidValidity: '0', lastUid: 0, runs: 0 };
        this.states.set(this.key(m, f), { ...s, error, runs: s.runs + 1 });
    }
    async statuses(ids: number[]) {
        return ids.map((id) => ({ mailboxId: id, lastRunAt: new Date(), error: [...this.states].find(([k, s]) => k.startsWith(`${id}|`) && s.error)?.[1].error ?? null }));
    }
    async partialUids(c: any, m: number, f: string, uv: string, limit: number) {
        this.seen(c);
        return this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && this.byId(l.mailId)!.msg.status === 'PARTIAL').map((l) => l.uid).slice(0, limit);
    }
    async markRetried(c: any, _m: number, _f: string, _uv: string, uid: number) { this.seen(c); this.retried.push(uid); }
    byId(id: number) { return [...this.mails.values()].find((v) => v.id === id); }
    async liveUids(c: any, m: number, f: string, uv: string) { this.seen(c); return this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && !l.deletedAt).map((l) => l.uid); }
    async markDeleted(c: any, m: number, f: string, uv: string, uids: number[]) {
        this.seen(c);
        this.locations.filter((l) => l.mailboxId === m && l.folder === f && l.uidValidity === uv && uids.includes(l.uid)).forEach((l) => (l.deletedAt = true));
    }
    async parentThreadKey(c: any, ids: string[]) { this.seen(c); return ids.map((id) => this.mails.get(id)?.msg.threadKey).find(Boolean) ?? null; }
    async adoptChildren(c: any) { this.seen(c); /* SQL przejmowania wątków: skrypt na MariaDB (dowody-r2) */ }
    async storeMessage(c: any, message: SyncedMessage, loc: SyncedLocation, collisionId: (id: string) => string) {
        this.seen(c);
        const at = this.locations.find((l) => l.mailboxId === loc.mailboxId && l.folder === loc.folder && l.uidValidity === loc.uidValidity && l.uid === loc.uid);
        const view = (r?: { id: number; msg: SyncedMessage; agent: boolean }) =>
            r && { id: r.id, contentHash: r.msg.contentHash, syncStatus: r.agent ? null : r.msg.status, locations: this.locations.filter((l) => l.mailId === r.id).length };
        const known = at && view(this.byId(at.mailId));
        let current = message;
        let decision = decideStore(message, known, view(this.mails.get(message.messageId)));
        const collision = decision.action === 'collision';
        if (collision) {
            current = { ...message, messageId: collisionId(message.messageId) };
            const twin = view(this.mails.get(current.messageId));
            decision = twin ? { action: 'update', id: twin.id, overwrite: twin.syncStatus === 'PARTIAL' && current.status === 'COMPLETE' } : { action: 'insert' };
        }
        let row = decision.action === 'update' ? this.byId(decision.id)! : undefined;
        if (!row) {
            row = { id: this.mails.size + 1, msg: current, agent: false };
            this.mails.set(current.messageId, row);
        } else if (decision.action === 'update' && decision.overwrite) row.msg = { ...current, messageId: row.msg.messageId };
        if (!at) this.locations.push({ ...loc, mailId: row.id });
        return { incomingMailId: row.id, messageId: current.messageId, threadKey: current.threadKey, collision };
    }
}

type Msg = { uid: number; messageId?: string; subject?: string; inReplyTo?: string; size?: number; body?: string; date?: unknown; hidden?: boolean; refs?: string };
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
    async searchExisting(uids: number[]) { return this.msgs().map((m) => m.uid).filter((u) => uids.includes(u)); }
    async fetchMeta(uids: number[]): Promise<RawMeta[]> {
        // `hidden`: serwer nie oddaje wiadomości w FETCH, choć UID istnieje.
        return this.msgs().filter((m) => uids.includes(m.uid) && !m.hidden).sort((a, b) => a.uid - b.uid).map((m) => ({
            uid: m.uid, size: m.size ?? 100 + m.uid, internalDate: new Date('2026-01-01T10:00:00Z'), referencesHeader: m.refs ?? null,
            envelope: { messageId: m.messageId, subject: m.subject ?? 'Temat', date: (m.date ?? new Date('2026-01-01T09:00:00Z')) as Date, from: [{ address: 'a@x.pl' }], to: [{ name: 'a@x.pl', address: 'p1@envi.com.pl' }], inReplyTo: m.inReplyTo },
            bodyStructure: { type: 'text/plain', size: 10, part: String(m.uid) },
        }));
    }
    async downloadText(uid: number) {
        if (this.failBody) throw new Error('timeout');
        return { text: this.msgs().find((m) => m.uid === uid)?.body ?? 'treść', truncated: false };
    }
    async downloadStream(): Promise<any> { throw new Error('nie uzywane'); }
    async logout() { /* */ }
}

let store: FakeStore;
let gateway: FakeGateway;
let clock: number;
const deps = (extra: Partial<MailSyncDeps> = {}): MailSyncDeps => ({
    store, connect: async () => gateway, transaction: (conn, work) => work(conn), now: () => clock, ...extra,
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

test('mail bez Message-ID: stabilny klucz w jednej numeracji UID; po zmianie UIDVALIDITY osobny wiersz (akceptowane)', async () => {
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

// ---- runda 2 (uwagi Astry po odbiorze kodu)

test('pkt 1: ta sama wiadomosc w Odebranych i Wyslanych z innym rozmiarem calosci (naglowki Received) to jeden wiersz', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', size: 1000, body: 'Pismo w zalaczeniu' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', size: 800, body: 'Pismo w zalaczeniu' }];
    await run();
    expect([store.mails.size, store.locations.length]).toEqual([1, 2]);
});

test('pkt 1: ten sam Message-ID, naglowki i rozmiary 800/1000, ale inna tresc - dwa wiersze, pierwszy nienadpisany', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', size: 800, body: 'Tresc skrzynki A' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', size: 1000, body: 'Tresc skrzynki B' }];
    await run();
    expect(store.mails.size).toBe(2);
    expect(store.mails.get('<a@x>')!.msg.body).toBe('Tresc skrzynki A');
});

test('pkt 2: UID 9 nieoddany przez FETCH, ale nadal na serwerze - kursor stoi na 8, a nastepny przebieg go zapisuje', async () => {
    gateway.folders.INBOX.messages = [8, 9, 10].map((uid) => ({ uid, messageId: `<m${uid}@x>`, hidden: uid === 9 }));
    const report = await run();
    expect(store.states.get('1|INBOX')!.lastUid).toBe(8);
    expect(report.mailboxes[0].error).toMatch(/UID 9/);
    gateway.folders.INBOX.messages[1].hidden = false;
    await run();
    expect(store.mails.has('<m9@x>')).toBe(true);
    expect(store.states.get('1|INBOX')!.lastUid).toBe(10);
});

test('pkt 2: UID nieoddany przez FETCH i potwierdzony jako usuniety nie blokuje kursora', async () => {
    gateway.folders.INBOX.messages = [{ uid: 8, messageId: '<m8@x>' }, { uid: 10, messageId: '<m10@x>' }];
    const fetchMeta = gateway.fetchMeta.bind(gateway);
    gateway.searchUidsFrom = async () => [8, 9, 10]; // 9 był na liście, zniknął przed FETCH
    gateway.fetchMeta = (uids) => fetchMeta(uids);
    await run();
    expect(store.states.get('1|INBOX')!.lastUid).toBe(10);
});

test('pkt 3: nieprawidlowa data w kopercie (tekst) - data zastepcza z serwera, bez bledu "Invalid time value", folder idzie dalej', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', date: 'nie-data' }, { uid: 2, messageId: '<b@x>' }];
    const report = await run();
    expect(report.mailboxes[0].error).toBeNull();
    expect(store.mails.get('<a@x>')!.msg.date.toISOString()).toBe('2026-01-01T10:00:00.000Z');
    expect(store.mails.size).toBe(2);
    expect(store.states.get('1|INBOX')!.lastUid).toBe(2);
});

test('pkt 3: blad zapisu pelnej wiadomosci - zapis samej koperty jako PARTIAL do ponowienia', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    const original = store.storeMessage.bind(store);
    let fails = 1;
    store.storeMessage = async (c, m, l, id) => {
        if (m.status === 'COMPLETE' && fails-- > 0) throw new Error('Data too long');
        return original(c, m, l, id);
    };
    await run();
    expect(store.mails.get('<a@x>')!.msg.status).toBe('PARTIAL');
    expect(store.states.get('1|INBOX')!.lastUid).toBe(1);
});

test('pkt 9: wszystkie odczyty i zapisy folderu ida polaczeniem blokady', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    gateway.folders.Sent.messages = [{ uid: 2, messageId: '<b@x>' }];
    const conns: unknown[] = [];
    await run(60000, { transaction: (conn, work) => { conns.push(conn); return work(conn); } });
    expect([...store.conns]).toEqual([LOCK_CONN]);
    expect(conns.every((c) => c === LOCK_CONN)).toBe(true);
});

test('pkt 10: budzet sprawdzany przed kazda wiadomoscia, takze wewnatrz partii', async () => {
    gateway.folders.INBOX.messages = Array.from({ length: 20 }, (_, i) => ({ uid: i + 1, messageId: `<m${i}@x>` }));
    let calls = 0;
    // zegar staje po kilku wywołaniach: budżet kończy się w połowie jednej partii 20 wiadomości
    const report = await run(10, { now: () => (calls++ < 8 ? 1000 : 2000) });
    expect(report.remaining).toBe(1);
    const cursor = store.states.get('1|INBOX')!.lastUid;
    expect(cursor).toBeGreaterThan(0);
    expect(cursor).toBeLessThan(20);
    expect(store.locations.length).toBe(cursor);
});

test('pkt 12: kazda ponawiana wiadomosc PARTIAL jest odnotowana (kolejka od najdawniej ponawianych)', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }, { uid: 2, messageId: '<b@x>' }];
    gateway.failBody = true;
    await run();
    await run();
    expect(store.retried).toEqual([1, 2]);
});

test('pkt 13: klucz watku przeliczany przy kazdym zapisie, nie zostaje stary (COALESCE)', async () => {
    // odpowiedź B na P trafia pierwsza (wątek = P), potem P z References do R (wątek = R), potem kopia B w Wysłanych
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<b@x>', inReplyTo: '<p@x>' }];
    await run();
    expect(store.mails.get('<b@x>')!.msg.threadKey).toBe('<p@x>');
    gateway.folders.INBOX.messages.push({ uid: 2, messageId: '<p@x>', refs: '<r@x>' });
    await run();
    gateway.folders.Sent.messages = [{ uid: 3, messageId: '<b@x>', inReplyTo: '<p@x>' }];
    const stored: string[] = [];
    const original = store.storeMessage.bind(store);
    store.storeMessage = async (c, m, l, id) => { stored.push(m.threadKey); return original(c, m, l, id); };
    await run();
    expect(stored).toEqual(['<r@x>']);
});
