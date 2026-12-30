import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

/** Wspólna transakcja z zapisem wiadomości lub przejęciem zlecenia. */
export async function setThreadPrivacy(conn: PoolConnection, key: string, value: boolean, person: number) {
    await conn.query(
        `INSERT INTO MailThreadPrivacy (ThreadKey,Confidential,ChangedBy,ChangedAt) VALUES (?,?,?,UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE Confidential=VALUES(Confidential),ChangedBy=VALUES(ChangedBy),ChangedAt=VALUES(ChangedAt)`,
        [key, value, person]);
}

/** Przenosimy decyzję razem z kluczem, nigdy nie nadpisujemy poufnej rozmowy jawną. */
export async function mergeThreads(conn: PoolConnection, keys: string[], target: string) {
    const old = [...new Set(keys.filter(key => key !== target))];
    if (!old.length) return;
    await conn.query('UPDATE IncomingMails SET ThreadKey=? WHERE ThreadKey IN (?) OR (ThreadKey IS NULL AND MessageId IN (?))', [target, old, old]);
    await conn.query('UPDATE MailDispatchAttempts SET ThreadKey=? WHERE ThreadKey IN (?)', [target, old]);
    await conn.query(
        `INSERT INTO MailThreadPrivacy (ThreadKey,Confidential,ChangedBy,ChangedAt)
         SELECT ?,1,ChangedBy,ChangedAt FROM MailThreadPrivacy WHERE ThreadKey IN (?) AND Confidential=1
         ORDER BY ChangedAt DESC LIMIT 1
         ON DUPLICATE KEY UPDATE ChangedBy=VALUES(ChangedBy),ChangedAt=VALUES(ChangedAt),Confidential=1`, [target, old]);
    await conn.query('DELETE FROM MailThreadPrivacy WHERE ThreadKey IN (?)', [old]);
}

export async function lockMailThread(conn: PoolConnection, id: number) {
    const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT COALESCE(ThreadKey,MessageId) threadKey FROM IncomingMails WHERE Id=? FOR UPDATE', [id]);
    if (!rows.length) throw new Error('Nie znaleziono wiadomości.');
    return rows[0].threadKey as string;
}
