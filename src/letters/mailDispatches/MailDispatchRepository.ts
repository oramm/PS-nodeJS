import mysql from 'mysql2/promise';
import BaseRepository from '../../repositories/BaseRepository';
import ToolsDb from '../../tools/ToolsDb';
import { Box, Dispatch, Draft, Letter, Location } from './dispatchDraft';

export type Conn = mysql.PoolConnection;
const json = ['toAddresses','ccAddresses','warnings','attachments','acceptedRecipients','rejectedRecipients'];
function columns(d: Draft) {
    return { Kind: d.kind, MailboxId: d.mailboxId, LetterId: d.letterId, RepliesToLetterId: d.repliesToLetterId, SourceMailId: d.sourceMailId,
        FromName: d.fromName, FromAddress: d.fromAddress, ToAddresses: JSON.stringify(d.to), CcAddresses: JSON.stringify(d.cc),
        Subject: d.subject, BodyText: d.bodyText, Footer: d.footer, InReplyTo: d.inReplyTo, ReferencesHeader: d.referencesHeader,
        Attachments: JSON.stringify(d.attachments), PdfOlderAck: d.pdfOlderAck, Warnings: JSON.stringify(d.warnings) };
}
const contracts = `SELECT m.ContractId FROM Letters_Cases lc JOIN Cases c ON c.Id=lc.CaseId
    JOIN Milestones m ON m.Id=c.MilestoneId WHERE lc.LetterId=l.Id`;

export default class MailDispatchRepository extends BaseRepository<Dispatch> {
    constructor() { super('MailDispatches'); }

    protected mapRowToModel(row: any): Dispatch {
        const d: any = {};
        for (const [k,v] of Object.entries(row)) {
            const field = k[0].toLowerCase() + k.slice(1);
            d[field === 'toAddresses' ? 'to' : field === 'ccAddresses' ? 'cc' : field] =
                json.includes(field) ? JSON.parse(String(v ?? '[]')) : v;
        }
        return d;
    }

    async find(filter: { id?: number; letterId?: number; ids?: number[] }, conn?: Conn, lock = false) {
        const { id, letterId, ids } = filter;
        if (!id && !letterId && !ids?.length) return [];
        const where = id ? 'Id=?' : letterId ? 'LetterId=?' : "MailboxId IN (?) AND (State <> 'SENT' OR CopyState <> 'OK')";
        const [rows] = await (conn ?? ToolsDb.pool).query<mysql.RowDataPacket[]>(
            `SELECT * FROM MailDispatches WHERE ${where} ORDER BY Id DESC ${lock ? 'FOR UPDATE' : ''}`, [id ?? letterId ?? ids]);
        return rows.map(row => this.mapRowToModel(row));
    }

    async boxes(ids: number[]) {
        if (!ids.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT b.Id id,b.Code code,b.Address address,b.PasswordVersion passwordVersion,b.ContractId contractId,
                p.Id projectId, COALESCE(NULLIF(p.Alias,''),p.OurId) project
             FROM Mailboxes b LEFT JOIN Contracts k ON k.Id=b.ContractId
             JOIN Projects p ON IF(b.ContractId IS NULL,p.Id=b.ProjectId,p.OurId=k.ProjectOurId)
             WHERE b.Id IN (?) AND b.StatusCode='ACTIVE' AND b.PasswordVersion IS NOT NULL
             AND (b.ProjectId IS NULL OR b.ProjectId=p.Id) ORDER BY b.ContractId DESC,b.Id`, undefined, [ids])) as Box[];
    }

    async letter(id: number, box: Box, conn?: Conn): Promise<Letter | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id,l.IsOur isOur,l.Number number,l.Description description,l.Status status,l.GdFolderId folder,
                l.GdDocumentId document,l.RelatedLetterNumber related,
                (SELECT SignedGdFileId FROM DocumentSignatures WHERE SourceType='LETTER' AND LetterId=l.Id ORDER BY Id DESC LIMIT 1) signed
             FROM Letters l WHERE l.Id=? AND l.ProjectId=? AND (? IS NULL OR ? IN (${contracts})) ${conn ? 'FOR UPDATE' : ''}`,
            conn,[id,box.projectId,box.contractId,box.contractId]);
        return (rows as Letter[])[0];
    }
    async recipients(id: number) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT le.LetterRole role, e.Email email FROM Letters_Entities le JOIN Entities e ON e.Id=le.EntityId
             WHERE le.LetterId=? AND e.Email IS NOT NULL AND e.Email<>''`, undefined, [id])) as {role:string;email:string}[];
    }
    async candidates(box: Box, related: string | null, source: number | null) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id,l.Number number FROM Letters l WHERE l.IsOur=0 AND l.ProjectId=?
             AND (l.Number=? OR l.IncomingMailId=?) AND (? IS NULL OR ? IN (${contracts}))`,
            undefined,[box.projectId,related,source,box.contractId,box.contractId])) as {id:number;number:string}[];
    }
    async locations(source: number, mailbox: number) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT IncomingMailId sourceMailId,MailboxId mailboxId,Folder folder,CAST(UidValidity AS CHAR) uidValidity,Uid uid
             FROM MailboxMessages WHERE IncomingMailId=? AND MailboxId=? AND DeletedAt IS NULL ORDER BY Id`,
            undefined,[source,mailbox])) as Location[];
    }
    async person(id: number) {
        const [row] = await ToolsDb.getQueryCallbackAsync("SELECT CONCAT_WS(' ',Name,Surname) person FROM Persons WHERE Id=?",undefined,[id]) as any[];
        return row?.person as string | undefined;
    }
    async insertDraft(d: Draft, editor: number) {
        const [result] = await ToolsDb.pool.query<mysql.ResultSetHeader>('INSERT INTO MailDispatches SET ?',
            [{...columns(d),CreatedBy:editor,UpdatedBy:editor}]);
        return result.insertId;
    }
    async updateDraft(d: Dispatch, editor: number, changed: boolean) {
        const [result] = await ToolsDb.pool.query<mysql.ResultSetHeader>(
            "UPDATE MailDispatches SET ?,Version=Version+1 WHERE Id=? AND State='DRAFT' AND Version=? AND Attempt=?",
            [{...columns(d), UpdatedBy:editor, ...(changed ? {MessageId:null, RawSha256:null, RawSize:null, DateHeader:null} : {})},d.id,d.version,d.attempt]);
        return result.affectedRows;
    }
    async removeDraft(d: Dispatch) {
        const [result] = await ToolsDb.pool.query<mysql.ResultSetHeader>(
            "DELETE FROM MailDispatches WHERE Id=? AND State='DRAFT' AND Version=? AND Attempt=0",[d.id,d.version]);
        return result.affectedRows;
    }
}
