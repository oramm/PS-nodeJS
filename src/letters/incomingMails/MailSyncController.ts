import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { connectMailbox, MailGateway, MailGatewayFactory, RawMeta } from './ImapMailboxGateway';
import MailboxMessageRepository, { lockName, MailboxStatus, SyncedMessage, SyncMailbox } from './MailboxMessageRepository';
import {
    attachmentsFromBodyStructure,
    attachmentsJson,
    clip,
    collisionMessageId,
    computeThreadKey,
    contentHash,
    formatAddresses,
    htmlToSearchText,
    normalizeMessageId,
    parseReferences,
    syntheticMessageId,
} from './mailHeaders';

const BATCH = 20;
const PARTIAL_RETRY = 20;
const MAX_PART_BYTES = 1024 * 1024;
const INBOX = 'INBOX';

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
    | 'liveUids'
    | 'markDeleted'
    | 'parentThreadKey'
    | 'adoptChildren'
    | 'storeMessage'
>;

export type MailSyncDeps = {
    store: MailSyncStore;
    connect: MailGatewayFactory;
    transaction: <T>(work: (conn: mysql.PoolConnection) => Promise<T>) => Promise<T>;
    now: () => number;
};

export type MailSyncMailboxReport = { id: number; address: string; lastRunAt: Date | null; error: string | null; busy: boolean };
export type MailSyncReport = { mailboxes: MailSyncMailboxReport[]; remaining: number };

type FolderOutcome = { done: boolean; busy: boolean };

const defaultDeps = (): MailSyncDeps => ({
    store: new MailboxMessageRepository(),
    connect: connectMailbox,
    transaction: (work) => ToolsDb.transaction(work),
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
 * na (skrzynka, folder) naraz - blokada nazwana w MariaDB, także między dynami.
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
            await this.deps.store.recordRun(mailbox.id, INBOX, message);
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
        try {
            const opened = await gateway.openReadOnly(folder);
            let state = await store.getState(mailbox.id, folder);
            if (!state || state.uidValidity !== opened.uidValidity) {
                await this.deps.transaction((conn) => store.resetFolder(conn, mailbox.id, folder, opened.uidValidity));
                state = { uidValidity: opened.uidValidity, lastUid: 0 };
            }
            const ctx = { gateway, mailbox, folder, direction, uidValidity: opened.uidValidity };

            for (const uid of await store.partialUids(mailbox.id, folder, opened.uidValidity, PARTIAL_RETRY)) {
                if (this.deps.now() >= deadline) return this.stopOnBudget(mailbox, folder);
                await this.processUids(ctx, [uid], false);
            }

            // Wykrywanie usuniętych liczy się tylko z listy UID pobranej w tym samym przebiegu, pod blokadą.
            const uids = (await gateway.searchUidsFrom(state.lastUid + 1)).filter((uid) => uid > state!.lastUid);
            for (let i = 0; i < uids.length; i += BATCH) {
                if (this.deps.now() >= deadline) return this.stopOnBudget(mailbox, folder);
                const batch = uids.slice(i, i + BATCH);
                await this.processUids(ctx, batch, true);
            }

            const present = new Set(await gateway.searchAllUids());
            const gone = (await store.liveUids(mailbox.id, folder, opened.uidValidity)).filter((uid) => !present.has(uid));
            if (gone.length) await store.markDeleted(mailbox.id, folder, opened.uidValidity, gone);
            await store.recordRun(mailbox.id, folder, null);
            return { done: true, busy: false };
        } catch (error) {
            const message = describeError(error);
            console.error(`[MAILSYNC] ${mailbox.code}/${folder}: ${message}`);
            await store.recordRun(mailbox.id, folder, message).catch(() => undefined);
            return { done: true, busy: false };
        } finally {
            await lock.release().catch(() => undefined);
        }
    }

    /** Budżet wyczerpany: kursor jest zapisany, następny przebieg dokończy; LastRunAt przesuwa skrzynkę w kolejce. */
    private async stopOnBudget(mailbox: SyncMailbox, folder: string): Promise<FolderOutcome> {
        await this.deps.store.recordRun(mailbox.id, folder, null);
        return { done: false, busy: false };
    }

    /** Kursor idzie do najwyższego UID, przed którym wszystkie wiadomości są zapisane; błąd zapisu zatrzymuje folder. */
    private async processUids(
        ctx: { gateway: MailGateway; mailbox: SyncMailbox; folder: string; direction: 'IN' | 'OUT'; uidValidity: string },
        uids: number[],
        advance: boolean,
    ): Promise<void> {
        const metas = await ctx.gateway.fetchMeta(uids);
        for (const meta of metas) {
            await this.storeOne(ctx, meta);
            if (advance) await this.deps.store.advanceCursor(undefined, ctx.mailbox.id, ctx.folder, ctx.uidValidity, meta.uid);
        }
        // UID-y, których serwer już nie zwrócił (usunięte w trakcie), nie blokują kursora.
        if (advance && uids.length) await this.deps.store.advanceCursor(undefined, ctx.mailbox.id, ctx.folder, ctx.uidValidity, uids[uids.length - 1]);
    }

    private async storeOne(
        ctx: { gateway: MailGateway; mailbox: SyncMailbox; folder: string; direction: 'IN' | 'OUT'; uidValidity: string },
        meta: RawMeta,
    ): Promise<void> {
        const { store } = this.deps;
        const envelope = meta.envelope ?? {};
        const from = formatAddresses(envelope.from);
        const subject = envelope.subject ?? '';
        const date = envelope.date ?? meta.internalDate ?? new Date(0);
        const messageId =
            normalizeMessageId(envelope.messageId) ??
            syntheticMessageId({ date, from, subject, size: meta.size, mailboxId: ctx.mailbox.id, folder: ctx.folder, uidValidity: ctx.uidValidity, uid: meta.uid });
        const inReplyTo = normalizeMessageId(envelope.inReplyTo);
        const references = parseReferences(meta.referencesHeader);

        // Pobieranie z IMAP przed transakcją SQL: transakcja nie czeka na sieć.
        let body = '';
        let html: string | null = null;
        let bodyTruncated = false;
        let status: SyncedMessage['status'] = 'COMPLETE';
        const summary = attachmentsFromBodyStructure(meta.bodyStructure as any);
        try {
            if (summary.textPart) {
                const got = await ctx.gateway.downloadText(meta.uid, summary.textPart.part, MAX_PART_BYTES, summary.textPart.charset);
                body = got.text;
                bodyTruncated ||= got.truncated;
            }
            if (summary.htmlPart) {
                const got = await ctx.gateway.downloadText(meta.uid, summary.htmlPart.part, MAX_PART_BYTES, summary.htmlPart.charset);
                html = got.text;
                bodyTruncated ||= got.truncated;
                if (!body) body = htmlToSearchText(html);
            }
        } catch (error) {
            // Nic nie ginie po cichu: sama koperta z oznaczeniem PARTIAL, treść wróci przy następnym przebiegu.
            console.error(`[MAILSYNC] ${ctx.mailbox.code}/${ctx.folder} UID ${meta.uid}: treść niepobrana: ${describeError(error)}`);
            body = '';
            html = null;
            status = 'PARTIAL';
        }

        const parent = await store.parentThreadKey(inReplyTo);
        const threadKey = computeThreadKey({ messageId, inReplyTo, references, parentThreadKey: parent });
        const message: SyncedMessage = {
            messageId,
            account: ctx.mailbox.code,
            subject: clip(subject, 500),
            from: clip(from, 255),
            to: clip(formatAddresses(envelope.to), 1000),
            cc: clip(formatAddresses(envelope.cc), 1000),
            date: date instanceof Date ? date : new Date(date),
            inReplyTo: inReplyTo ? clip(inReplyTo, 255) : null,
            referencesHeader: references.length ? clip(references.join(' '), 60000) : null,
            threadKey: clip(threadKey, 255),
            body,
            html,
            size: meta.size,
            attachments: attachmentsJson(summary.attachments),
            contentHash: contentHash({ from, date, subject }),
            bodyTruncated,
            status,
        };
        await this.deps.transaction(async (conn) => {
            const stored = await store.storeMessage(
                conn,
                message,
                { mailboxId: ctx.mailbox.id, folder: ctx.folder, direction: ctx.direction, uidValidity: ctx.uidValidity, uid: meta.uid, internalDate: meta.internalDate },
                (id) => {
                    console.error(`[MAILSYNC] Kolizja Message-ID ${id}: ta sama wartość u różnych wiadomości, zapis pod kluczem pochodnym.`);
                    return collisionMessageId(id, ctx.mailbox.id, ctx.uidValidity, meta.uid);
                },
            );
            await store.adoptChildren(conn, stored.messageId, message.threadKey);
            return stored;
        });
    }
}
