import mysql from 'mysql2/promise';
import { connectMailbox, MailGateway, MailGatewayFactory, RawMeta } from './ImapMailboxGateway';
import MailboxMessageRepository, { lockName, MailboxStatus, SyncedMessage, SyncMailbox } from './MailboxMessageRepository';
import {
    attachmentsFromBodyStructure,
    attachmentsJson,
    clip,
    collisionMessageId,
    computeThreadKey,
    contentHash,
    envelopeAddresses,
    formatAddresses,
    htmlToSearchText,
    normalizeMessageId,
    parseReferences,
    syntheticMessageId,
} from './mailHeaders';
import { safeCursor, validDate } from './mailSyncRules';

const BATCH = 20;
const PARTIAL_RETRY = 20;
const MAX_PART_BYTES = 1024 * 1024;
const INBOX = 'INBOX';
/** Data zastępcza, gdy ani koperta, ani serwer nie podają prawidłowej daty: stała, więc klucz syntetyczny się nie zmienia. */
const NO_DATE = new Date(0);

export type MailSyncStore = Pick<
    MailboxMessageRepository,
    | 'syncableMailboxes'
    | 'tryLock'
    | 'getState'
    | 'resetFolder'
    | 'advanceCursor'
    | 'recordRun'
    | 'statuses'
    | 'partialUids'
    | 'markRetried'
    | 'liveUids'
    | 'markDeleted'
    | 'parentThreadKey'
    | 'adoptChildren'
    | 'storeMessage'
>;

export type MailSyncDeps = {
    store: MailSyncStore;
    connect: MailGatewayFactory;
    /** Transakcja na podanym połączeniu (połączenie blokady folderu). */
    transaction: <T>(conn: mysql.PoolConnection, work: (conn: mysql.PoolConnection) => Promise<T>) => Promise<T>;
    now: () => number;
};

export type MailSyncMailboxReport = { id: number; address: string; lastRunAt: Date | null; error: string | null; busy: boolean };
export type MailSyncReport = { mailboxes: MailSyncMailboxReport[]; remaining: number };

type FolderOutcome = { done: boolean; busy: boolean };
type FolderContext = { gateway: MailGateway; mailbox: SyncMailbox; folder: string; direction: 'IN' | 'OUT'; uidValidity: string; conn: mysql.PoolConnection };

async function onConnection<T>(conn: mysql.PoolConnection, work: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
    await conn.beginTransaction();
    try {
        const result = await work(conn);
        await conn.commit();
        return result;
    } catch (error) {
        await conn.rollback().catch(() => undefined);
        throw error;
    }
}

const defaultDeps = (): MailSyncDeps => ({
    store: new MailboxMessageRepository(),
    connect: connectMailbox,
    transaction: onConnection,
    now: Date.now,
});

/** Komunikat bez haseł: błędy imapflow nie niosą hasła, a treść odpowiedzi serwera przycinamy. */
function describeError(error: unknown): string {
    const e = error as any;
    if (e?.authenticationFailed) return 'Logowanie do skrzynki odrzucone (sprawdź hasło skrzynki w PS).';
    return clip(e instanceof Error ? e.message : 'Nie udało się połączyć z serwerem poczty.', 400);
}

/**
 * Synchronizacja poczty projektów: kopiuje do PS koperty i treść wiadomości z INBOX i folderu Sent
 * skrzynek zarządzanych przez PS. IMAP wyłącznie do odczytu (patrz ImapMailboxGateway). Jeden przebieg
 * na (skrzynka, folder) naraz - blokada nazwana w MariaDB, także między dynami; wszystkie zapisy folderu
 * idą połączeniem tej blokady (jedno połączenie z puli na przebieg, a jego utrata przerywa zapisy).
 */
export default class MailSyncController {
    constructor(private readonly deps: MailSyncDeps = defaultDeps()) {}

    private static instance?: MailSyncController;
    private static get shared() {
        return (this.instance ??= new MailSyncController());
    }

    /** `mailboxIds` brak = wszystkie skrzynki do synchronizacji. */
    static run(options: { mailboxIds?: number[]; budgetMs: number }): Promise<MailSyncReport> {
        return this.shared.run(options);
    }

    async run({ mailboxIds, budgetMs }: { mailboxIds?: number[]; budgetMs: number }): Promise<MailSyncReport> {
        const deadline = this.deps.now() + budgetMs;
        const mailboxes = await this.deps.store.syncableMailboxes(mailboxIds);
        const busy = new Set<number>();
        let remaining = 0;
        for (const mailbox of mailboxes) {
            if (this.deps.now() >= deadline) {
                remaining++;
                continue;
            }
            const outcome = await this.syncMailbox(mailbox, deadline);
            if (outcome.busy) busy.add(mailbox.id);
            if (!outcome.done) remaining++;
        }
        const statuses = new Map<number, MailboxStatus>((await this.deps.store.statuses(mailboxes.map((m) => m.id))).map((s) => [s.mailboxId, s]));
        return {
            mailboxes: mailboxes.map((m) => ({
                id: m.id,
                address: m.address,
                lastRunAt: statuses.get(m.id)?.lastRunAt ?? null,
                error: statuses.get(m.id)?.error ?? null,
                busy: busy.has(m.id),
            })),
            remaining,
        };
    }

    private async syncMailbox(mailbox: SyncMailbox, deadline: number): Promise<FolderOutcome> {
        let gateway: MailGateway;
        try {
            gateway = await this.deps.connect(mailbox);
        } catch (error) {
            const message = describeError(error);
            console.error(`[MAILSYNC] ${mailbox.code}: logowanie nieudane: ${message}`);
            await this.deps.store.recordRun(undefined, mailbox.id, INBOX, message);
            return { done: true, busy: false };
        }
        let done = true;
        let busy = false;
        try {
            const sent = await gateway.sentFolderPath().catch(() => 'Sent');
            for (const [folder, direction] of [[INBOX, 'IN'], [sent, 'OUT']] as const) {
                const outcome = await this.syncFolder(gateway, mailbox, folder, direction, deadline);
                done &&= outcome.done;
                busy ||= outcome.busy;
            }
        } finally {
            await gateway.logout();
        }
        return { done, busy };
    }

    private async syncFolder(gateway: MailGateway, mailbox: SyncMailbox, folder: string, direction: 'IN' | 'OUT', deadline: number): Promise<FolderOutcome> {
        const { store } = this.deps;
        const lock = await store.tryLock(lockName(mailbox.id, folder));
        if (!lock) return { done: false, busy: true };
        const conn = lock.conn;
        try {
            const opened = await gateway.openReadOnly(folder);
            let state = await store.getState(conn, mailbox.id, folder);
            if (!state || state.uidValidity !== opened.uidValidity) {
                await this.deps.transaction(conn, (c) => store.resetFolder(c, mailbox.id, folder, opened.uidValidity));
                state = { uidValidity: opened.uidValidity, lastUid: 0 };
            }
            const ctx: FolderContext = { gateway, mailbox, folder, direction, uidValidity: opened.uidValidity, conn };

            for (const uid of await store.partialUids(conn, mailbox.id, folder, opened.uidValidity, PARTIAL_RETRY)) {
                if (this.deps.now() >= deadline) return this.stopOnBudget(conn, mailbox, folder);
                await store.markRetried(conn, mailbox.id, folder, opened.uidValidity, uid);
                await this.processUids(ctx, [uid], false, deadline);
            }

            // Wykrywanie usuniętych liczy się tylko z listy UID pobranej w tym samym przebiegu, pod blokadą.
            const uids = (await gateway.searchUidsFrom(state.lastUid + 1)).filter((uid) => uid > state!.lastUid);
            let cursor = state.lastUid;
            let held: string | null = null;
            for (let i = 0; i < uids.length; i += BATCH) {
                const result = await this.processUids(ctx, uids.slice(i, i + BATCH), true, deadline, cursor);
                cursor = result.cursor;
                if (result.held) {
                    held = result.held;
                    break; // kursor stoi przed nierozliczonym UID - dalsze partie i tak nie przesuną go dalej
                }
                if (result.outOfTime) return this.stopOnBudget(conn, mailbox, folder);
            }

            const present = new Set(await gateway.searchAllUids());
            const gone = (await store.liveUids(conn, mailbox.id, folder, opened.uidValidity)).filter((uid) => !present.has(uid));
            if (gone.length) await store.markDeleted(conn, mailbox.id, folder, opened.uidValidity, gone);
            await store.recordRun(conn, mailbox.id, folder, held);
            return { done: true, busy: false };
        } catch (error) {
            const message = describeError(error);
            console.error(`[MAILSYNC] ${mailbox.code}/${folder}: ${message}`);
            await store.recordRun(conn, mailbox.id, folder, message).catch(() => undefined);
            return { done: true, busy: false };
        } finally {
            await lock.release().catch(() => undefined);
        }
    }

    /** Budżet wyczerpany: kursor jest zapisany, następny przebieg dokończy; LastRunAt przesuwa skrzynkę w kolejce. */
    private async stopOnBudget(conn: mysql.PoolConnection, mailbox: SyncMailbox, folder: string): Promise<FolderOutcome> {
        await this.deps.store.recordRun(conn, mailbox.id, folder, null);
        return { done: false, busy: false };
    }

    /**
     * Zapisuje partię i przesuwa kursor tylko do najwyższego UID, przed którym wszystko jest zapisane albo
     * potwierdzone jako usunięte. UID, którego FETCH nie zwrócił, jest sprawdzany ponownym UID SEARCH pod tą
     * samą blokadą: nadal istnieje -> kursor zostaje przed nim (`held`), wiadomość wróci w następnym przebiegu.
     * Budżet czasu sprawdzany przed każdą wiadomością.
     */
    private async processUids(ctx: FolderContext, uids: number[], advance: boolean, deadline: number, cursor = 0) {
        const metas = await ctx.gateway.fetchMeta(uids);
        const settled = new Set<number>();
        let outOfTime = false;
        for (const meta of metas) {
            if (this.deps.now() >= deadline) {
                outOfTime = true;
                break;
            }
            await this.storeOne(ctx, meta);
            settled.add(meta.uid);
        }
        let held: string | null = null;
        if (!outOfTime) {
            const missing = uids.filter((uid) => !metas.some((m) => m.uid === uid));
            const stillThere = new Set(await ctx.gateway.searchExisting(missing));
            for (const uid of missing) if (!stillThere.has(uid)) settled.add(uid);
            if (stillThere.size) {
                held = `Serwer nie oddał wiadomości UID ${[...stillThere].join(', ')}; ponowienie w następnym przebiegu.`;
                console.error(`[MAILSYNC] ${ctx.mailbox.code}/${ctx.folder}: ${held}`);
            }
        }
        const next = safeCursor(uids, settled, cursor);
        if (advance && next > cursor) await this.deps.store.advanceCursor(ctx.conn, ctx.mailbox.id, ctx.folder, ctx.uidValidity, next);
        return { cursor: next, held, outOfTime };
    }

    /**
     * Jedna wiadomość, zabezpieczona w całości: błąd pobrania lub odczytu koperty daje zapis samej koperty
     * jako PARTIAL (do ponowienia), a nie przerwanie folderu. Dopiero gdy nie da się zapisać nawet koperty,
     * błąd zatrzymuje folder i kursor zostaje przed tą wiadomością.
     */
    private async storeOne(ctx: FolderContext, meta: RawMeta): Promise<void> {
        let message: SyncedMessage;
        try {
            message = await this.readMessage(ctx, meta);
        } catch (error) {
            console.error(`[MAILSYNC] ${ctx.mailbox.code}/${ctx.folder} UID ${meta.uid}: koperta nieczytelna: ${describeError(error)}`);
            message = this.envelopeOnly(ctx, meta);
        }
        try {
            await this.save(ctx, meta, message);
        } catch (error) {
            if (message.status === 'PARTIAL') throw error;
            console.error(`[MAILSYNC] ${ctx.mailbox.code}/${ctx.folder} UID ${meta.uid}: zapis nieudany, zapisuję samą kopertę: ${describeError(error)}`);
            await this.save(ctx, meta, this.envelopeOnly(ctx, meta));
        }
    }

    private async save(ctx: FolderContext, meta: RawMeta, message: SyncedMessage): Promise<void> {
        const { store } = this.deps;
        const location = { mailboxId: ctx.mailbox.id, folder: ctx.folder, direction: ctx.direction, uidValidity: ctx.uidValidity, uid: meta.uid, internalDate: validDate(meta.internalDate) };
        const collisionId = (id: string) => {
            console.error(`[MAILSYNC] Kolizja Message-ID ${id}: ta sama wartość u różnych wiadomości, zapis pod kluczem pochodnym.`);
            return collisionMessageId(id, ctx.mailbox.id, ctx.uidValidity, meta.uid);
        };
        for (let attempt = 1; ; attempt++) {
            try {
                await this.deps.transaction(ctx.conn, async (conn) => {
                    // Wątek liczony przy każdym zapisie: rodzic (In-Reply-To, potem References od początku) mógł przyjść później.
                    const references = message.referencesHeader ? message.referencesHeader.split(' ') : [];
                    const parent = await store.parentThreadKey(conn, [message.inReplyTo, ...references].filter((id): id is string => !!id && id !== message.messageId));
                    const threadKey = clip(computeThreadKey({ messageId: message.messageId, inReplyTo: message.inReplyTo, references, parentThreadKey: parent }), 255);
                    const stored = await store.storeMessage(conn, { ...message, threadKey }, location, collisionId);
                    await store.adoptChildren(conn, stored.messageId, stored.threadKey);
                });
                return;
            } catch (error: any) {
                // Ten sam mail zapisywany równolegle z innej skrzynki: ponowienie trafi już w istniejący wiersz.
                if (attempt < 3 && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK'].includes(error?.code)) continue;
                throw error;
            }
        }
    }

    /** Koperta i treść z IMAP; pobieranie przed transakcją SQL, więc transakcja nie czeka na sieć. */
    private async readMessage(ctx: FolderContext, meta: RawMeta): Promise<SyncedMessage> {
        const message = this.envelopeOnly(ctx, meta);
        const summary = attachmentsFromBodyStructure(meta.bodyStructure as any);
        let body = '';
        let html: string | null = null;
        let truncated = false;
        try {
            if (summary.textPart) {
                const got = await ctx.gateway.downloadText(meta.uid, summary.textPart.part, MAX_PART_BYTES);
                body = got.text;
                truncated ||= got.truncated;
            }
            if (summary.htmlPart) {
                const got = await ctx.gateway.downloadText(meta.uid, summary.htmlPart.part, MAX_PART_BYTES);
                html = got.text;
                truncated ||= got.truncated;
                if (!body) body = htmlToSearchText(html);
            }
        } catch (error) {
            // Nic nie ginie po cichu: sama koperta z oznaczeniem PARTIAL, treść wróci przy następnym przebiegu.
            console.error(`[MAILSYNC] ${ctx.mailbox.code}/${ctx.folder} UID ${meta.uid}: treść niepobrana: ${describeError(error)}`);
            return { ...message, attachments: attachmentsJson(summary.attachments) };
        }
        const hash = contentHash({
            messageId: message.messageId,
            from: message.from,
            date: message.date,
            subject: message.subject,
            text: body || html || '',
            attachments: summary.attachments,
        });
        return { ...message, body, html, bodyTruncated: truncated, attachments: attachmentsJson(summary.attachments), contentHash: hash, status: 'COMPLETE' };
    }

    /** Sama koperta (PARTIAL): z pól, które nie wymagają pobrania treści; każda zła wartość ma zastępczą. */
    private envelopeOnly(ctx: FolderContext, meta: RawMeta): SyncedMessage {
        const envelope = meta.envelope ?? ({} as NonNullable<RawMeta['envelope']>);
        const text = (v: unknown) => (typeof v === 'string' ? v : '');
        const list = (v: unknown) => (Array.isArray(v) ? v : []);
        const from = formatAddresses(list(envelope.from));
        const subject = text(envelope.subject);
        const date = validDate(envelope.date, meta.internalDate) ?? NO_DATE;
        const messageId =
            normalizeMessageId(envelope.messageId) ??
            syntheticMessageId({ date, from, subject, size: meta.size, mailboxId: ctx.mailbox.id, folder: ctx.folder, uidValidity: ctx.uidValidity, uid: meta.uid });
        const inReplyTo = normalizeMessageId(envelope.inReplyTo);
        const references = parseReferences(meta.referencesHeader);
        return {
            messageId,
            account: ctx.mailbox.code,
            subject: clip(subject, 500),
            from: clip(from, 255),
            to: clip(formatAddresses(list(envelope.to)), 1000),
            cc: clip(formatAddresses(list(envelope.cc)), 1000),
            recipientAddresses: envelopeAddresses(list(envelope.to), list(envelope.cc)).join(' '),
            date,
            inReplyTo: inReplyTo ? clip(inReplyTo, 255) : null,
            referencesHeader: references.length ? clip(references.join(' '), 60000) : null,
            threadKey: clip(computeThreadKey({ messageId, inReplyTo, references }), 255),
            body: '',
            html: null,
            size: meta.size,
            attachments: null,
            contentHash: null,
            bodyTruncated: false,
            status: 'PARTIAL',
        };
    }
}
