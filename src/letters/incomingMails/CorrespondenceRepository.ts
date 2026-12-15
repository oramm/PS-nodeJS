import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { ProjectScope } from '../../types/sessionTypes';

export type CorrespondenceFolder = 'INBOX' | 'SENT' | 'ATTENTION';

export type ListCriteria = {
    folder: CorrespondenceFolder;
    mailboxId?: number;
    projectOurId?: string;
    contractId?: number;
    caseId?: number;
    searchText?: string;
    dateFrom?: string;
    dateTo?: string;
    toReview?: boolean;
};

export type MessageRow = {
    id: number;
    messageId: string;
    subject: string;
    from: string;
    to: string;
    cc: string | null;
    date: Date;
    inReplyTo: string | null;
    caseId: number | null;
    attachments: string | null;
    messagesInThread?: number;
    body?: string;
    html?: string | null;
};

export type MailboxRow = {
    mailboxId: number;
    address: string;
    projectId: number | null;
    projectOurId: string | null;
    contractId: number | null;
    projectDbId: number | null;
};

export type LocationRow = {
    incomingMailId: number;
    mailboxId: number;
    folder: string;
    direction: 'IN' | 'OUT';
    deletedAt: Date | null;
};

export type SyncStateSummary = { mailboxId: number; lastRunAt: Date | null; lastError: string | null };

export type AttachmentTarget = {
    mailboxId: number;
    code: string;
    address: string;
    passwordVersion: number;
    folder: string;
    uidValidity: string;
    uid: number;
};

export type SentCandidateRow = {
    id: number;
    number: string;
    creationDay: string;
    status: string;
    incomingMailId: number | null;
    entityEmails: string[];
};

const FOLDER_DIRECTION: Record<CorrespondenceFolder, 'IN' | 'OUT'> = { INBOX: 'IN', SENT: 'OUT', ATTENTION: 'IN' };

/** `%`, `_` i `\` w szukanej frazie są zwykłymi znakami. */
export const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

const THREAD = 'COALESCE(im.ThreadKey, im.MessageId)';

const MESSAGE_COLUMNS = `im.Id AS id, im.MessageId AS messageId, im.Subject AS subject, im.\`From\` AS \`from\`, im.\`To\` AS \`to\`, im.Cc AS cc,
    im.Date AS date, im.InReplyTo AS inReplyTo, im.CaseId AS caseId, im.Attachments AS attachments`;

/** SQL odczytu korespondencji i przypisań. Bez logiki biznesowej: reguły widoczności składa Controller z `readableIds` i zakresu. */
export default class CorrespondenceRepository {
    /** Pisma widoczne dla zakresu projektów (rola zakresowa) jako fragment SQL; bez zakresu - wszystkie. */
    private letterScope(scope: ProjectScope | undefined, alias = 'l'): string {
        if (!scope) return '1';
        if (!scope.projectOurIds.length) return '0';
        return mysql.format(
            `EXISTS (SELECT 1 FROM Letters_Cases lc JOIN Cases ca ON ca.Id = lc.CaseId JOIN Milestones m ON m.Id = ca.MilestoneId
                JOIN Contracts c ON c.Id = m.ContractId WHERE lc.LetterId = ${alias}.Id AND c.ProjectOurId IN (?))`,
            [scope.projectOurIds],
        );
    }

    /** Warunek: wiadomość ma położenie w czytelnej skrzynce (i spełnia filtry skrzynki oraz folderu). */
    private locationExists(readableIds: number[], c?: Partial<ListCriteria>, hideDeleted = true): string {
        const where = ['mm.IncomingMailId = im.Id', mysql.format('mm.MailboxId IN (?)', [readableIds])];
        if (c?.folder) where.push(mysql.format('mm.Direction = ?', [FOLDER_DIRECTION[c.folder]]));
        if (c?.mailboxId) where.push(mysql.format('mm.MailboxId = ?', [c.mailboxId]));
        if (c?.projectOurId) where.push(mysql.format('COALESCE(p.OurId, k.ProjectOurId) = ?', [c.projectOurId]));
        if (c?.contractId)
            where.push(
                mysql.format(
                    `(mb.ContractId = ? OR mb.ProjectId = (SELECT pr.Id FROM Contracts ck JOIN Projects pr ON pr.OurId = ck.ProjectOurId WHERE ck.Id = ?))`,
                    [c.contractId, c.contractId],
                ),
            );
        // Wątek znika z listy, gdy wszystkie jego położenia usunięto z serwera i nie ma pisma.
        if (hideDeleted) where.push('(mm.DeletedAt IS NULL OR EXISTS (SELECT 1 FROM Letters hl WHERE hl.IncomingMailId = im.Id))');
        return `EXISTS (SELECT 1 FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId LEFT JOIN Projects p ON p.Id = mb.ProjectId
            LEFT JOIN Contracts k ON k.Id = mb.ContractId WHERE ${where.join(' AND ')})`;
    }

    private criteriaSql(c: ListCriteria, readableIds: number[]): string {
        const parts = [this.locationExists(readableIds, c)];
        if (c.folder === 'ATTENTION')
            parts.push('im.Date >= (UTC_TIMESTAMP() - INTERVAL 30 DAY)', 'im.CaseId IS NULL', 'NOT EXISTS (SELECT 1 FROM Letters al WHERE al.IncomingMailId = im.Id)');
        if (c.caseId)
            parts.push(
                mysql.format(
                    `(im.CaseId = ? OR EXISTS (SELECT 1 FROM Letters cl JOIN Letters_Cases clc ON clc.LetterId = cl.Id WHERE cl.IncomingMailId = im.Id AND clc.CaseId = ?))`,
                    [c.caseId, c.caseId],
                ),
            );
        if (c.dateFrom) parts.push(mysql.format('im.Date >= ?', [c.dateFrom]));
        if (c.dateTo) parts.push(mysql.format('im.Date < (? + INTERVAL 1 DAY)', [c.dateTo]));
        if (c.searchText) {
            const like = `%${escapeLike(c.searchText)}%`;
            // shortcut: LIKE po pełnej tabeli; przejść na FULLTEXT + LIKE dla numerów, gdy >50 tys. wierszy albo p95 > 1 s
            parts.push(
                mysql.format(
                    `(im.Subject LIKE ? OR im.Body LIKE ? OR im.\`From\` LIKE ? OR im.\`To\` LIKE ? OR im.Cc LIKE ? OR im.Attachments LIKE ?
                    OR EXISTS (SELECT 1 FROM Letters sl WHERE sl.IncomingMailId = im.Id AND sl.Number LIKE ?)
                    OR EXISTS (SELECT 1 FROM Cases sc WHERE sc.Id = im.CaseId AND (sc.Name LIKE ? OR CAST(sc.Number AS CHAR) LIKE ?))
                    OR EXISTS (SELECT 1 FROM Letters tl JOIN Letters_Cases tlc ON tlc.LetterId = tl.Id JOIN Cases tc ON tc.Id = tlc.CaseId
                        WHERE tl.IncomingMailId = im.Id AND (tc.Name LIKE ? OR CAST(tc.Number AS CHAR) LIKE ?)))`,
                    Array(11).fill(like),
                ),
            );
        }
        return parts.join(' AND ');
    }

    /** Najnowsza wiadomość każdego wątku spełniająca kryteria (grupy kryteriów łączone przez OR, ograniczenie do czytelnych skrzynek poza grupą). */
    async listThreads(groups: ListCriteria[], readableIds: number[], limit: number): Promise<MessageRow[]> {
        if (!readableIds.length || !groups.length) return [];
        const or = groups.map((g) => `(${this.criteriaSql(g, readableIds)})`).join(' OR ');
        const sql = `SELECT t.* FROM (
            SELECT ${MESSAGE_COLUMNS},
                ROW_NUMBER() OVER (PARTITION BY ${THREAD} ORDER BY im.Date DESC, im.Id DESC) AS rn,
                COUNT(*) OVER (PARTITION BY ${THREAD}) AS messagesInThread
            FROM IncomingMails im
            WHERE (${or}) AND ${this.locationExists(readableIds, undefined, false)}
        ) t WHERE t.rn = 1 ORDER BY t.date DESC, t.id DESC LIMIT ?`;
        return this.mapMessages((await ToolsDb.getQueryCallbackAsync(mysql.format(sql, [limit]))) as any[]);
    }

    /** Wiadomości wątku, do którego należy `id`, tylko te z położeniem w czytelnej skrzynce; rosnąco po dacie. */
    async threadMessages(id: number, readableIds: number[]): Promise<MessageRow[]> {
        if (!readableIds.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${MESSAGE_COLUMNS}, im.Body AS body, im.Html AS html FROM IncomingMails im
             WHERE ${THREAD} = (SELECT COALESCE(x.ThreadKey, x.MessageId) FROM IncomingMails x WHERE x.Id = ?)
               AND ${this.locationExists(readableIds, undefined, false)}
             ORDER BY im.Date ASC, im.Id ASC`,
            undefined,
            [id],
        )) as any[];
        return this.mapMessages(rows);
    }

    /** Pojedyncza wiadomość, o ile ma położenie w czytelnej skrzynce. */
    async visibleMessage(id: number, readableIds: number[]): Promise<MessageRow | undefined> {
        if (!readableIds.length) return undefined;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${MESSAGE_COLUMNS} FROM IncomingMails im WHERE im.Id = ? AND ${this.locationExists(readableIds, undefined, false)}`,
            undefined,
            [id],
        )) as any[];
        return this.mapMessages(rows)[0];
    }

    private mapMessages(rows: any[]): MessageRow[] {
        return rows.map((r) => ({ ...r, messagesInThread: r.messagesInThread === undefined ? undefined : Number(r.messagesInThread) }));
    }

    async locations(ids: number[], readableIds: number[]): Promise<LocationRow[]> {
        if (!ids.length || !readableIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT IncomingMailId AS incomingMailId, MailboxId AS mailboxId, Folder AS folder, Direction AS direction, DeletedAt AS deletedAt
             FROM MailboxMessages WHERE IncomingMailId IN (?) AND MailboxId IN (?) ORDER BY DeletedAt IS NOT NULL, Id`,
            undefined,
            [ids, readableIds],
        )) as LocationRow[];
    }

    async mailboxes(ids: number[]): Promise<MailboxRow[]> {
        if (!ids.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Address AS address, mb.ProjectId AS projectId, mb.ContractId AS contractId,
                COALESCE(p.OurId, k.ProjectOurId) AS projectOurId, COALESCE(mb.ProjectId, pk.Id) AS projectDbId
             FROM Mailboxes mb LEFT JOIN Projects p ON p.Id = mb.ProjectId LEFT JOIN Contracts k ON k.Id = mb.ContractId
             LEFT JOIN Projects pk ON pk.OurId = k.ProjectOurId WHERE mb.Id IN (?)`,
            undefined,
            [ids],
        )) as MailboxRow[];
    }

    async syncStates(mailboxIds: number[]): Promise<SyncStateSummary[]> {
        if (!mailboxIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT MailboxId AS mailboxId, MIN(LastRunAt) AS lastRunAt, MAX(LastError) AS lastError FROM MailboxSyncStates WHERE MailboxId IN (?) GROUP BY MailboxId`,
            undefined,
            [mailboxIds],
        )) as SyncStateSummary[];
    }

    async letters(ids: number[], scope: ProjectScope | undefined): Promise<{ id: number; number: string; incomingMailId: number }[]> {
        if (!ids.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id AS id, l.Number AS number, l.IncomingMailId AS incomingMailId FROM Letters l
             WHERE l.IncomingMailId IN (?) AND ${this.letterScope(scope)} ORDER BY l.Id`,
            undefined,
            [ids],
        )) as any[];
    }

    /** Sprawy z etykietą jak w innych trasach (typ, numer, nazwa); tylko z zakresu projektów, jeśli rola go ma. */
    async cases(ids: number[], scope: ProjectScope | undefined) {
        if (!ids.length) return [];
        const scoped = scope
            ? scope.projectOurIds.length
                ? mysql.format('AND c.ProjectOurId IN (?)', [scope.projectOurIds])
                : 'AND 0'
            : '';
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT ca.Id AS id, ca.Name AS name, ca.Number AS number, ca.SubCaseNumber AS subCaseNumber, par.Number AS parentNumber,
                ct.Name AS typeName, ct.FolderNumber AS folderNumber, ct.IsUniquePerMilestone AS isUnique
             FROM Cases ca JOIN CaseTypes ct ON ct.Id = ca.TypeId JOIN Milestones m ON m.Id = ca.MilestoneId JOIN Contracts c ON c.Id = m.ContractId
             LEFT JOIN Cases par ON par.Id = ca.ParentCaseId WHERE ca.Id IN (?) ${scoped}`,
            undefined,
            [ids],
        )) as any[];
    }

    /** Pisma wiadomości dla szczegółów: id wiadomości -> sprawy pism nie są potrzebne, tylko numery. */
    async caseIdsOfLetters(letterIds: number[]): Promise<{ letterId: number; caseId: number }[]> {
        if (!letterIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync('SELECT LetterId AS letterId, CaseId AS caseId FROM Letters_Cases WHERE LetterId IN (?)', undefined, [letterIds])) as any[];
    }

    /** Kandydaci dla `matchSentLetter`: nasze pisma projektu skrzynki z ostatnich 60 dni przed datą maila. */
    async sentCandidates(projectDbId: number, mailDay: string, conn?: mysql.PoolConnection): Promise<SentCandidateRow[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id AS id, l.Number AS number, DATE_FORMAT(l.CreationDate, '%Y-%m-%d') AS creationDay, l.Status AS status, l.IncomingMailId AS incomingMailId,
                GROUP_CONCAT(DISTINCT NULLIF(TRIM(e.Email), '') SEPARATOR ';') AS emails
             FROM Letters l LEFT JOIN Letters_Entities le ON le.LetterId = l.Id AND le.LetterRole = 'MAIN' LEFT JOIN Entities e ON e.Id = le.EntityId
             WHERE l.IsOur = 1 AND l.ProjectId = ? AND l.CreationDate >= (? - INTERVAL 60 DAY) GROUP BY l.Id`,
            conn,
            [projectDbId, mailDay],
        )) as any[];
        return rows.map((r) => ({
            id: r.id,
            number: String(r.number ?? ''),
            creationDay: r.creationDay,
            status: r.status ?? '',
            incomingMailId: r.incomingMailId ?? null,
            entityEmails: String(r.emails ?? '').split(/[;,\s]+/).filter((e) => e.includes('@')),
        }));
    }

    /** Położenie nieusunięte w czytelnej skrzynce, z danymi do zalogowania na serwer poczty. */
    async attachmentTarget(id: number, readableIds: number[]): Promise<AttachmentTarget | undefined> {
        if (!readableIds.length) return undefined;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Code AS code, mb.Address AS address, mb.PasswordVersion AS passwordVersion, mm.Folder AS folder,
                mm.UidValidity AS uidValidity, mm.Uid AS uid
             FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId
             WHERE mm.IncomingMailId = ? AND mm.MailboxId IN (?) AND mm.DeletedAt IS NULL AND mb.StatusCode = 'ACTIVE' AND mb.PasswordVersion IS NOT NULL
             ORDER BY mm.Id LIMIT 1`,
            undefined,
            [id, readableIds],
        )) as any[];
        return rows[0] && { ...rows[0], uidValidity: String(rows[0].uidValidity), uid: Number(rows[0].uid) };
    }

    async attachmentsJson(id: number): Promise<string | null> {
        const rows = (await ToolsDb.getQueryCallbackAsync('SELECT Attachments FROM IncomingMails WHERE Id = ?', undefined, [id])) as any[];
        return rows[0]?.Attachments ?? null;
    }

    async setCase(id: number, caseId: number | null): Promise<void> {
        await ToolsDb.getQueryCallbackAsync('UPDATE IncomingMails SET CaseId = ? WHERE Id = ?', undefined, [caseId, id]);
    }

    /** Powiązanie pisma z mailem: tylko pismo bez maila (albo już z tym mailem); 0 wierszy = pismo ma inny mail. */
    async linkLetter(letterId: number, mailId: number): Promise<boolean> {
        const result = (await ToolsDb.getQueryCallbackAsync(
            'UPDATE Letters SET IncomingMailId = ? WHERE Id = ? AND (IncomingMailId IS NULL OR IncomingMailId = ?)',
            undefined,
            [mailId, letterId, mailId],
        )) as any;
        return result.affectedRows === 1;
    }

    async unlinkLetter(letterId: number, mailId: number): Promise<boolean> {
        const result = (await ToolsDb.getQueryCallbackAsync('UPDATE Letters SET IncomingMailId = NULL WHERE Id = ? AND IncomingMailId = ?', undefined, [letterId, mailId])) as any;
        return result.affectedRows === 1;
    }

    async letterIncomingMailId(letterId: number): Promise<number | null | undefined> {
        const rows = (await ToolsDb.getQueryCallbackAsync('SELECT IncomingMailId FROM Letters WHERE Id = ?', undefined, [letterId])) as any[];
        return rows[0] ? rows[0].IncomingMailId ?? null : undefined;
    }

    /** Czy mail ma jakiekolwiek położenie i czy któreś jest w czytelnej skrzynce (do uprawnień tras pism). */
    async mailHasLocations(id: number): Promise<boolean> {
        const rows = (await ToolsDb.getQueryCallbackAsync('SELECT 1 FROM MailboxMessages WHERE IncomingMailId = ? LIMIT 1', undefined, [id])) as any[];
        return rows.length > 0;
    }

    async mailReadable(id: number, readableIds: number[]): Promise<boolean> {
        return !!(await this.visibleMessage(id, readableIds));
    }

    // ---- confirmSent: wywoływane w jednej transakcji z Controllera

    async lockLetter(conn: mysql.PoolConnection, letterId: number) {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT Id, IsOur, Status, IncomingMailId, ProjectId, DATE_FORMAT(CreationDate, '%Y-%m-%d') AS CreationDay FROM Letters WHERE Id = ? FOR UPDATE`,
            conn,
            [letterId],
        )) as any[];
        return rows[0] as { Id: number; IsOur: number; Status: string; IncomingMailId: number | null; ProjectId: number | null; CreationDay: string } | undefined;
    }

    async markLetterSent(conn: mysql.PoolConnection, letterId: number, mailId: number, registrationDay: string, editorId: number): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            `UPDATE Letters SET Status = 'Wysłany', RegistrationDate = ?, IncomingMailId = ?, EditorId = ? WHERE Id = ?`,
            conn,
            [registrationDay, mailId, editorId, letterId],
        );
    }

    async visibleOutLocation(conn: mysql.PoolConnection, mailId: number, readableIds: number[]): Promise<MailboxRow | undefined> {
        if (!readableIds.length) return undefined;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Address AS address, mb.ProjectId AS projectId, mb.ContractId AS contractId,
                COALESCE(p.OurId, k.ProjectOurId) AS projectOurId, COALESCE(mb.ProjectId, pk.Id) AS projectDbId
             FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId LEFT JOIN Projects p ON p.Id = mb.ProjectId
             LEFT JOIN Contracts k ON k.Id = mb.ContractId LEFT JOIN Projects pk ON pk.OurId = k.ProjectOurId
             WHERE mm.IncomingMailId = ? AND mm.Direction = 'OUT' AND mm.DeletedAt IS NULL AND mm.MailboxId IN (?) LIMIT 1`,
            conn,
            [mailId, readableIds],
        )) as any[];
        return rows[0];
    }

    async mailForMatch(mailId: number, conn?: mysql.PoolConnection) {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT Id AS id, Date AS date, Subject AS subject, `To` AS `to`, Cc AS cc, Attachments AS attachments FROM IncomingMails WHERE Id = ?',
            conn,
            [mailId],
        )) as any[];
        return rows[0] as { id: number; date: Date; subject: string; to: string; cc: string | null; attachments: string | null } | undefined;
    }
}
