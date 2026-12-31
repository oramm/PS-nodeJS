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

/** Powiązania zapisane, z kluczem rozmowy maila: każda wiadomość rozmowy dziedziczy je przez `mailLetters`. */
export const threadLinksSql = `SELECT ${threadOf('src')} threadKey,k.IncomingMailId mailId,k.LetterId letterId,k.Role role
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
 * shortcut: do usunięcia razem z kolumnami, gdy wydanie się przyjmie; kod PS ich nie czyta.
 */
async function mirror(conn: mysql.PoolConnection, letterId: number, mailId: number) {
    await conn.query(`UPDATE Letters SET IncomingMailId=${envelopeOf('Letters.Id')} WHERE Id=?`, [letterId]);
    await conn.query(`UPDATE IncomingMails SET RegardingLetterId=(SELECT k.LetterId FROM Letters_Mails k
        WHERE k.IncomingMailId=IncomingMails.Id AND k.Role='ABOUT' ORDER BY k.Id LIMIT 1) WHERE Id=?`, [mailId]);
}

/** „Niesie” zastępuje „dotyczy”, nigdy odwrotnie: osłabić powiązanie można tylko przez odpięcie. Usunięte pismo pomija. */
export async function linkLetterMail(conn: mysql.PoolConnection, letterId: number, mailId: number, role: LetterMailRole, person: number | null) {
    // Nowy numer wiersza: awans do „niesie” nie może wyprzedzić maila, który już jest kopertą.
    if (role === 'CARRIES') await conn.query("DELETE FROM Letters_Mails WHERE LetterId=? AND IncomingMailId=? AND Role='ABOUT'", [letterId, mailId]);
    await conn.query(`INSERT INTO Letters_Mails (LetterId,IncomingMailId,Role,CreatedBy) SELECT Id,?,?,? FROM Letters WHERE Id=?
        ON DUPLICATE KEY UPDATE Letters_Mails.Id=Letters_Mails.Id`, [mailId, role, person, letterId]);
    await mirror(conn, letterId, mailId);
}

export async function unlinkLetterMail(conn: mysql.PoolConnection, letterId: number, mailId: number) {
    const [result] = await conn.query<mysql.ResultSetHeader>('DELETE FROM Letters_Mails WHERE LetterId=? AND IncomingMailId=?', [letterId, mailId]);
    await mirror(conn, letterId, mailId);
    return result.affectedRows === 1;
}

/** Maile niosące pismo, od koperty. */
export async function mailsOfLetter(conn: Pick<mysql.Pool, 'query'>, letterId: number) {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT IncomingMailId id FROM Letters_Mails WHERE LetterId=? AND Role='CARRIES' ORDER BY Id", [letterId]);
    return rows.map(row => Number(row.id));
}
