import { createHash } from 'crypto';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { decideStore, ExistingMail } from './mailSyncRules';

type Conn = mysql.PoolConnection | undefined;

/** Skrzynka do synchronizacji (zarządzana przez PS: ma hasło wyliczane z kodu i wersji). */
export type SyncMailbox = { id: number; code: string; address: string; passwordVersion: number };

export type SyncState = { uidValidity: string; lastUid: number };

export type SyncedMessage = {
    messageId: string;
    account: string;
    subject: string;
    from: string;
    to: string;
    cc: string;
    /** Adresy Do i DW z koperty IMAP (małe litery, spacja) - dopasowanie pism bez nazw wyświetlanych. */
    recipientAddresses: string;
    date: Date;
    inReplyTo: string | null;
    referencesHeader: string | null;
    threadKey: string;
    body: string;
    html: string | null;
    size: number | null;
    attachments: string | null;
    /** NULL przy PARTIAL: bez treści nie da się porównać wiadomości. */
    contentHash: string | null;
    bodyTruncated: boolean;
    status: 'COMPLETE' | 'PARTIAL';
};

export type SyncedLocation = {
    mailboxId: number;
    folder: string;
    direction: 'IN' | 'OUT';
    uidValidity: string;
    uid: number;
    internalDate: Date | null;
};

export type StoreResult = { incomingMailId: number; messageId: string; threadKey: string; collision: boolean };

export type MailboxStatus = { mailboxId: number; lastRunAt: Date | null; error: string | null };

/** Blokada folderu i jedyne połączenie przebiegu: wszystkie zapisy idą nim, więc utrata blokady przerywa zapisy. */
export type LockHandle = { conn: mysql.PoolConnection; release(): Promise<void> };

/** Kolumny IncomingMails, które synchronizacja wypełnia tylko wtedy, gdy są puste (wiersz agenta ma pierwszeństwo). */
const FILL_IF_NULL = ['Cc', 'RecipientAddresses', 'InReplyTo', 'ReferencesHeader', 'Html', 'Size', 'Attachments', 'ContentHash'] as const;

const sqlDate = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 19).replace('T', ' ') : null);

/** Nazwa blokady MariaDB ma limit 64 znaków, a ścieżka folderu bywa długa. */
export const lockName = (mailboxId: number, folder: string) =>
    `mailsync:${mailboxId}:${createHash('sha1').update(folder).digest('hex').slice(0, 20)}`;

/**
 * SQL synchronizacji poczty projektów: polozenia wiadomosci (MailboxMessages), stan folderow
 * (MailboxSyncStates) i zapis wiadomosci w IncomingMails. Bez logiki biznesowej i bez transakcji:
 * transakcje otwiera MailSyncController na polaczeniu blokady folderu i przekazuje to polaczenie.
 */
export default class MailboxMessageRepository {
    async syncableMailboxes(ids?: number[]): Promise<SyncMailbox[]> {
        if (ids && !ids.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT m.Id AS id, m.Code AS code, m.Address AS address, m.PasswordVersion AS passwordVersion
            FROM Mailboxes m
            WHERE m.StatusCode = 'ACTIVE' AND m.PasswordVersion IS NOT NULL
              AND (m.ProjectId IS NOT NULL OR m.ContractId IS NOT NULL)
              ${ids ? 'AND m.Id IN (?)' : ''}
            ORDER BY COALESCE((SELECT MIN(s.LastRunAt) FROM MailboxSyncStates s WHERE s.MailboxId = m.Id), '1970-01-01') ASC, m.Id ASC`,
            undefined,
            ids ? [ids] : [],
        )) as any[];
        return rows.map((r) => ({ id: r.id, code: r.code, address: r.address, passwordVersion: r.passwordVersion }));
    }

    /** Blokada nazwana MariaDB na dedykowanym połączeniu: ten sam folder nie jest synchronizowany dwa razy naraz, także między dynami. */
    async tryLock(name: string): Promise<LockHandle | null> {
        const conn = await ToolsDb.pool.getConnection();
        try {
            const [rows] = (await conn.query('SELECT GET_LOCK(?, 0) AS got', [name])) as any;
            if (Number(rows[0]?.got) !== 1) {
                conn.release();
                return null;
            }
        } catch (error) {
            conn.release();
            throw error;
        }
        return {
            conn,
            release: async () => {
                try {
                    await conn.query('SELECT RELEASE_LOCK(?)', [name]);
                } finally {
                    conn.release();
                }
            },
        };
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

    /** Wiersz stanu powstaje także przy błędzie logowania (UidValidity 0 = jeszcze nie otwarto folderu). */
    async recordRun(conn: Conn, mailboxId: number, folder: string, error: string | null): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO MailboxSyncStates (MailboxId, Folder, UidValidity, LastUid, LastRunAt, LastError) VALUES (?, ?, 0, 0, NOW(), ?)
             ON DUPLICATE KEY UPDATE LastRunAt = NOW(), LastError = VALUES(LastError)`,
            conn,
            [mailboxId, folder, error ? error.slice(0, 500) : null],
        );
    }

    async statuses(ids: number[]): Promise<MailboxStatus[]> {
        if (!ids.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT MailboxId, MIN(LastRunAt) AS LastRunAt, MAX(LastError) AS LastError FROM MailboxSyncStates WHERE MailboxId IN (?) GROUP BY MailboxId`,
            undefined,
            [ids],
        )) as any[];
        return rows.map((r) => ({ mailboxId: r.MailboxId, lastRunAt: r.LastRunAt ?? null, error: r.LastError ?? null }));
    }

    /**
     * Wiadomości zapisane samą kopertą, do ponownego pobrania treści: najpierw najdawniej ponawiane,
     * więc stale nieudane nie blokują kolejnych (`RetriedAt` przesuwa je na koniec kolejki).
     */
    async partialUids(conn: Conn, mailboxId: number, folder: string, uidValidity: string, limit: number): Promise<number[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mm.Uid FROM MailboxMessages mm JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             WHERE mm.MailboxId = ? AND mm.Folder = ? AND mm.UidValidity = ? AND mm.DeletedAt IS NULL AND im.SyncStatus = 'PARTIAL'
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
    async parentThreadKey(conn: Conn, candidates: string[]): Promise<string | null> {
        if (!candidates.length) return null;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT MessageId, COALESCE(ThreadKey, MessageId) AS ThreadKey FROM IncomingMails WHERE MessageId IN (?)',
            conn,
            [candidates],
        )) as any[];
        const byId = new Map(rows.map((r) => [r.MessageId as string, r.ThreadKey as string]));
        return candidates.map((c) => byId.get(c)).find((k) => k !== undefined) ?? null;
    }

    /** Rodzic przyszedł po dzieciach: dzieci (i ich wątki) przejmują jego klucz wątku. */
    async adoptChildren(conn: Conn, messageId: string, threadKey: string): Promise<void> {
        const like = `%${messageId.replace(/[\\%_]/g, '\\$&')}%`;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT DISTINCT COALESCE(ThreadKey, MessageId) AS ThreadKey FROM IncomingMails
             WHERE MessageId <> ? AND (InReplyTo = ? OR ReferencesHeader LIKE ?) AND COALESCE(ThreadKey, MessageId) <> ?`,
            conn,
            [messageId, messageId, like, threadKey],
        )) as any[];
        if (!rows.length) return;
        await ToolsDb.getQueryCallbackAsync(
            'UPDATE IncomingMails SET ThreadKey = ? WHERE COALESCE(ThreadKey, MessageId) IN (?)',
            conn,
            [threadKey, rows.map((r) => r.ThreadKey)],
        );
    }

    /**
     * Zapis wiadomości i jej położenia według `decideStore` (mailSyncRules.ts). Wiersz agenta nigdy nie traci
     * tematu, treści ani autora: synchronizacja uzupełnia tylko puste kolumny; wyjątek to wiersz PARTIAL
     * synchronizacji, który przy ponowieniu dostaje pełną treść. Kolizja zapisuje wiadomość pod kluczem `collisionId`.
     */
    async storeMessage(conn: Conn, message: SyncedMessage, location: SyncedLocation, collisionId: (messageId: string) => string): Promise<StoreResult> {
        const [known] = (await ToolsDb.getQueryCallbackAsync(
            `SELECT im.Id AS id, im.SyncStatus AS syncStatus FROM MailboxMessages mm JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             WHERE mm.MailboxId = ? AND mm.Folder = ? AND mm.UidValidity = ? AND mm.Uid = ? FOR UPDATE`,
            conn,
            [location.mailboxId, location.folder, location.uidValidity, location.uid],
        )) as any[];
        let current = message;
        let decision = decideStore(message, known, await this.byMessageId(conn, message.messageId));
        const collision = decision.action === 'collision';
        if (collision) {
            const derived = collisionId(message.messageId);
            // Wątek bez nagłówków odpowiedzi to sam Message-ID - po kolizji nie może dołączyć do cudzego wątku.
            current = { ...message, messageId: derived, threadKey: message.threadKey === message.messageId ? derived : message.threadKey };
            const twin = await this.byMessageId(conn, current.messageId);
            // Klucz pochodny zależy od położenia, więc istniejący wiersz pod nim to ta sama wiadomość.
            decision = twin ? { action: 'update', id: twin.id, overwrite: twin.syncStatus === 'PARTIAL' && current.status === 'COMPLETE' } : { action: 'insert' };
        }
        let id: number;
        if (decision.action === 'update') {
            id = decision.id;
            await this.fillExisting(conn, id, current, decision.overwrite);
        } else {
            id = await this.insert(conn, current);
        }
        await ToolsDb.getQueryCallbackAsync(
            `INSERT IGNORE INTO MailboxMessages (MailboxId, Folder, Direction, UidValidity, Uid, IncomingMailId, InternalDate)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            conn,
            [location.mailboxId, location.folder, location.direction, location.uidValidity, location.uid, id, sqlDate(location.internalDate)],
        );
        return { incomingMailId: id, messageId: current.messageId, threadKey: current.threadKey, collision };
    }

    private async byMessageId(conn: Conn, messageId: string): Promise<ExistingMail | undefined> {
        const [row] = (await ToolsDb.getQueryCallbackAsync(
            `SELECT im.Id AS id, im.ContentHash AS contentHash, im.SyncStatus AS syncStatus,
                (SELECT COUNT(*) FROM MailboxMessages mm WHERE mm.IncomingMailId = im.Id) AS locations
             FROM IncomingMails im WHERE im.MessageId = ? FOR UPDATE`,
            conn,
            [messageId],
        )) as any[];
        return row && { id: row.id, contentHash: row.contentHash ?? null, syncStatus: row.syncStatus ?? null, locations: Number(row.locations) };
    }

    private async insert(conn: Conn, m: SyncedMessage): Promise<number> {
        const result = (await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO IncomingMails (MessageId, Account, Subject, Body, \`From\`, \`To\`, Date, Cc, RecipientAddresses, InReplyTo, ReferencesHeader, ThreadKey,
                Html, Size, Attachments, ContentHash, SyncStatus, BodyTruncated)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            conn,
            [m.messageId, m.account, m.subject, m.body, m.from, m.to, sqlDate(m.date), m.cc, m.recipientAddresses, m.inReplyTo, m.referencesHeader,
                m.threadKey, m.html, m.size, m.attachments, m.contentHash, m.status, m.bodyTruncated ? 1 : 0],
        )) as any;
        return result.insertId;
    }

    /** ThreadKey przeliczany przy każdym zapisie (rodzic mógł przyjść później); reszta tylko w puste pola. */
    private async fillExisting(conn: Conn, id: number, m: SyncedMessage, overwrite: boolean): Promise<void> {
        const values: Record<(typeof FILL_IF_NULL)[number], unknown> = {
            Cc: m.cc, RecipientAddresses: m.recipientAddresses, InReplyTo: m.inReplyTo, ReferencesHeader: m.referencesHeader, Html: m.html,
            Size: m.size, Attachments: m.attachments, ContentHash: m.contentHash,
        };
        const fill = FILL_IF_NULL.filter((c) => !overwrite || !['Html', 'Attachments', 'ContentHash', 'RecipientAddresses'].includes(c));
        const sets = ['ThreadKey = ?', ...fill.map((c) => `${c} = COALESCE(${c}, ?)`)];
        const params: unknown[] = [m.threadKey, ...fill.map((c) => values[c])];
        if (!overwrite) {
            // Treść i adresaci wyczyszczeni przez cofnięcie migracji 006 (wiersz z pismem) wracają z serwera.
            sets.push("Body = IF(Body = '', ?, Body)", "`To` = IF(`To` = '', ?, `To`)");
            params.push(m.body, m.to);
        }
        if (overwrite) {
            // Wiersz PARTIAL jest nasz (z samej koperty): treść z ponownego pobrania zastępuje pustą.
            sets.push('Subject = ?', 'Body = ?', '`From` = ?', '`To` = ?', 'Html = ?', 'Attachments = ?', 'ContentHash = ?', 'RecipientAddresses = ?', 'BodyTruncated = ?', "SyncStatus = 'COMPLETE'");
            params.push(m.subject, m.body, m.from, m.to, m.html, m.attachments, m.contentHash, m.recipientAddresses, m.bodyTruncated ? 1 : 0);
        }
        await ToolsDb.getQueryCallbackAsync(`UPDATE IncomingMails SET ${sets.join(', ')} WHERE Id = ?`, conn, [...params, id]);
    }
}
