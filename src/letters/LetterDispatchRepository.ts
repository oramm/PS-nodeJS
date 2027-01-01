import { MailReader, privateDispatch, visible } from '../mailboxes/mailPrivacy';
import mysql from 'mysql2/promise';
import Setup from '../setup/Setup';
import ToolsDb from '../tools/ToolsDb';
import { linkLetterMail } from './letterMails';

/** Operacje na piśmie pod blokadą w transakcji kontrolera. */
export default class LetterDispatchRepository {
    static async dispatchState(conn: mysql.PoolConnection, letterId: number, deleting = false, user?: MailReader) {
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
            `SELECT IF(${deleting ? visible(user, privateDispatch('d')) : '1'},
                IF(State='DRAFT' AND Attempt>0,'ATTEMPTED',State), 'PRIVATE') EffectiveState
             FROM MailDispatches d WHERE LetterId=? OR (? AND (RepliesToLetterId=? OR (RegardingLetterId=? AND State='DRAFT')))
             ORDER BY (EffectiveState='PRIVATE') DESC LIMIT 1`, [letterId, deleting, letterId, letterId]);
        return rows[0]?.EffectiveState as string | undefined;
    }

    async lockLetter(conn: mysql.PoolConnection, letterId: number) {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT Id, IsOur, Status, ProjectId, DATE_FORMAT(CreationDate, '%Y-%m-%d') AS CreationDay FROM Letters WHERE Id = ? FOR UPDATE`,
            conn,
            [letterId],
        )) as any[];
        return rows[0] as { Id: number; IsOur: number; Status: string; ProjectId: number | null; CreationDay: string } | undefined;
    }

    async markSent(conn: mysql.PoolConnection, letterId: number, mailId: number | null, day: string, editorId: number,
        comment = 'Potwierdzenie z Wysłanych, mail nr ' + mailId): Promise<void> {
        await conn.query(
            'UPDATE Letters SET Status = ?, RegistrationDate = ?, EditorId = ? WHERE Id = ? AND IsOur = 1',
            [Setup.OurLetterStatus.SENT, day, editorId, letterId],
        );
        if (mailId) await linkLetterMail(conn, letterId, mailId, 'CARRIES', editorId);
        await conn.query(
            `INSERT INTO LetterEvents (LetterId, EditorId, EventType, Comment)
             SELECT ?, ?, ?, ? FROM DUAL WHERE NOT EXISTS
                (SELECT 1 FROM LetterEvents WHERE LetterId = ? AND EventType = ? AND Comment = ?)`,
            [letterId, editorId, Setup.LetterEventType.SENT, comment, letterId, Setup.LetterEventType.SENT, comment],
        );
    }

    async markReplied(conn: mysql.PoolConnection, id: number, number: string) {
        await conn.query(
            `UPDATE Letters SET Status = ?, ResponseIKNumber = IF(TRIM(COALESCE(ResponseIKNumber,'')) = '', ?, ResponseIKNumber)
             WHERE Id = ? AND IsOur = 0`, [Setup.IncomingLetterStatus.REPLIED, number, id],
        );
    }
}
