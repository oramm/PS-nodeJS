jest.mock('../../../tools/ToolsDb');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: () => 'x'.repeat(48) }));

import MailSyncController, { MailSyncDeps, MailSyncStore } from '../MailSyncController';
import { MailGateway, RawMeta } from '../ImapMailboxGateway';
import { SyncedLocation, SyncedMessage, SyncMailbox } from '../MailboxMessageRepository';
import { CLEARED_ACCOUNT, decideCollision, decideStore, ExistingMail, MAX_COLLISION_DEPTH } from '../mailSyncRules';

type Row = { id: number; msg: SyncedMessage; syncStatus: 'COMPLETE' | 'PARTIAL' | null };

const LOCK_CONN = { lock: true } as any;

/**
 * Pamięciowy odpowiednik repozytorium. Decyzje zapisu (kolizja, klucz pochodny, uzupełnienie, SyncStatus) podejmują
 * te same funkcje `decideStore`, `decideCollision` i `planFill` co w repozytorium - fake tylko je wykonuje;
 * SQL (kolejka PARTIAL, przejmowanie wątków) sprawdza skrypt na MariaDB.
 */
class FakeStore implements MailSyncStore {
    mails = new Map<string, Row>();
    fetchBatches: number[][] = [];
    locations: (SyncedLocation & { mailId: number; deletedAt?: boolean })[] = [];
    states = new Map<string, { uidValidity: string; lastUid: number; error?: string | null; runs: number; success?: boolean }>();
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
    async recordRun(c: any, m: number, f: string, error: string | null, completed = false) {
        if (c) this.seen(c);
        const s = this.states.get(this.key(m, f)) ?? { uidValidity: '0', lastUid: 0, runs: 0 };
        this.states.set(this.key(m, f), { ...s, error, runs: s.runs + 1, success: s.success || (completed && !error) });
    }
    async statuses(ids: number[]) {
        return ids.map((id) => {
            const own = [...this.states].filter(([k]) => k.startsWith(`${id}|`)).map(([, s]) => s);
            // jak w SQL: sukces skrzynki tylko przy wierszach obu folderów (Odebrane i Wysłane), wszystkich z sukcesem
            const folders = [...this.states.keys()].filter((k) => k.startsWith(`${id}|`));
            const success = folders.some((k) => k.endsWith('|INBOX')) && folders.some((k) => !k.endsWith('|INBOX')) && own.every((s) => s.success);
            return { mailboxId: id, lastAttemptAt: new Date(), lastSuccessAt: success ? new Date() : null, error: own.find((s) => s.error)?.error ?? null };
        });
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
    view(r?: Row): ExistingMail | undefined {
        return r && {
            id: r.id, messageId: r.msg.messageId, contentHash: r.msg.contentHash, syncStatus: r.syncStatus,
            body: r.msg.body, subject: r.msg.subject, from: r.msg.from, date: r.msg.date,
            locations: this.locations.filter((l) => l.mailId === r.id).length, bodyEmpty: r.msg.body === '', toEmpty: r.msg.to === '',
            envelopeCleared: r.msg.account === CLEARED_ACCOUNT,
        };
    }
    async storeMessage(c: any, message: SyncedMessage, loc: SyncedLocation, collisionId: (id: string) => string) {
        this.seen(c);
        const at = this.locations.find((l) => l.mailboxId === loc.mailboxId && l.folder === loc.folder && l.uidValidity === loc.uidValidity && l.uid === loc.uid);
        let decision = decideStore(message, this.view(at && this.byId(at.mailId)), this.view(this.mails.get(message.messageId)));
        const collision = decision.action === 'collision';
        for (let depth = 0, key = message.messageId; decision.action === 'collision' && depth < MAX_COLLISION_DEPTH; depth++) {
            key = collisionId(key);
            decision = decideCollision(message, key, this.view(this.mails.get(key)));
        }
        if (decision.action === 'collision') throw new Error('Kolizja: kolejne klucze pochodne zajete');
        const current = { ...message, messageId: decision.messageId, threadKey: decision.threadKey };
        let row: Row;
        if (decision.action === 'insert') {
            row = { id: this.mails.size + 1, msg: current, syncStatus: current.status };
            this.mails.set(current.messageId, row);
        } else {
            row = this.byId(decision.id)!;
            const { fill } = decision;
            if (fill.overwrite) row.msg = { ...current, messageId: row.msg.messageId };
            row.msg = { ...row.msg, threadKey: current.threadKey, contentHash: row.msg.contentHash ?? current.contentHash, status: fill.syncStatus };
            if (fill.refillBody) row.msg = { ...row.msg, body: current.body, bodyTruncated: current.bodyTruncated };
            if (fill.refillTo) row.msg = { ...row.msg, to: current.to };
            if (fill.refillEnvelope) row.msg = { ...row.msg, account: current.account, subject: current.subject, from: current.from, date: current.date };
            row.syncStatus = fill.syncStatus;
        }
        if (!at) this.locations.push({ ...loc, mailId: row.id });
        else if (!at.recipientAddresses) at.recipientAddresses = loc.recipientAddresses;
        return { incomingMailId: row.id, messageId: current.messageId, threadKey: current.threadKey, collision };
    }
}

type Msg = {
    uid: number; messageId?: string; subject?: string; inReplyTo?: string; size?: number; body?: string; date?: unknown; hidden?: boolean; refs?: string;
    html?: string; truncated?: boolean; noStructure?: boolean; to?: string; failBody?: boolean;
    encoding?: string; charset?: string;
    /** multipart/alternative: część 1 text/plain, część 2 text/html */
    alt?: { plain: string; html: string };
    /** serwer kończy pobranie części po tylu bajtach (przerwany strumień), choć struktura podaje pełny rozmiar */
    cutAt?: number;
};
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
    fetches: { folder: string; uids: number[] }[] = [];
    async fetchMeta(uids: number[]): Promise<RawMeta[]> {
        this.fetches.push({ folder: this.current, uids });
        // `hidden`: serwer nie oddaje wiadomości w FETCH, choć UID istnieje.
        return this.msgs().filter((m) => uids.includes(m.uid) && !m.hidden).sort((a, b) => a.uid - b.uid).map((m) => ({
            uid: m.uid, size: m.size ?? 100 + m.uid, internalDate: new Date('2026-01-01T10:00:00Z'), referencesHeader: m.refs ?? null,
            envelope: { messageId: m.messageId, subject: m.subject ?? 'Temat', date: (m.date ?? new Date('2026-01-01T09:00:00Z')) as Date, from: [{ address: 'a@x.pl' }], to: [{ name: 'a@x.pl', address: m.to ?? 'p1@envi.com.pl' }], inReplyTo: m.inReplyTo },
            bodyStructure: m.noStructure
                ? undefined
                : m.alt
                  ? { type: 'multipart/alternative', childNodes: [{ type: 'text/plain', part: '1', size: Buffer.byteLength(m.alt.plain) }, { type: 'text/html', part: '2', size: Buffer.byteLength(m.alt.html) }] }
                  : {
                        type: m.html ? 'text/html' : 'text/plain', size: m.truncated ? 2 * 1024 * 1024 : Buffer.byteLength(this.text(m)), part: String(m.uid),
                        encoding: m.encoding, parameters: m.charset ? { charset: m.charset } : undefined,
                    },
        }));
    }
    text(m: Msg) { return m.html ?? m.body ?? 'treść'; }
    async downloadRaw(uid: number, part: string, maxBytes: number) {
        const m = this.msgs().find((x) => x.uid === uid)!;
        if (this.failBody || m.failBody) throw new Error('timeout');
        if (m.truncated) return Buffer.alloc(maxBytes, 0x61);
        const raw = Buffer.from(m.alt ? (part === '1' ? m.alt.plain : m.alt.html) : this.text(m));
        return m.cutAt === undefined ? raw : raw.subarray(0, m.cutAt);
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

// ---- runda 3 (uwagi Astry po odbiorze kodu, runda 2)

test('r3 pkt 1: ten sam Message-ID i ten sam tekst, ale inne adresy linkow w HTML - dwa wiersze', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', html: '<a href="https://a.example/1">Pismo</a>' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', html: '<a href="https://b.example/2">Pismo</a>' }];
    await run();
    expect(store.mails.size).toBe(2);
    expect(store.mails.get('<a@x>')!.msg.html).toContain('a.example');
    expect(store.mails.get('<a@x>')!.msg.body).toBe('Pismo'); // tekst wyszukiwarki dalej z HTML
});

test('r3 pkt 1: tresc ucieta nie ma odcisku i nigdy nie laczy sie z inna wiadomoscia', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', body: 'Ta sama tresc' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', body: 'Ta sama tresc', truncated: true }];
    await run();
    expect(store.mails.size).toBe(2);
    const derived = [...store.mails.values()].find((r) => r.msg.messageId !== '<a@x>')!;
    expect(derived.msg).toMatchObject({ contentHash: null, bodyTruncated: true, status: 'COMPLETE' });
});

test('r3 pkt 2: wiersz zostawiony przez cofniecie 006 (bez statusu, tresci i polozen) po ponownej synchronizacji ma tresc i SyncStatus', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', body: 'Tresc' }];
    await run();
    const row = store.mails.get('<a@x>')!;
    // stan po down -> up: pismo trzymało wiersz, treść i Do wyczyszczone, położenia i stan folderu usunięte
    row.msg = { ...row.msg, body: '', to: '', contentHash: null };
    row.syncStatus = null;
    store.locations = [];
    store.states.clear();
    await run();
    expect(row.syncStatus).toBe('COMPLETE');
    expect(row.msg).toMatchObject({ body: 'Tresc', status: 'COMPLETE' });
    expect(row.msg.to).not.toBe('');
    // utrata położeń po ponownym up (np. zmiana UIDVALIDITY): wiersz zostaje chroniony (SyncStatus IS NOT NULL)
    store.locations = [];
    expect(row.syncStatus).not.toBeNull();
});

test('r3 pkt 3: adresaci zapisywani przy kopii (polozeniu), nie przy wiadomosci', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', to: 'p1@envi.com.pl' }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', to: 'klient@gmina.pl' }];
    await run();
    expect(store.mails.size).toBe(1);
    expect(store.locations.map((l) => [l.folder, l.recipientAddresses])).toEqual([['INBOX', 'p1@envi.com.pl'], ['Sent', 'klient@gmina.pl']]);
});

test('r3 pkt 4: trwaly brak UID 9 - folder niedokonczony, dalsze UID zapisane, kursor przed brakiem, bez ponownego pobierania', async () => {
    gateway.folders.INBOX.messages = Array.from({ length: 30 }, (_, i) => ({ uid: i + 1, messageId: `<m${i + 1}@x>`, hidden: i + 1 === 9 }));
    const first = await run();
    expect(first).toMatchObject({ remaining: 1, held: 1 });
    expect(first.mailboxes[0].error).toMatch(/UID 9/);
    expect(first.mailboxes[0].lastSuccessAt).toBeNull();
    expect(store.states.get('1|INBOX')!.lastUid).toBe(8);
    expect(store.mails.size).toBe(29); // 1-8 i 10-30
    gateway.fetches = [];
    const second = await run();
    expect(second).toMatchObject({ remaining: 1, held: 1 });
    expect(gateway.fetches.filter((f) => f.folder === 'INBOX').map((f) => f.uids)).toEqual([[9]]); // tylko brakujący
    expect(store.states.get('1|INBOX')!.lastUid).toBe(8);
    gateway.folders.INBOX.messages[8].hidden = false;
    const third = await run();
    expect(third).toMatchObject({ remaining: 0, held: 0 });
    expect(store.states.get('1|INBOX')!.lastUid).toBe(30);
    expect(third.mailboxes[0].lastSuccessAt).not.toBeNull();
});

test('r3 pkt 7: wiadomosc bez struktury (bodyStructure) to sama koperta PARTIAL do ponowienia, nie pusta tresc COMPLETE', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', noStructure: true }];
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'PARTIAL', contentHash: null });
    gateway.folders.INBOX.messages[0].noStructure = false;
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'COMPLETE', body: 'treść' });
});

test('r3 pkt 8: 25 wiadomosci i czas na 20 - FETCH 21-25 nie startuje, nastepny folder nie jest otwierany', async () => {
    gateway.folders.INBOX.messages = Array.from({ length: 25 }, (_, i) => ({ uid: i + 1, messageId: `<m${i + 1}@x>` }));
    gateway.folders.Sent.messages = [{ uid: 1, messageId: '<s@x>' }];
    const original = store.storeMessage.bind(store);
    store.storeMessage = async (c, m, l, id) => { clock += 100; return original(c, m, l, id); };
    const report = await run(1950); // termin 2950: po 20. wiadomości zegar = 3000
    expect(gateway.fetches.map((f) => f.uids.length)).toEqual([20]);
    expect(gateway.opened.map((o) => o.path)).toEqual(['INBOX']);
    expect(store.states.get('1|INBOX')!.lastUid).toBe(20);
    expect(report.remaining).toBe(1);
    expect(report.mailboxes[0].lastSuccessAt).toBeNull();
});

test('r3 pkt 6: ponowny zapis wiersza kolizyjnego zachowuje klucz pochodny i watek, pierwszy wiersz nietkniety', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', body: 'A' }, { uid: 2, messageId: '<a@x>', body: 'B', failBody: true }];
    await run();
    const derived = () => [...store.mails.values()].find((r) => r.msg.messageId !== '<a@x>')!;
    expect(derived().msg).toMatchObject({ status: 'PARTIAL' });
    const key = derived().msg.messageId;
    expect(derived().msg.threadKey).toBe(key);
    gateway.folders.INBOX.messages[1].failBody = false;
    await run(); // ponowienie PARTIAL po położeniu
    expect(store.mails.size).toBe(2);
    expect(derived().msg).toMatchObject({ messageId: key, threadKey: key, status: 'COMPLETE', body: 'B' });
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ body: 'A', threadKey: '<a@x>' });
});

// ---- runda 4 (uwagi Astry po odbiorze rundy 3)

test('r4 blad 1: pusta czesc text/plain i rozny HTML przy tym samym Message-ID - dwa wiersze', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', alt: { plain: '', html: '<a href="https://a.example/1">Pismo</a>' } }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', alt: { plain: '', html: '<a href="https://b.example/2">Pismo</a>' } }];
    await run();
    expect(store.mails.size).toBe(2);
    expect(store.mails.get('<a@x>')!.msg.html).toContain('a.example');
});

test('r4 blad 1: ta sama tresc w obu czesciach - jeden wiersz (kopia w Odebranych i Wyslanych)', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', alt: { plain: 'Pismo', html: '<p>Pismo</p>' } }];
    gateway.folders.Sent.messages = [{ uid: 5, messageId: '<a@x>', alt: { plain: 'Pismo', html: '<p>Pismo</p>' } }];
    await run();
    expect([store.mails.size, store.locations.length]).toEqual([1, 2]);
    expect(store.mails.get('<a@x>')!.msg.body).toBe('Pismo');
});

function addAgentMail(body: string) {
    store.mails.set('<a@x>', { id: 1, syncStatus: null, msg: { messageId: '<a@x>', account: 'envi', subject: 'S', from: 'a', to: 'b', cc: '', date: new Date(), inReplyTo: null, referencesHeader: null, threadKey: '<a@x>', body, html: null, size: null, attachments: null, contentHash: null, cleanDecode: false, bodyTruncated: false, status: 'COMPLETE' } });
}

test('r4 blad 1: wiadomosc niepelna nie laczy sie z dawna koperta skilla bez polozen', async () => {
    addAgentMail('Tresc skilla');
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', failBody: true }];
    await run();
    expect(store.mails.size).toBe(2);
    expect(store.locations.filter((l) => l.mailId === 1)).toEqual([]); // koperta skilla nie dostała położenia
    expect(store.mails.get('<a@x>')!.msg.body).toBe('Tresc skilla');
});

test('r4 P2 4.1: ponowienie PARTIAL, ktorego serwer nie oddal, nie daje sukcesu', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', failBody: true }];
    await run();
    expect(store.mails.get('<a@x>')!.msg.status).toBe('PARTIAL');
    gateway.folders.INBOX.messages[0].hidden = true; // FETCH przy ponowieniu nic nie zwraca, UID dalej istnieje
    const runs: Array<[string, string | null, boolean | undefined]> = [];
    const record = store.recordRun.bind(store);
    store.recordRun = async (c, m, f, e, completed) => { runs.push([f, e, completed]); return record(c, m, f, e, completed); };
    const report = await run();
    expect(store.retried).toEqual([1]);
    expect(report).toMatchObject({ held: 1, remaining: 1 });
    const inbox = runs.find(([f]) => f === 'INBOX')!;
    expect(inbox[1]).toMatch(/UID 1/); // brak zapisany jako błąd przebiegu
    expect(inbox[2]).toBe(false); // ten przebieg nie zapisuje sukcesu
});

test('r4 P2 4.2: sukces skrzynki dopiero, gdy oba foldery maja zakonczony przebieg', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>' }];
    // INBOX kończy się sukcesem, a czas wyczerpuje się przed Wysłanymi
    const record = store.recordRun.bind(store);
    store.recordRun = async (c, m, f, e, completed) => { await record(c, m, f, e, completed); if (f === 'INBOX') clock += 100000; };
    const first = await run(50000);
    expect(store.states.get('1|INBOX')!.success).toBe(true);
    expect(store.states.has('1|Sent')).toBe(false);
    expect(first.mailboxes[0].lastSuccessAt).toBeNull();
});

test('r4 P2 4.2: zapytanie stanu - sukces tylko przy wierszach Odebranych i Wyslanych, proba = najnowsza', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ToolsDb = require('../../../tools/ToolsDb').default;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const MailboxMessageRepository = require('../MailboxMessageRepository').default;
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockReset().mockResolvedValue([]);
    await new MailboxMessageRepository().statuses([1]);
    const sql = (ToolsDb.getQueryCallbackAsync as jest.Mock).mock.calls[0][0] as string;
    expect(sql).toMatch(/MAX\(LastAttemptAt\) AS LastAttemptAt/);
    expect(sql).toMatch(/IF\(SUM\(LastSuccessAt IS NULL\) > 0 OR SUM\(Folder = 'INBOX'\) = 0 OR SUM\(Folder <> 'INBOX'\) = 0, NULL, MIN\(LastSuccessAt\)\)/);
});

test('r4 proba na kopii: wiersz kolizyjny z pismem po cofnieciu i ponownym 006 nie zatrzymuje folderu - kolejny klucz pochodny', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', body: 'A' }, { uid: 2, messageId: '<a@x>', body: 'B' }];
    await run();
    const derived = [...store.mails.values()].find((r) => r.msg.messageId !== '<a@x>')!;
    // stan po down -> up: wiersz pochodny zostaje (pismo), bez treści, odcisku, statusu i położeń; stan folderów usunięty
    derived.msg = { ...derived.msg, body: '', to: '', contentHash: null };
    derived.syncStatus = null;
    store.locations = [];
    store.states.clear();
    const report = await run();
    expect(report.mailboxes[0].error).toBeNull();
    expect(store.states.get('1|INBOX')!.lastUid).toBe(2);
    expect(store.mails.size).toBe(3); // trzeci wiersz pod kolejnym kluczem pochodnym, bez łączenia z wierszem bez odcisku
    expect(derived.msg).toMatchObject({ body: '', contentHash: null });
    expect(store.locations.some((l) => l.mailId === derived.id)).toBe(false);
});

// ---- runda 5

test('r5 B1: przerwany strumien (65 536 z 70 000 B) - sama koperta PARTIAL bez odcisku, nie laczy sie z dawna koperta', async () => {
    addAgentMail('');
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', html: 'x'.repeat(70000), cutAt: 65536 }];
    await run();
    const derived = [...store.mails.values()].find((r) => r.id !== 1)!;
    expect(derived.msg).toMatchObject({ status: 'PARTIAL', contentHash: null, body: '' });
    expect(store.locations.filter((l) => l.mailId === 1)).toEqual([]);
    gateway.folders.INBOX.messages[0].cutAt = undefined; // pełne pobranie przy ponowieniu
    await run();
    expect(derived.msg).toMatchObject({ status: 'COMPLETE' });
    expect(derived.msg.contentHash).not.toBeNull();
});

test('po cofnięciu 006 brak treści i koperty nie wystarcza do przejęcia wiersza z pismem', async () => {
    store.mails.set('<a@x>', { id: 1, syncStatus: null, msg: { messageId: '<a@x>', account: CLEARED_ACCOUNT, subject: '', from: '', to: '', cc: '', date: new Date(0), inReplyTo: null, referencesHeader: null, threadKey: '<a@x>', body: '', html: null, size: null, attachments: null, contentHash: null, cleanDecode: false, bodyTruncated: false, status: 'COMPLETE' } });
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', body: 'treść' }];
    await run();
    expect(store.byId(1)!.msg).toMatchObject({ account: CLEARED_ACCOUNT, body: '' });
    expect(store.byId(2)!.msg).toMatchObject({ account: 'p1', body: 'treść' });
    expect(store.locations.map(l => l.mailId)).toEqual([2]);
});

// ---- runda 6

test.each(['IBM852', 'cp852'])('r6 P1: %s quoted-printable - sąd i sód przy tych samych nagłówkach mają różne odciski i wiersze', async (charset) => {
    const meta = { messageId: '<a@x>', size: 800, charset, encoding: 'quoted-printable' };
    gateway.folders.INBOX.messages = [{ ...meta, uid: 1, body: 's=A5d' }, { ...meta, uid: 2, body: 's=A2d' }];
    await run();
    const messages = [...store.mails.values()].map((row) => row.msg);
    expect(messages.map((m) => m.body)).toEqual(['sąd', 'sód']);
    expect(store.locations[0].mailId).not.toBe(store.locations[1].mailId);
    expect(messages.map((m) => m.contentHash)).toEqual([expect.any(String), expect.any(String)]);
    expect(messages[0].contentHash).not.toBe(messages[1].contentHash);
});

test.each([
    ['windows1250', '=A3=F3d=9F'],
    ['windows-1250', '=A3=F3d=9F'],
    ['iso-8859-2', '=A3=F3d=BC'],
    ['utf-8', '=C5=81=C3=B3d=C5=BA'],
])('r6 P1: %s - Łódź wyświetla się poprawnie, z kopią w UTF-8 łączą się tylko zgodne bajty i charset', async (charset, body) => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset, encoding: 'quoted-printable', body }];
    gateway.folders.Sent.messages = [{ uid: 2, messageId: '<a@x>', charset: 'utf-8', body: 'Łódź' }];
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'COMPLETE', body: 'Łódź', contentHash: expect.any(String) });
    expect(store.locations.map((l) => l.mailId)).toEqual(charset === 'utf-8' ? [1, 1] : [1, 2]);
});

test('r6 P1: znak U+FFFD zapisany w poprawnym UTF-8 nie oznacza błędu dekodowania', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset: 'utf-8', encoding: 'quoted-printable', body: 's=EF=BF=BDd' }];
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'COMPLETE', body: 's\uFFFDd', contentHash: expect.any(String) });
});

test.each([
    ['x-unknown', 'ASCII', 'ASCII'],
    ['x-unknown', 's=A5d', 's\u00a5d'],
    ['utf-8', 's=A5d', 's\uFFFDd'],
    ['windows-1250', 's=81d', 's\uFFFDd'],
])('r6 P1: nieznany zestaw lub błędne bajty (%s, %s) - pełne kopie mają odcisk', async (charset, body, text) => {
    const message = { messageId: '<a@x>', charset, encoding: 'quoted-printable', body };
    gateway.folders.INBOX.messages = [{ ...message, uid: 1 }, { ...message, uid: 2 }];
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'COMPLETE', body: text, contentHash: expect.any(String) });
    expect(store.locations.map((l) => l.mailId)).toEqual([1, 1]);
});

// ---- runda 7

test.each(['UTF-16LE', 'UTF-16BE'])('r7 P1: %s - dodatkowy bajt niepełnego znaku zmienia odcisk i rozdziela wiadomości', async (charset) => {
    const meta = { messageId: '<a@x>', size: 800, charset, encoding: 'base64' };
    gateway.folders.INBOX.messages = [{ ...meta, uid: 1, body: 'QQA=' }];
    gateway.folders.Sent.messages = [{ ...meta, uid: 2, body: 'QQBC' }];
    const save = jest.spyOn(store, 'storeMessage');
    await run();
    const messages = save.mock.calls.map(([, message]) => message);
    expect(messages.map((m) => m.contentHash)).toEqual([expect.any(String), expect.any(String)]);
    expect(messages[0].contentHash).not.toBe(messages[1].contentHash);
    expect(store.locations[0].mailId).not.toBe(store.locations[1].mailId);
});

test.each(['Q!QA=', 'QQ=A', 'QQA===', 'QQA_', 'QQA-', 'QQBCA', 'QR=='])('r7 P1: nieprawidłowy base64 %s daje PARTIAL bez odcisku', async (body) => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', encoding: 'base64', body }];
    await run();
    expect(store.mails.get('<a@x>')!.msg).toMatchObject({ status: 'PARTIAL', contentHash: null });
});

test('r7 P1: kopie w INBOX i Sent mają ten sam odcisk mimo różnych transferów i zapisu charset', async () => {
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset: ' UTF-8 ', encoding: 'base64', body: 'Q Q\r\n=\t=' }];
    gateway.folders.Sent.messages = [{ uid: 2, messageId: '<a@x>', charset: 'utf-8', encoding: '7bit', body: 'A' }];
    const save = jest.spyOn(store, 'storeMessage');
    await run();
    const hashes = save.mock.calls.map(([, message]) => message.contentHash);
    expect(hashes).toEqual([expect.any(String), hashes[0]]);
    expect(store.locations.map((l) => l.mailId)).toEqual([1, 1]);
});

// ---- runda 8

test.each([
    ['x-unknown', 'BETA'],
    ['utf-8', 'BETA=FF'],
    ['utf-16le', 'B=00E=00T=00A=00X'],
    ['utf-16be', '=00B=00E=00T=00A=00'],
    ['utf-16le', 'B=00E=00T=00A=00=00=D8'],
    ['windows-1250', 'BETA=98'],
])('r8: błąd dekodowania (%s, %s) zostawia ALFA agenta bez odcisku i położenia', async (charset, body) => {
    addAgentMail('ALFA');
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset, encoding: 'quoted-printable', body }];
    await run();
    expect(store.locations.map((l) => l.mailId)).toEqual([2]);
    expect(store.byId(1)).toMatchObject({ syncStatus: null, msg: { body: 'ALFA', contentHash: null } });
    expect(store.byId(2)!.msg).toMatchObject({ body: expect.stringMatching(/^BETA/), status: 'COMPLETE', contentHash: expect.any(String) });
});

test.each([
    ['utf-8', 'ALFA'],
    ['utf-8', '=EF=BB=BFALFA=EF=BF=BD', 'ALFA\uFFFD'],
    ['utf-16', '=FE=FF=00A=00L=00F=00A'],
])('r8: poprawne dekodowanie (%s, %s) i zgodna treść pozwalają przejąć wiersz agenta', async (charset, body, original = 'ALFA') => {
    addAgentMail(original);
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset, encoding: 'quoted-printable', body }];
    await run();
    expect(store.mails.size).toBe(1);
    expect(store.locations.map((l) => l.mailId)).toEqual([1]);
    expect(store.byId(1)).toMatchObject({ syncStatus: 'COMPLETE', msg: { body: original, contentHash: expect.any(String) } });
});

test('poprawne UTF-8 i wspólny Message-ID: BETA nie przejmuje wiersza ALFA', async () => {
    addAgentMail('ALFA');
    gateway.folders.INBOX.messages = [{ uid: 1, messageId: '<a@x>', charset: 'utf-8', body: 'BETA' }];
    await run();
    expect(store.byId(1)).toMatchObject({ syncStatus: null, msg: { body: 'ALFA', contentHash: null } });
    expect(store.byId(2)!.msg).toMatchObject({ body: 'BETA', cleanDecode: true, contentHash: expect.any(String) });
    expect(store.locations.map(l => l.mailId)).toEqual([2]);
});

test.each(['before','after','partial'])('własna kopia i synchronizacja %s: jeden wiersz z odciskiem i dwa położenia',async order => {
    const messageId = '<ps-test@envi.com.pl>';
    const msg = {uid:1,messageId,body:'Treść'};
    gateway.folders.Sent.messages = [{...msg,failBody:order==='partial'}];
    if (order !== 'before') await run();
    gateway.folders.Sent.messages = [msg];
    await gateway.openReadOnly('Sent');
    const confirm = jest.fn();
    await new MailSyncController(deps()).recordOwnSentCopy({
        gateway,mailbox:store.boxes[0],folder:'Sent',uidValidity:'20',direction:'OUT',conn:LOCK_CONN,
    },1,messageId,confirm);
    expect(confirm).toHaveBeenCalledWith(LOCK_CONN,1);
    expect(store.mails.get(messageId)?.msg.contentHash).toBeTruthy();
    expect(store.mails.get(messageId)?.syncStatus).toBe('COMPLETE');
    store.boxes = [{...store.boxes[0],id:2}];
    gateway.folders.Sent.messages=[];
    gateway.folders.INBOX.messages=[{...msg,uid:2}];
    await run();
    expect([store.mails.size,store.locations.length]).toEqual([1,2]);
});
