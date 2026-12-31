import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

/** Wspólna transakcja z zapisem wiadomości lub przejęciem zlecenia. */
export async function setThreadPrivacy(conn: PoolConnection, key: string, value: boolean, person: number) {
    const pending = [key];
    const visited = new Set<string>();
    while (pending.length) {
        const current = pending.pop()!;
        if (visited.has(current)) continue;
        visited.add(current);
        await saveDecision(conn, current, value, person);
        if (!value) continue;

        // Jednorazowo obejmujemy także przekazania. Ich późniejsze decyzje są niezależne.
        // Blokada źródeł i zleceń szereguje tę operację z przejęciem przed SMTP.
        const [sources] = await conn.query<RowDataPacket[]>(
            `SELECT Id FROM IncomingMails WHERE ThreadKey=? FOR UPDATE`, [current]);
        const [legacy] = await conn.query<RowDataPacket[]>(
            'SELECT Id FROM IncomingMails WHERE MessageId=? AND ThreadKey IS NULL FOR UPDATE', [current]);
        const ids = [...sources, ...legacy].map(row => row.Id);
        if (!ids.length) continue;
        const [rows] = await conn.query<RowDataPacket[]>(
            `SELECT d.Id, d.State, COALESCE(a.ThreadKey,a.MessageId,d.MessageId) attemptKey,
                    COALESCE(m.ThreadKey,m.MessageId) copyKey
             FROM MailDispatches d LEFT JOIN MailDispatchAttempts a ON a.DispatchId=d.Id
             LEFT JOIN IncomingMails m ON m.Id=d.IncomingMailId
             WHERE d.SourceMailId IN (?) AND d.Kind='FORWARD' FOR UPDATE`, [ids]);
        const drafts = rows.filter(row => row.State === 'DRAFT').map(row => row.Id);
        if (drafts.length) await conn.query(
            `UPDATE MailDispatches SET Confidential=1,PrivacyChangedBy=?,PrivacyChangedAt=UTC_TIMESTAMP(3),
             Version=Version+1 WHERE Id IN (?) AND State='DRAFT' AND Confidential=0`, [person, drafts]);
        for (const row of rows) {
            if (row.attemptKey) pending.push(row.attemptKey);
            if (row.copyKey) pending.push(row.copyKey);
        }
    }
}

async function saveDecision(conn: PoolConnection, key: string, value: boolean, person: number) {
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

/** Stary proces mógł zapisać próbę już po migracji 015. Naprawiamy tylko brakujące
 * klucze pod blokadą, także kiedy odpowiedź wyprzedza kopię z Wysłanych. */
export async function attemptThreads(conn: PoolConnection, ids: string[]) {
    const read = async () => (await conn.query<RowDataPacket[]>(
        'SELECT MessageId, ThreadKey FROM MailDispatchAttempts WHERE MessageId IN (?) FOR UPDATE', [ids]))[0];
    const rows = await read();
    const missing = rows.filter(row => row.ThreadKey == null).map(row => row.MessageId);
    if (!missing.length) return rows;
    await conn.query(
        `UPDATE MailDispatchAttempts a JOIN MailDispatches d ON d.Id=a.DispatchId
         LEFT JOIN IncomingMails m ON m.MessageId=a.MessageId
         LEFT JOIN IncomingMails s ON s.Id=d.SourceMailId AND d.Kind IN ('REPLY','REPLY_ALL')
         SET a.ThreadKey=COALESCE(m.ThreadKey,m.MessageId,s.ThreadKey,s.MessageId,a.MessageId)
         WHERE a.MessageId IN (?) AND a.ThreadKey IS NULL`, [missing]);
    return read();
}
