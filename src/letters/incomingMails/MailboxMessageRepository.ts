import { createHash } from 'crypto';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';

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
    date: Date;
    inReplyTo: string | null;
    referencesHeader: string | null;
    threadKey: string;
    body: string;
    html: string | null;
    size: number | null;
    attachments: string | null;
    contentHash: string;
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

export type StoreResult = { incomingMailId: number; messageId: string; collision: boolean };

export type MailboxStatus = { mailboxId: number; lastRunAt: Date | null; error: string | null };

export type LockHandle = { release(): Promise<void> };

/** Kolumny IncomingMails, które synchronizacja wypełnia tylko wtedy, gdy są puste (wiersz agenta ma pierwszeństwo). */
const FILL_IF_NULL = ['Cc', 'InReplyTo', 'ReferencesHeader', 'ThreadKey', 'Html', 'Size', 'Attachments', 'ContentHash'] as const;

const sqlDate = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 19).replace('T', ' ') : null);

/** Nazwa blokady MariaDB ma limit 64 znaków, a ścieżka folderu bywa długa. */
export const lockName = (mailboxId: number, folder: string) =>
    `mailsync:${mailboxId}:${createHash('sha1').update(folder).digest('hex').slice(0, 20)}`;

/**
 * SQL synchronizacji poczty projektów: polozenia wiadomosci (MailboxMessages), stan folderow
 * (MailboxSyncStates) i zapis wiadomosci w IncomingMails. Bez logiki biznesowej i bez transakcji:
 * transakcje otwiera MailSyncController i przekazuje polaczenie.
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
            release: async () => {
                try {
                    await conn.query('SELECT RELEASE_LOCK(?)', [name]);
                } finally {
                    conn.release();
                }
            },
        };
    }

    async getState(mailboxId: number, folder: string): Promise<SyncState | undefined> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT UidValidity, LastUid FROM MailboxSyncStates WHERE MailboxId = ? AND Folder = ?',
            undefined,
            [mailboxId, folder],
        )) as any[];
        return rows[0] && { uidValidity: String(rows[0].UidValidity), lastUid: Number(rows[0].LastUid) };
    }

    /** Nowa numeracja UID: stare położenia znikają (IncomingMails zostają), kursor od zera. */
    async resetFolder(conn: mysql.PoolConnection, mailboxId: number, folder: string, uidValidity: string): Promise<void> {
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
    async advanceCursor(conn: mysql.PoolConnection | undefined, mailboxId: number, folder: string, uidValidity: string, uid: number): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            'UPDATE MailboxSyncStates SET LastUid = GREATEST(LastUid, ?) WHERE MailboxId = ? AND Folder = ? AND UidValidity = ?',
            conn,
            [uid, mailboxId, folder, uidValidity],
        );
    }

    /** Wiersz stanu powstaje także przy błędzie logowania (UidValidity 0 = jeszcze nie otwarto folderu). */
    async recordRun(mailboxId: number, folder: string, error: string | null): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO MailboxSyncStates (MailboxId, Folder, UidValidity, LastUid, LastRunAt, LastError) VALUES (?, ?, 0, 0, NOW(), ?)
             ON DUPLICATE KEY UPDATE LastRunAt = NOW(), LastError = VALUES(LastError)`,
            undefined,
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

    /** Wiadomości zapisane samą kopertą: do ponownego pobrania treści. */
    async partialUids(mailboxId: number, folder: string, uidValidity: string, limit: number): Promise<number[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mm.Uid FROM MailboxMessages mm JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             WHERE mm.MailboxId = ? AND mm.Folder = ? AND mm.UidValidity = ? AND mm.DeletedAt IS NULL AND im.SyncStatus = 'PARTIAL'
             ORDER BY mm.Uid ASC LIMIT ?`,
            undefined,
            [mailboxId, folder, uidValidity, limit],
        )) as any[];
        return rows.map((r) => Number(r.Uid));
    }

    async liveUids(mailboxId: number, folder: string, uidValidity: string): Promise<number[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT Uid FROM MailboxMessages WHERE MailboxId = ? AND Folder = ? AND UidValidity = ? AND DeletedAt IS NULL',
            undefined,
            [mailboxId, folder, uidValidity],
        )) as any[];
        return rows.map((r) => Number(r.Uid));
    }

    async markDeleted(mailboxId: number, folder: string, uidValidity: string, uids: number[]): Promise<void> {
        for (let i = 0; i < uids.length; i += 500)
            await ToolsDb.getQueryCallbackAsync(
                'UPDATE MailboxMessages SET DeletedAt = NOW() WHERE MailboxId = ? AND Folder = ? AND UidValidity = ? AND DeletedAt IS NULL AND Uid IN (?)',
                undefined,
                [mailboxId, folder, uidValidity, uids.slice(i, i + 500)],
            );
    }

    /** Wątek wiadomości, na którą odpowiada nowa (NULL w ThreadKey = sam MessageId). */
    async parentThreadKey(inReplyTo: string | null): Promise<string | null> {
        if (!inReplyTo) return null;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT COALESCE(ThreadKey, MessageId) AS ThreadKey FROM IncomingMails WHERE MessageId = ?',
            undefined,
            [inReplyTo],
        )) as any[];
        return rows[0]?.ThreadKey ?? null;
    }

    /** Rodzic przyszedł po dzieciach: dzieci (i ich wątki) przejmują jego klucz wątku. */
    async adoptChildren(conn: mysql.PoolConnection, messageId: string, threadKey: string): Promise<void> {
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
     * Zapis wiadomości i jej położenia. Wiersz agenta (EditorId, AgentRegisteredAt) nigdy nie jest
     * nadpisywany: synchronizacja uzupełnia tylko puste kolumny. Wyjątek: wiersz PARTIAL założony
     * przez synchronizację dostaje pełną treść. Kolizja Message-ID (to samo ID, inny odcisk, wiersz ma już
     * położenie) zapisuje wiadomość pod kluczem pochodnym `collisionId`.
     */
    async storeMessage(
        conn: mysql.PoolConnection | undefined,
        message: SyncedMessage,
        location: SyncedLocation,
        collisionId: (messageId: string) => string,
    ): Promise<StoreResult> {
        let current = message;
        let collision = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            const [row] = (await ToolsDb.getQueryCallbackAsync(
                `SELECT im.Id, im.ContentHash, im.SyncStatus,
                    (SELECT COUNT(*) FROM MailboxMessages mm WHERE mm.IncomingMailId = im.Id) AS Locations
                 FROM IncomingMails im WHERE im.MessageId = ?${conn ? ' FOR UPDATE' : ''}`,
                conn,
                [current.messageId],
            )) as any[];
            if (row && Number(row.Locations) > 0 && row.ContentHash && row.ContentHash !== current.contentHash && !collision) {
                collision = true;
                current = { ...current, messageId: collisionId(current.messageId) };
                continue;
            }
            let id: number;
            if (row) {
                id = row.Id;
                await this.fillExisting(conn, id, current, row.SyncStatus === 'PARTIAL');
            } else {
                try {
                    id = await this.insert(conn, current);
                } catch (error: any) {
                    if (error?.code === 'ER_DUP_ENTRY' && attempt < 2) continue;
                    throw error;
                }
            }
            await ToolsDb.getQueryCallbackAsync(
                `INSERT IGNORE INTO MailboxMessages (MailboxId, Folder, Direction, UidValidity, Uid, IncomingMailId, InternalDate)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                conn,
                [location.mailboxId, location.folder, location.direction, location.uidValidity, location.uid, id, sqlDate(location.internalDate)],
            );
            return { incomingMailId: id, messageId: current.messageId, collision };
        }
        throw new Error('Nie udało się zapisać wiadomości (powtarzający się konflikt klucza).');
    }

    private async insert(conn: mysql.PoolConnection | undefined, m: SyncedMessage): Promise<number> {
        const result = (await ToolsDb.getQueryCallbackAsync(
            `INSERT INTO IncomingMails (MessageId, Account, Subject, Body, \`From\`, \`To\`, Date, Cc, InReplyTo, ReferencesHeader, ThreadKey, Html, Size,
                Attachments, ContentHash, SyncStatus, BodyTruncated)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            conn,
            [m.messageId, m.account, m.subject, m.body, m.from, m.to, sqlDate(m.date), m.cc, m.inReplyTo, m.referencesHeader, m.threadKey, m.html, m.size,
                m.attachments, m.contentHash, m.status, m.bodyTruncated ? 1 : 0],
        )) as any;
        return result.insertId;
    }

    private async fillExisting(conn: mysql.PoolConnection | undefined, id: number, m: SyncedMessage, ownPartial: boolean): Promise<void> {
        const values: Record<(typeof FILL_IF_NULL)[number], unknown> = {
            Cc: m.cc, InReplyTo: m.inReplyTo, ReferencesHeader: m.referencesHeader, ThreadKey: m.threadKey, Html: m.html, Size: m.size,
            Attachments: m.attachments, ContentHash: m.contentHash,
        };
        // Wiersz PARTIAL jest nasz (z samej koperty): treść z ponownego pobrania zastępuje pustą.
        const overwrite = ownPartial && m.status === 'COMPLETE';
        const fill = FILL_IF_NULL.filter((c) => !(overwrite && (c === 'Html' || c === 'Attachments')));
        const sets = fill.map((c) => `${c} = COALESCE(${c}, ?)`);
        const params: unknown[] = fill.map((c) => values[c]);
        if (overwrite) {
            sets.push('Subject = ?', 'Body = ?', '`From` = ?', '`To` = ?', 'Html = ?', 'Attachments = ?', 'BodyTruncated = ?', "SyncStatus = 'COMPLETE'");
            params.push(m.subject, m.body, m.from, m.to, m.html, m.attachments, m.bodyTruncated ? 1 : 0);
        }
        await ToolsDb.getQueryCallbackAsync(`UPDATE IncomingMails SET ${sets.join(', ')} WHERE Id = ?`, conn, [...params, id]);
    }
}
