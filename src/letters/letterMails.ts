import mysql from 'mysql2/promise';

/** Jedyne miejsce, które zapisuje i rozumie powiązania pism z mailami (tabela Letters_Mails). */

/** CARRIES: mail niesie pismo. ABOUT: mail dotyczy pisma. */
export type LetterMailRole = 'CARRIES' | 'ABOUT';
/** THREAD: mail jest w tej samej rozmowie co powiązany. Liczone przy odczycie, nigdy nie zapisywane. */
export type LetterMailReason = LetterMailRole | 'THREAD';
export type MailLetter = { id: number; number: string | null; role: LetterMailReason };

// Argumenty fragmentów SQL to wyłącznie aliasy i nazwy kolumn w kodzie repozytoriów.
export const threadOf = (mail: string) => `COALESCE(${mail}.ThreadKey,${mail}.MessageId)`;

/** Koperta: pierwszy mail niosący pismo. Z niego bierze się data w wierszu pisma i dowód wysłania. */
export const envelopeOf = (letterId: string) =>
    `(SELECT env.IncomingMailId FROM Letters_Mails env WHERE env.LetterId=${letterId} AND env.Role='CARRIES' ORDER BY env.Id LIMIT 1)`;

/** Pisma powiązane z mailem wprost, jako treść FROM ... WHERE; `l` to alias pisma. */
export const lettersOfMail = (l: string, mailId: string, role?: LetterMailRole) =>
    `Letters_Mails ${l}Link JOIN Letters ${l} ON ${l}.Id=${l}Link.LetterId WHERE ${l}Link.IncomingMailId=${mailId}${role ? ` AND ${l}Link.Role='${role}'` : ''}`;

/**
 * Powiązania zapisane, z kluczem rozmowy maila: każda wiadomość rozmowy dziedziczy je przez `mailLetters`.
 * DISTINCT niczego nie usuwa (para jest jedna), ale każe bazie policzyć ten zbiór raz, a nie dla każdego maila od nowa.
 */
export const threadLinksSql = `SELECT DISTINCT ${threadOf('src')} threadKey,k.IncomingMailId mailId,k.LetterId letterId,k.Role role
    FROM Letters_Mails k JOIN IncomingMails src ON src.Id=k.IncomingMailId`;

const STRENGTH: LetterMailReason[] = ['CARRIES', 'ABOUT', 'THREAD'];

/** Pisma maila z powiązań całej rozmowy: raz każde, z najmocniejszym powodem. */
export function mailLetters(mailId: number, links: { id: number; number: string | null; mailId: number; role: LetterMailRole }[]): MailLetter[] {
    const found = new Map<number, MailLetter>();
    for (const link of links) {
        const role = link.mailId === mailId ? link.role : 'THREAD';
        const known = found.get(link.id);
        if (!known || STRENGTH.indexOf(role) < STRENGTH.indexOf(known.role)) found.set(link.id, { id: link.id, number: link.number, role });
    }
    return [...found.values()].sort((a, b) => STRENGTH.indexOf(a.role) - STRENGTH.indexOf(b.role) || a.id - b.id);
}

/**
 * Stare pola jako lustro: pozwalają cofnąć wydanie serwera i czyta je jeszcze skill rejestracji pism.
 * Indeksy wskazane wprost: w małej tabeli baza czytałaby (i blokowała) wszystkie wiersze.
 * shortcut: do usunięcia razem z kolumnami, gdy wydanie się przyjmie; kod PS ich nie czyta.
 */
async function mirror(conn: mysql.PoolConnection, letterId: number, mailId: number) {
    await conn.query(`UPDATE Letters SET IncomingMailId=(SELECT k.IncomingMailId FROM Letters_Mails k FORCE INDEX (uq_letter_mail)
        WHERE k.LetterId=? AND k.Role='CARRIES' ORDER BY k.Id LIMIT 1) WHERE Id=?`, [letterId, letterId]);
    await conn.query(`UPDATE IncomingMails SET RegardingLetterId=(SELECT k.LetterId FROM Letters_Mails k FORCE INDEX (idx_letter_mail_mail)
        WHERE k.IncomingMailId=? AND k.Role='ABOUT' ORDER BY k.Id LIMIT 1) WHERE Id=?`, [mailId, mailId]);
}

/** Zawsze pismo, potem mail: ta sama kolejność wszędzie, więc równoczesne zapisy czekają na siebie, zamiast się zakleszczać. */
async function lockPair(conn: mysql.PoolConnection, letterId: number, mailId: number) {
    const [letters] = await conn.query<mysql.RowDataPacket[]>('SELECT Id FROM Letters WHERE Id=? FOR UPDATE', [letterId]);
    if (letters.length === 0) return false;
    await conn.query('SELECT Id FROM IncomingMails WHERE Id=? FOR UPDATE', [mailId]);
    return true;
}

/** „Niesie” zastępuje „dotyczy”, nigdy odwrotnie: osłabić powiązanie można tylko przez odpięcie. Usunięte pismo pomija. */
export async function linkLetterMail(conn: mysql.PoolConnection, letterId: number, mailId: number, role: LetterMailRole, person: number | null) {
    if (!await lockPair(conn, letterId, mailId)) return;
    const insert = () => conn.query(`INSERT INTO Letters_Mails (LetterId,IncomingMailId,Role,CreatedBy) VALUES (?,?,?,?)
        ON DUPLICATE KEY UPDATE Id=Id`, [letterId, mailId, role, person]);
    await insert();
    // Odczyt po INSERT: blokuje jeden istniejący wiersz, a nie sąsiednie, na które czekałyby cudze zapisy.
    const [saved] = await conn.query<mysql.RowDataPacket[]>('SELECT Id,Role role FROM Letters_Mails WHERE LetterId=? AND IncomingMailId=? FOR UPDATE', [letterId, mailId]);
    if (role === 'CARRIES' && saved[0]?.role === 'ABOUT') {
        // Awans dostaje nowy numer wiersza: nie może wyprzedzić maila, który już jest kopertą.
        await conn.query('DELETE FROM Letters_Mails WHERE Id=?', [saved[0].Id]);
        await insert();
        return mirror(conn, letterId, mailId);
    }
    // Lustro bez przeliczania: nowe powiązanie jest pierwsze tylko wtedy, gdy pole było puste.
    if (saved[0]?.role === 'CARRIES') await conn.query('UPDATE Letters SET IncomingMailId=COALESCE(IncomingMailId,?) WHERE Id=?', [mailId, letterId]);
    else await conn.query('UPDATE IncomingMails SET RegardingLetterId=COALESCE(RegardingLetterId,?) WHERE Id=?', [letterId, mailId]);
}

export async function unlinkLetterMail(conn: mysql.PoolConnection, letterId: number, mailId: number) {
    await lockPair(conn, letterId, mailId);
    const [result] = await conn.query<mysql.ResultSetHeader>('DELETE FROM Letters_Mails WHERE LetterId=? AND IncomingMailId=?', [letterId, mailId]);
    await mirror(conn, letterId, mailId);
    return result.affectedRows === 1;
}

/** Maile niosące pismo, od koperty. */
export async function mailsOfLetter(conn: Pick<mysql.Pool, 'query'>, letterId: number) {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT IncomingMailId id FROM Letters_Mails WHERE LetterId=? AND Role='CARRIES' ORDER BY Letters_Mails.Id", [letterId]); // samo Id to tutaj numer maila
    return rows.map(row => Number(row.id));
}
