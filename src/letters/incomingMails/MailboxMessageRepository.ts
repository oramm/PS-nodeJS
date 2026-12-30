import { lockMailThread, mergeThreads } from './threadPrivacy';
import { createHash } from 'crypto';
import NamedLockRepository from '../../repositories/NamedLockRepository';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { CLEARED_ACCOUNT, decideCollision, decideStore, ExistingMail, FillPlan, IncomingMessage, MAX_COLLISION_DEPTH, SYNC_WRITTEN_ON_INSERT } from './mailSyncRules';

type Conn = mysql.PoolConnection | undefined;

/** Skrzynka do synchronizacji (zarządzana przez PS: ma hasło wyliczane z kodu i wersji). */
export type SyncMailbox = { id: number; code: string; address: string; passwordVersion: number };

export type SyncState = { uidValidity: string; lastUid: number };

export type SyncedMessage = IncomingMessage & {
    account: string;
    to: string;
    cc: string;
    inReplyTo: string | null;
    referencesHeader: string | null;
    replyTo?: string | null;
    html: string | null;
    size: number | null;
    attachments: string | null;
    bodyTruncated: boolean;
};

export type SyncedLocation = {
    mailboxId: number;
    folder: string;
    direction: 'IN' | 'OUT';
    uidValidity: string;
    uid: number;
    internalDate: Date | null;
    /** Adresy Do i DW z koperty tej kopii (małe litery, spacja): kopie jednej wiadomości mogą mieć różnych adresatów. */
    recipientAddresses: string;
    /** Do i DW tej kopii do wyświetlenia i szukania (z nazwami): ekran nie pokazuje adresatów cudzej kopii. */
    toText: string;
    ccText: string;
};

export type StoreResult = { incomingMailId: number; messageId: string; threadKey: string; collision: boolean };

/** `lastSuccessAt`: ostatnia zakończona synchronizacja wszystkich folderów skrzynki (NULL, gdy któryś jeszcze nie skończył). */
export type MailboxStatus = { mailboxId: number; lastAttemptAt: Date | null; lastSuccessAt: Date | null; error: string | null };

/** Blokada folderu i jedyne połączenie przebiegu: wszystkie zapisy idą nim, więc utrata blokady przerywa zapisy. */
export type { LockHandle } from '../../repositories/NamedLockRepository';

/** Kolumny IncomingMails, które synchronizacja wypełnia tylko wtedy, gdy są puste (wiersz agenta ma pierwszeństwo). */
const FILL_IF_NULL = ['Cc', 'InReplyTo', 'ReferencesHeader', 'Html', 'Size', 'Attachments', 'ContentHash'] as const;

const sqlDate = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 19).replace('T', ' ') : null);

/** Nazwa blokady MariaDB ma limit 64 znaków, a ścieżka folderu bywa długa. */
export const lockName = (mailboxId: number, folder: string) =>
    `mailsync:${mailboxId}:${createHash('sha1').update(folder).digest('hex').slice(0, 20)}`;

/**
 * SQL synchronizacji poczty projektów: polozenia wiadomosci (MailboxMessages), stan folderow
 * (MailboxSyncStates) i zapis wiadomosci w IncomingMails. Bez logiki biznesowej i bez transakcji:
 * transakcje otwiera MailSyncController na polaczeniu blokady folderu i przekazuje to polaczenie.
 */
export default class MailboxMessageRepository extends NamedLockRepository {
    async syncableMailboxes(ids?: number[]): Promise<SyncMailbox[]> {
        if (ids && !ids.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT m.Id AS id, m.Code AS code, m.Address AS address, m.PasswordVersion AS passwordVersion
            FROM Mailboxes m
            WHERE m.StatusCode = 'ACTIVE' AND m.PasswordVersion IS NOT NULL
              AND (m.ProjectId IS NOT NULL OR m.ContractId IS NOT NULL)
              ${ids ? 'AND m.Id IN (?)' : ''}
            ORDER BY COALESCE((SELECT MIN(s.LastAttemptAt) FROM MailboxSyncStates s WHERE s.MailboxId = m.Id), '1970-01-01') ASC, m.Id ASC`,
            undefined,
            ids ? [ids] : [],
        )) as any[];
        return rows.map((r) => ({ id: r.id, code: r.code, address: r.address, passwordVersion: r.passwordVersion }));
    }

    async getState(conn: Conn, mailboxId: number, folder: string): Promise<SyncState | undefined> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT UidValidity, LastUid FROM MailboxSyncStates WHERE MailboxId = ? AND Folder = ?',
            conn,
            [mailboxId, folder],
        )) as any[];
        return rows[0] && { uidValidity: String(rows[0].UidValidity), lastUid: Number(rows[0].LastUid) };
    }

    /** Nowa numeracja UID: stare położenia znikają (IncomingMails zostają), kursor od zera. */
    async resetFolder(conn: Conn, mailboxId: number, folder: string, uidValidity: string): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            'DELETE FROM MailboxMessages WHERE MailboxId = ? AND Folder = ? AND UidValidity <> ?',
            conn,
            [mailboxId, folder, uidValidity],
        );
        await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO MailboxSyncStates (MailboxId, Folder, UidValidity, LastUid) VALUES (?, ?, ?, 0)
             ON DUPLICATE KEY UPDATE UidValidity = VALUES(UidValidity), LastUid = 0`,
            conn,
            [mailboxId, folder, uidValidity],
        );
    }

    /** Kursor idzie tylko do przodu i tylko w bieżącej numeracji UID. */
    async advanceCursor(conn: Conn, mailboxId: number, folder: string, uidValidity: string, uid: number): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            'UPDATE MailboxSyncStates SET LastUid = GREATEST(LastUid, ?) WHERE MailboxId = ? AND Folder = ? AND UidValidity = ?',
            conn,
            [uid, mailboxId, folder, uidValidity],
        );
    }

    /**
     * Wiersz stanu powstaje także przy błędzie logowania (UidValidity 0 = jeszcze nie otwarto folderu).
     * `completed`: folder doczytany do końca bez błędu - tylko wtedy przesuwa się LastSuccessAt.
     */
    async recordRun(conn: Conn, mailboxId: number, folder: string, error: string | null, completed = false): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO MailboxSyncStates (MailboxId, Folder, UidValidity, LastUid, LastAttemptAt, LastSuccessAt, LastError) VALUES (?, ?, 0, 0, NOW(), IF(?, NOW(), NULL), ?)
             ON DUPLICATE KEY UPDATE LastAttemptAt = NOW(), LastSuccessAt = IF(?, NOW(), LastSuccessAt), LastError = VALUES(LastError)`,
            conn,
            [mailboxId, folder, completed && !error, error ? error.slice(0, 500) : null, completed && !error],
        );
    }

    async statuses(ids: number[]): Promise<MailboxStatus[]> {
        if (!ids.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            // Sukces skrzynki tylko, gdy oba foldery (Odebrane i Wysłane) mają wiersz zakończonego przebiegu; próba = najnowsza.
            `SELECT MailboxId, MAX(LastAttemptAt) AS LastAttemptAt,
                IF(SUM(LastSuccessAt IS NULL) > 0 OR SUM(Folder = 'INBOX') = 0 OR SUM(Folder <> 'INBOX') = 0, NULL, MIN(LastSuccessAt)) AS LastSuccessAt,
                MAX(LastError) AS LastError
             FROM MailboxSyncStates WHERE MailboxId IN (?) GROUP BY MailboxId`,
            undefined,
            [ids],
        )) as any[];
        return rows.map((r) => ({ mailboxId: r.MailboxId, lastAttemptAt: r.LastAttemptAt ?? null, lastSuccessAt: r.LastSuccessAt ?? null, error: r.LastError ?? null }));
    }

    /**
     * Wiadomości zapisane samą kopertą, do ponownego pobrania treści: najpierw najdawniej ponawiane,
     * więc stale nieudane nie blokują kolejnych (`RetriedAt` przesuwa je na koniec kolejki).
     */
    async partialUids(conn: Conn, mailboxId: number, folder: string, uidValidity: string, limit: number): Promise<number[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mm.Uid FROM MailboxMessages mm JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             WHERE mm.MailboxId = ? AND mm.Folder = ? AND mm.UidValidity = ? AND mm.DeletedAt IS NULL AND (im.SyncStatus = 'PARTIAL'
                OR (im.SyncStatus='COMPLETE' AND im.OriginalMessageId IS NULL AND im.MessageId LIKE '%@ps.collision>'))
             ORDER BY mm.RetriedAt IS NOT NULL, mm.RetriedAt, mm.Uid LIMIT ?`,
            conn,
            [mailboxId, folder, uidValidity, limit],
        )) as any[];
        return rows.map((r) => Number(r.Uid));
    }

    async markRetried(conn: Conn, mailboxId: number, folder: string, uidValidity: string, uid: number): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            'UPDATE MailboxMessages SET RetriedAt = NOW() WHERE MailboxId = ? AND Folder = ? AND UidValidity = ? AND Uid = ?',
            conn,
            [mailboxId, folder, uidValidity, uid],
        );
    }

    async liveUids(conn: Conn, mailboxId: number, folder: string, uidValidity: string): Promise<number[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT Uid FROM MailboxMessages WHERE MailboxId = ? AND Folder = ? AND UidValidity = ? AND DeletedAt IS NULL',
            conn,
            [mailboxId, folder, uidValidity],
        )) as any[];
        return rows.map((r) => Number(r.Uid));
    }

    async markDeleted(conn: Conn, mailboxId: number, folder: string, uidValidity: string, uids: number[]): Promise<void> {
        for (let i = 0; i < uids.length; i += 500)
            await ToolsDb.getQueryCallbackAsync(
                'UPDATE MailboxMessages SET DeletedAt = NOW() WHERE MailboxId = ? AND Folder = ? AND UidValidity = ? AND DeletedAt IS NULL AND Uid IN (?)',
                conn,
                [mailboxId, folder, uidValidity, uids.slice(i, i + 500)],
            );
    }

    /**
     * Wątek pierwszej znanej wiadomości z listy (kolejność = pierwszeństwo: In-Reply-To, potem References
     * od początku wątku). NULL w ThreadKey = sam MessageId.
     */
    async parentThreadKey(conn: mysql.PoolConnection, candidates: string[]): Promise<string | null> {
        if (!candidates.length) return null;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT MessageId, COALESCE(ThreadKey, MessageId) AS ThreadKey FROM IncomingMails WHERE MessageId IN (?) FOR UPDATE`,
            conn, [candidates],
        )) as any[];
        const attempts = (await ToolsDb.getQueryCallbackAsync(
            'SELECT MessageId, ThreadKey FROM MailDispatchAttempts WHERE MessageId IN (?) AND ThreadKey IS NOT NULL FOR UPDATE',
            conn, [candidates],
        )) as any[];
        const byId = new Map([...rows, ...attempts].map((r) => [r.MessageId as string, r.ThreadKey as string]));
        const keys = [...new Set(candidates.map(c => byId.get(c)).filter((k): k is string => !!k))];
        if (keys.length > 1) {
            // In-Reply-To może wskazywać późniejszą kopię niż poufny przodek w References.
            const [flags] = await conn.query<mysql.RowDataPacket[]>(
                'SELECT ThreadKey FROM MailThreadPrivacy WHERE ThreadKey IN (?) AND Confidential=1 FOR UPDATE', [keys]);
            if (flags.length) return keys.find(k => flags.some(row => row.ThreadKey === k))!;
        }
        return keys[0] ?? null;
    }

    /** Rodzic przyszedł po dzieciach: dzieci (i ich wątki) przejmują jego klucz wątku. */
    async adoptChildren(conn: mysql.PoolConnection, messageId: string, threadKey: string): Promise<void> {
        const like = `%${messageId.replace(/[\\%_]/g, '\\$&')}%`;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT DISTINCT COALESCE(ThreadKey, MessageId) AS ThreadKey FROM IncomingMails
             WHERE MessageId <> ? AND (InReplyTo = ? OR ReferencesHeader LIKE ?) AND COALESCE(ThreadKey, MessageId) <> ? FOR UPDATE`,
            conn,
            [messageId, messageId, like, threadKey],
        )) as any[];
        if (rows.length) await mergeThreads(conn, rows.map(r => r.ThreadKey), threadKey);
    }

    /**
     * Zapis wiadomości i jej położenia według reguł `decideStore` / `decideCollision` (mailSyncRules.ts).
     * Wiersz agenta nigdy nie traci tematu, treści ani autora: synchronizacja uzupełnia puste kolumny według planu
     * `FillPlan`. Kolizja zapisuje wiadomość pod kluczem `collisionId`.
     */
    async storeMessage(conn: mysql.PoolConnection, message: SyncedMessage, location: SyncedLocation, collisionId: (messageId: string) => string): Promise<StoreResult> {
        const [known] = (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${MAIL_COLUMNS} FROM MailboxMessages mm JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             WHERE mm.MailboxId = ? AND mm.Folder = ? AND mm.UidValidity = ? AND mm.Uid = ? FOR UPDATE`,
            conn,
            [location.mailboxId, location.folder, location.uidValidity, location.uid],
        )) as any[];
        let decision = decideStore(message, known && toExisting(known), await this.byMessageId(conn, message.messageId));
        const collision = decision.action === 'collision';
        // Zajęty klucz pochodny bez zgodnego odcisku: kolejny klucz pochodny (od poprzedniego), deterministycznie dla tego położenia.
        for (let depth = 0, key = message.messageId; decision.action === 'collision' && depth < MAX_COLLISION_DEPTH; depth++) {
            key = collisionId(key);
            decision = decideCollision(message, key, await this.byMessageId(conn, key));
        }
        if (decision.action === 'collision') throw new Error(`Kolizja Message-ID ${message.messageId}: ${MAX_COLLISION_DEPTH} kolejne klucze pochodne zajęte inną treścią.`);
        const current = { ...message, messageId: decision.messageId, threadKey: decision.threadKey };
        // Także kopia z obciętymi nagłówkami i uzupełnienie wcześniejszej koperty.
        const previous = decision.action === 'update' ? await lockMailThread(conn, decision.id) : null;
        const reserved = await this.parentThreadKey(conn, [message.messageId]);
        if (reserved && (current.threadKey === message.messageId || current.threadKey === current.messageId))
            current.threadKey = reserved;
        await mergeThreads(conn, [previous, reserved].filter((k): k is string => !!k), current.threadKey);
        const id = decision.action === 'update' ? (await this.fillExisting(conn, decision.id, current, decision.fill), decision.id) : await this.insert(conn, current);
        // Również przy uzupełnianiu koperty po UID. Klucz kolizji nadal rozdziela treści.
        if (current.messageId !== message.messageId) {
            await ToolsDb.getQueryCallbackAsync(
                'UPDATE IncomingMails SET OriginalMessageId=? WHERE Id=? AND OriginalMessageId IS NULL',
                conn, [message.messageId, id]);
        }
        await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO MailboxMessages (MailboxId, Folder, Direction, UidValidity, Uid, IncomingMailId, InternalDate, RecipientAddresses, ToText, CcText)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE RecipientAddresses = COALESCE(RecipientAddresses, VALUES(RecipientAddresses)),
                ToText = COALESCE(ToText, VALUES(ToText)), CcText = COALESCE(CcText, VALUES(CcText))`,
            conn,
            [location.mailboxId, location.folder, location.direction, location.uidValidity, location.uid, id, sqlDate(location.internalDate), location.recipientAddresses,
                location.toText, location.ccText],
        );
        return { incomingMailId: id, messageId: current.messageId, threadKey: current.threadKey, collision };
    }

    private async byMessageId(conn: Conn, messageId: string): Promise<ExistingMail | undefined> {
        const [row] = (await ToolsDb.getQueryCallbackAsync(`SELECT ${MAIL_COLUMNS} FROM IncomingMails im WHERE im.MessageId = ? FOR UPDATE`, conn, [messageId])) as any[];
        return row && toExisting(row);
    }

    private async insert(conn: Conn, m: SyncedMessage): Promise<number> {
        const result = (await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO IncomingMails (MessageId, Account, Subject, Body, \`From\`, \`To\`, Date, Cc, InReplyTo, ReferencesHeader, ThreadKey,
                Html, Size, Attachments, ContentHash, SyncStatus, BodyTruncated, SyncWrittenFields, ReplyTo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            conn,
            [m.messageId, m.account, m.subject, m.body, m.from, m.to, sqlDate(m.date), m.cc, m.inReplyTo, m.referencesHeader,
                m.threadKey, m.html, m.size, m.attachments, m.contentHash, m.status, m.bodyTruncated ? 1 : 0, SYNC_WRITTEN_ON_INSERT.join(','), m.replyTo ?? null],
        )) as any;
        return result.insertId;
    }

    /** Wykonuje plan `FillPlan` (mailSyncRules.planFill); ThreadKey przeliczany przy każdym zapisie (rodzic mógł przyjść później). */
    private async fillExisting(conn: Conn, id: number, m: SyncedMessage, plan: FillPlan): Promise<void> {
        const values: Record<(typeof FILL_IF_NULL)[number], unknown> = {
            Cc: m.cc, InReplyTo: m.inReplyTo, ReferencesHeader: m.referencesHeader, Html: m.html, Size: m.size, Attachments: m.attachments, ContentHash: m.contentHash,
        };
        const fill = FILL_IF_NULL.filter((c) => !plan.overwrite || !['Html', 'Attachments', 'ContentHash'].includes(c));
        const sets = ['ReplyTo = COALESCE(ReplyTo, ?)', 'ThreadKey = ?', 'SyncStatus = ?', ...fill.map((c) => `${c} = COALESCE(${c}, ?)`)];
        const params: unknown[] = [m.replyTo ?? null, m.threadKey, plan.syncStatus, ...fill.map((c) => values[c])];
        if (plan.syncWritten.length) {
            // Kolumna SET: powtórzona wartość jest pomijana, więc dopisanie jest idempotentne.
            sets.push("SyncWrittenFields = CONCAT_WS(',', NULLIF(SyncWrittenFields, ''), ?)");
            params.push(plan.syncWritten.join(','));
        }
        if (plan.refillBody) {
            sets.push('Body = ?', 'BodyTruncated = ?');
            params.push(m.body, m.bodyTruncated ? 1 : 0);
        }
        if (plan.refillTo) {
            sets.push('`To` = ?');
            params.push(m.to);
        }
        if (plan.refillEnvelope) {
            sets.push('Account = ?', 'Subject = ?', '`From` = ?', 'Date = ?');
            params.push(m.account, m.subject, m.from, sqlDate(m.date));
        }
        if (plan.overwrite) {
            sets.push('Subject = ?', 'Body = ?', '`From` = ?', '`To` = ?', 'Html = ?', 'Attachments = ?', 'ContentHash = ?', 'BodyTruncated = ?');
            params.push(m.subject, m.body, m.from, m.to, m.html, m.attachments, m.contentHash, m.bodyTruncated ? 1 : 0);
        }
        await ToolsDb.getQueryCallbackAsync(`UPDATE IncomingMails SET ${sets.join(', ')} WHERE Id = ?`, conn, [...params, id]);
    }
}

const MAIL_COLUMNS = `im.Id AS id, im.MessageId AS messageId, im.ContentHash AS contentHash, im.SyncStatus AS syncStatus,
    IF(im.SyncStatus IS NULL, im.Body, NULL) AS agentBody, im.Subject AS subject, im.\`From\` AS sender,
    DATE_FORMAT(im.Date, '%Y-%m-%dT%H:%i:%sZ') AS dateUtc,
    (SELECT COUNT(*) FROM MailboxMessages l WHERE l.IncomingMailId = im.Id) AS locations, im.Body = '' AS bodyEmpty, im.\`To\` = '' AS toEmpty,
    im.Account = '${CLEARED_ACCOUNT}' AS envelopeCleared`;

const toExisting = (r: any): ExistingMail => ({
    body: r.agentBody ?? '', subject: r.subject ?? '', from: r.sender ?? '', date: new Date(r.dateUtc ?? 0),
    id: r.id, messageId: r.messageId, contentHash: r.contentHash ?? null, syncStatus: r.syncStatus ?? null,
    locations: Number(r.locations), bodyEmpty: !!Number(r.bodyEmpty), toEmpty: !!Number(r.toEmpty),
    envelopeCleared: !!Number(r.envelopeCleared),
});
