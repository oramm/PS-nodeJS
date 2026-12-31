import { letterReference, MailReader, privateDispatch, privateMailId, visible } from '../../mailboxes/mailPrivacy';
import { attemptThreads, lockMailThread, setThreadPrivacy } from '../incomingMails/threadPrivacy';
import { caseLabel } from '../incomingMails/caseLabel';
import { STALLED_MINUTES, transition } from './dispatchRules';
import mysql from 'mysql2/promise';
import BaseRepository from '../../repositories/BaseRepository';
import ToolsDb from '../../tools/ToolsDb';
import { Box, Dispatch, Draft, Letter, Location } from './dispatchDraft';
import { letterListAccess } from '../letterListAccess';
import { envelopeOf, lettersOfMail, linkLetterMail } from '../letterMails';
import type { Actor } from './MailDispatchController';
import type { LetterSignature } from './signedLetter';
import { makeProjectScopeCondition } from '../../tools/ProjectScope';
import { Sender } from './dispatchComposer';

export type Conn = mysql.PoolConnection;
const json = ['toAddresses', 'ccAddresses', 'warnings', 'attachments', 'acceptedRecipients', 'rejectedRecipients'];
function columns(d: Draft) {
    return {
        Confidential: Number(!!d.confidential), PrivacyChangedBy: d.privacyChangedBy ?? null, PrivacyChangedAt: d.privacyChangedAt ?? null,
        CaseId: d.caseId ?? null, ContractId: d.contractId ?? null, RegardingLetterId: d.regardingLetterId ?? null,
        Kind: d.kind, MailboxId: d.mailboxId, LetterId: d.letterId, RepliesToLetterId: d.repliesToLetterId, SourceMailId: d.sourceMailId,
        FromName: d.fromName, FromAddress: d.fromAddress, ToAddresses: JSON.stringify(d.to), CcAddresses: JSON.stringify(d.cc),
        Subject: d.subject, BodyText: d.bodyText, Footer: d.footer, InReplyTo: d.inReplyTo, ReferencesHeader: d.referencesHeader,
        Attachments: JSON.stringify(d.attachments), PdfOlderAck: d.pdfOlderAck, Warnings: JSON.stringify(d.warnings)
    };
}
const contracts = `SELECT m.ContractId FROM Letters_Cases lc JOIN Cases c ON c.Id=lc.CaseId
    JOIN Milestones m ON m.Id=c.MilestoneId WHERE lc.LetterId=l.Id`;

function visibleLetter(actor: Actor, field: 'l.Id' | 'd.LetterId' | 'd.RepliesToLetterId', lock = false) {
    const access = letterListAccess(actor.user, actor.scope, 'CONTRACT');
    return `EXISTS (SELECT 1 ${access.from} WHERE Letters.Id=${field} AND ${access.where}${lock ? ' FOR UPDATE' : ''})`;
}

export const restorable = 'DeletedAt > UTC_TIMESTAMP(3) - INTERVAL 30 DAY';
export const activeLocationSql = (mail: string, box: string) =>
    `IncomingMailId=${mail} AND MailboxId=${box} AND DeletedAt IS NULL`;

// Dla decyzji ręcznej zachowujemy datę podaną przez osobę, gdy nie ma dowodu SMTP.
export const deliveryTimeSql = `COALESCE((SELECT a.FinishedAt FROM MailDispatchAttempts a
    WHERE a.DispatchId=d.Id AND a.Attempt=d.Attempt AND a.Outcome IN ('ACCEPTED','PARTIAL')),d.SentAt)`;

export const dispatchBoxesSql = `SELECT b.Id id,b.Code code,b.Address address,b.PasswordVersion passwordVersion,b.ContractId contractId,
                p.Id projectId, COALESCE(NULLIF(p.Alias,''),p.OurId) project
             FROM Mailboxes b LEFT JOIN Contracts k ON k.Id=b.ContractId
             JOIN Projects p ON IF(b.ContractId IS NULL,p.Id=b.ProjectId,p.OurId=k.ProjectOurId)
             WHERE b.Id IN (?) AND b.StatusCode='ACTIVE' AND b.PasswordVersion IS NOT NULL
             AND (b.ProjectId IS NULL OR b.ProjectId=p.Id)`;

export default class MailDispatchRepository extends BaseRepository<Dispatch> {
    constructor() { super('MailDispatches'); }

    protected mapRowToModel(row: any): Dispatch {
        const d: any = {};
        for (const [k, v] of Object.entries(row)) {
            const field = k[0].toLowerCase() + k.slice(1);
            d[field === 'toAddresses' ? 'to' : field === 'ccAddresses' ? 'cc' : field] =
                json.includes(field) ? JSON.parse(String(v ?? '[]')) : v;
        }
        d.confidential = !!d.confidential;
        if (d.deletedAt) {
            d.letterId = d.trashLetterId;
            d.repliesToLetterId = d.trashRepliesToLetterId;
            d.regardingLetterId = d.trashRegardingLetterId;
        }
        delete d.trashLetterId;
        delete d.trashRepliesToLetterId;
        delete d.trashRegardingLetterId;
        return d;
    }

    async find(filter: { id?: number; letterId?: number; ids?: number[]; summaryFor?: Actor }, conn?: Conn, lock = false) {
        const { id, letterId, ids } = filter;
        if (!id && !letterId && !ids?.length) return [];
        // Wewnętrzne wyszukiwanie istniejącego szkicu musi nadal wykrywać konflikty unikalności.
        let visibility = filter.summaryFor ? ' AND ' + visible(filter.summaryFor.user, privateDispatch('d')) : '';
        if (letterId && filter.summaryFor) {
            visibility += ` AND ${visibleLetter(filter.summaryFor, 'd.LetterId')}
                AND (d.State<>'DRAFT' OR d.RepliesToLetterId IS NULL OR ${visibleLetter(filter.summaryFor, 'd.RepliesToLetterId')})`;
        }
        const fidman = filter.summaryFor?.fidman;
        if (fidman) visibility += mysql.format(' AND d.CreatedBy=? AND d.ContractId=? AND d.MailboxId=?',
            [filter.summaryFor!.user.enviId, fidman.contractId, fidman.mailboxId]);
        const where = id ? 'Id=?' : letterId ? 'LetterId=?' : "MailboxId IN (?) AND (State <> 'SENT' OR CopyState <> 'OK')";
        const [rows] = await (conn ?? ToolsDb.pool).query<mysql.RowDataPacket[]>(
            `SELECT d.*, IF(d.State='DRAFT', d.Confidential, ${privateDispatch('d')}) AS EffectivePrivacy${letterId ? ', ' + deliveryTimeSql + ' AS DeliveryTime' : ''} FROM MailDispatches d WHERE ${where}${visibility} AND (d.DeletedAt IS NULL${id ? ' OR d.' + restorable : ''}) ORDER BY Id DESC ${lock ? 'FOR UPDATE' : ''}`, [id ?? letterId ?? ids]);
        return rows.map(row => {
            if (letterId) {
                row.SentAt = row.DeliveryTime;
                delete row.DeliveryTime;
            }
            row.Confidential = row.EffectivePrivacy;
            delete row.EffectivePrivacy;
            return this.mapRowToModel(row);
        });
    }

    async boxes(ids: number[], conn?: Conn) {
        if (!ids.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            dispatchBoxesSql + ' ORDER BY b.ContractId DESC,b.Id' + (conn ? ' FOR UPDATE' : ''), conn, [ids])) as Box[];
    }

    async letter(id: number, box: Box, actor: Actor | null, conn?: Conn): Promise<Letter | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id,l.IsOur isOur,l.Number number,l.Description description,l.Status status,l.GdFolderId folder,
                l.GdDocumentId document,${letterReference(actor?.user, 'l.RelatedLetterNumber')} related,l.LastUpdated lastUpdated,
                ${envelopeOf('l.Id')} incomingMailId,${letterReference(actor?.user, 'l.ResponseIKNumber')} responseNumber,l.ResponseDueDate responseDueDate,
                l.CreationDate creationDate,l.RegistrationDate registrationDate,
                (SELECT SignedGdFileId FROM DocumentSignatures WHERE SourceType='LETTER' AND LetterId=l.Id ORDER BY Id DESC LIMIT 1) signed
             FROM Letters l WHERE l.Id=? AND l.ProjectId=? AND (? IS NULL OR ? IN (${contracts}))
             ${actor ? 'AND ' + visibleLetter(actor, 'l.Id', !!conn) : ''} ${conn ? 'FOR UPDATE' : ''}`,
            conn, [id, box.projectId, box.contractId, box.contractId]);
        return (rows as Letter[])[0];
    }
    async signatures(letterId: number, dispatchId: number) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT s.SourceType sourceType,s.SourceGdFileId sourceId,s.SignedGdFileId signedId,s.SignedName signedName,s.SignedAt>=d.UpdatedAt isNew
             FROM DocumentSignatures s JOIN MailDispatches d ON d.Id=? WHERE s.LetterId=? ORDER BY s.Id DESC`,
            undefined, [dispatchId, letterId])) as LetterSignature[];
    }
    async missingLinks(d: Draft, conn?: Conn) {
        const [row] = await ToolsDb.getQueryCallbackAsync(
            `SELECT NOT EXISTS (SELECT 1 FROM Cases WHERE Id=?) missingCase,
                NOT EXISTS (SELECT 1 FROM Contracts WHERE Id=?) missingContract`,
            conn, [d.caseId ?? null, d.contractId ?? null]) as { missingCase: number; missingContract: number }[];
        return row;
    }
    async folders(box: Box, actor: Actor, caseId?: number | null, contractId?: number | null, conn?: Conn) {
        const [row] = await ToolsDb.getQueryCallbackAsync(
            `SELECT k.Id contractId,k.GdFolderId contractFolder,c.GdFolderId caseFolder,
                COALESCE(oc.OurId,k.Number,k.Alias) contractNumber,k.Name contractName,c.Name caseName,c.Number caseNumber,
                ct.Name typeName,ct.FolderNumber folderNumber,ct.IsUniquePerMilestone isUnique,
                par.Number parentNumber,c.SubCaseNumber subCaseNumber
             FROM Contracts k JOIN Projects p ON p.OurId=k.ProjectOurId
             LEFT JOIN OurContractsData oc ON oc.Id=k.Id
             LEFT JOIN Milestones m ON m.ContractId=k.Id AND ? IS NOT NULL
             LEFT JOIN Cases c ON c.MilestoneId=m.Id AND c.Id=?
             LEFT JOIN CaseTypes ct ON ct.Id=c.TypeId LEFT JOIN Cases par ON par.Id=c.ParentCaseId
             WHERE p.Id=? AND (? IS NULL OR k.Id=?) AND (? IS NULL OR k.Id=?) AND (? IS NULL OR c.Id IS NOT NULL)
             AND ${makeProjectScopeCondition('k.ProjectOurId', actor.scope)} LIMIT 1 ${conn ? 'FOR UPDATE' : ''}`,
            conn, [caseId ?? null, caseId ?? null, box.projectId, box.contractId, box.contractId,
                contractId ?? null, contractId ?? null, caseId ?? null]) as {
                    contractId: number; contractFolder: string | null; caseFolder: string | null;
                    contractNumber: string | null; contractName: string | null; caseNumber: string | number | null; caseName: string | null; typeName: string | null
                }[];
        if (row?.typeName) {
            row.caseName = caseLabel({ ...row, name: row.caseName, number: row.caseNumber });
            row.caseNumber = null;
        }
        return row;
    }
    async recipients(id: number) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT le.LetterRole role, e.Email email FROM Letters_Entities le JOIN Entities e ON e.Id=le.EntityId
             WHERE le.LetterId=? AND e.Email IS NOT NULL AND e.Email<>''`, undefined, [id])) as { role: string; email: string }[];
    }
    async candidates(box: Box, related: string | null, source: number | null, actor: Actor) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id,l.Number number,l.Description description FROM Letters l WHERE l.IsOur=0 AND l.ProjectId=?
             AND (l.Number=? OR l.Id IN (SELECT lk.LetterId FROM Letters_Mails lk WHERE lk.IncomingMailId=? AND lk.Role='CARRIES')) AND (? IS NULL OR ? IN (${contracts}))
             AND ${visibleLetter(actor, 'l.Id')}`,
            undefined, [box.projectId, related, source, box.contractId, box.contractId])) as Pick<Letter, 'id' | 'number' | 'description'>[];
    }
    /** Pismo, z którym wiąże przekazywany mail, o ile jest dokładnie jedno: ponowne przekazanie widać wtedy przy tym piśmie. */
    async forwardedLetter(box: Box, source: number, actor: Actor): Promise<number | null> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id FROM ${lettersOfMail('l', '?')} AND l.ProjectId=? AND (? IS NULL OR ? IN (${contracts})) AND ${visibleLetter(actor, 'l.Id')} LIMIT 2`,
            undefined, [source, box.projectId, box.contractId, box.contractId])) as { id: number }[];
        return rows.length === 1 ? rows[0].id : null;
    }
    async mailboxAddresses(ids: number[]) {
        if (!ids.length) return [];
        const [rows] = await ToolsDb.pool.query<mysql.RowDataPacket[]>('SELECT Address FROM Mailboxes WHERE Id IN (?)', [ids]);
        return rows.map(row => String(row.Address));
    }

    async locations(source: number, mailbox: number, conn?: Conn, user?: MailReader) {
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${privateMailId('MailboxMessages.IncomingMailId')} confidential,Direction direction,IncomingMailId sourceMailId,MailboxId mailboxId,Folder folder,CAST(UidValidity AS CHAR) uidValidity,Uid uid
             FROM MailboxMessages WHERE ${activeLocationSql('?', '?')} AND ${visible(user, privateMailId('MailboxMessages.IncomingMailId'))} ORDER BY (Direction='OUT') DESC,Id ${conn ? 'FOR UPDATE' : ''}`,
            conn, [source, mailbox])) as Location[];
    }
    /** `role`: funkcja osoby w projekcie skrzynki; najpierw z umowy, której dotyczy mail, potem z umowy ENVI. */
    async person(id: number, projectId: number, contractId: number | null) {
        const [row] = await ToolsDb.getQueryCallbackAsync(
            `SELECT CONCAT_WS(' ',TRIM(p.Name),TRIM(p.Surname)) name, p.Cellphone phone,
                (SELECT r.Name FROM Roles r JOIN Projects j ON j.Id=? LEFT JOIN Contracts c ON c.Id=r.ContractId
                 WHERE r.PersonId=p.Id AND r.GroupName='Inżynier' AND j.OurId IN (r.ProjectOurId,c.ProjectOurId)
                 ORDER BY r.ContractId<=>? DESC, COALESCE(c.Status,'') IN ('Zakończony','Archiwalny'),
                    EXISTS (SELECT 1 FROM OurContractsData o WHERE o.Id=r.ContractId) DESC, r.ContractId IS NULL DESC, r.Id DESC LIMIT 1) role
             FROM Persons p WHERE p.Id=?`, undefined, [projectId, contractId, id]) as any[];
        return row as Sender | undefined;
    }
    async insertDraft(d: Draft, editor: number, conn: Conn) {
        const [result] = await conn.query<mysql.ResultSetHeader>('INSERT INTO MailDispatches SET ?',
            [{ ...columns(d), IsByAgent: d.isByAgent ?? 0, CreatedBy: editor, UpdatedBy: editor }]);
        return result.insertId;
    }
    async updateDraft(d: Dispatch, editor: number, changed: boolean, conn: Conn) {
        const [result] = await conn.query<mysql.ResultSetHeader>(
            "UPDATE MailDispatches SET ?,Version=Version+1 WHERE Id=? AND State='DRAFT' AND DeletedAt IS NULL AND Version=? AND Attempt=?",
            [{ ...columns(d), UpdatedBy: editor, ...(changed ? { MessageId: null, RawSha256: null, RawSize: null, DateHeader: null } : {}) }, d.id, d.version, d.attempt]);
        return result.affectedRows;
    }
    async removeDraft(d: Dispatch, person: number, conn: Conn) {
        const [result] = await conn.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET TrashLetterId=LetterId,TrashRepliesToLetterId=RepliesToLetterId,
                TrashRegardingLetterId=RegardingLetterId,LetterId=NULL,RepliesToLetterId=NULL,RegardingLetterId=NULL,
                DeletedAt=UTC_TIMESTAMP(3),DeletedBy=?,Version=Version+1
             WHERE Id=? AND State='DRAFT' AND DeletedAt IS NULL AND Version=? AND Attempt=?`,
            [person, d.id, d.version, d.attempt]);
        return result.affectedRows;
    }

    // Retencja dowodów wszystkich prób (w tym ReusedMessageId) jest niezależna od kosza.
    async purgeExpired(conn: Conn) {
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
            `SELECT Id FROM MailDispatches WHERE State='DRAFT' AND Attempt=0 AND DeletedAt IS NOT NULL AND NOT (${restorable})
                AND DeletedBy IS NOT NULL ORDER BY DeletedAt LIMIT 50 FOR UPDATE`);
        if (rows.length) await conn.query('DELETE FROM MailDispatches WHERE Id IN (?) AND Attempt=0', [rows.map(r => r.Id)]);
    }

    async restoreDraft(d: Dispatch, conn: Conn) {
        const [result] = await conn.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET LetterId=TrashLetterId,RepliesToLetterId=TrashRepliesToLetterId,
                RegardingLetterId=TrashRegardingLetterId,TrashLetterId=NULL,TrashRepliesToLetterId=NULL,
                TrashRegardingLetterId=NULL,DeletedAt=NULL,DeletedBy=NULL,Version=Version+1
             WHERE Id=? AND State='DRAFT' AND Version=? AND Attempt=? AND ${restorable}`, [d.id, d.version, d.attempt]);
        return result.affectedRows;
    }
    async change(conn: Conn, d: Dispatch, next: NonNullable<ReturnType<typeof transition>>, fields: object) {
        const [result] = await conn.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET ?,Version=Version+1 WHERE Id=? AND DeletedAt IS NULL AND State=? AND Attempt=? AND Version=?`,
            [{ ...fields, State: next.state, Attempt: next.attempt, ClarifyReason: next.clarifyReason }, d.id, d.state, d.attempt, d.version]);
        return result.affectedRows;
    }
    async beginAttempt(conn: Conn, d: Dispatch, reused: boolean, note: string | null = null) {
        // Przy ponowieniu klucz mógł już zostać przeniesiony przez scalenie.
        const original = reused ? await attemptThreads(conn, [d.messageId!]) : [];
        const thread = original[0]?.ThreadKey ?? (d.sourceMailId && (d.kind === 'REPLY' || d.kind === 'REPLY_ALL')
            ? await lockMailThread(conn, d.sourceMailId) : d.messageId!);
        await conn.query(
            `INSERT INTO MailDispatchAttempts (DispatchId,Attempt,MessageId,ReusedMessageId,ClaimedBy,ClaimedAt,ThreadKey,ResolutionNote)
             VALUES (?,?,?,?,?,UTC_TIMESTAMP(),?,?)`,
            [d.id, d.attempt, reused ? null : d.messageId, reused ? d.messageId : null, d.claimedBy, thread, note]);
        if (d.confidential) await setThreadPrivacy(conn, thread, true, d.privacyChangedBy ?? d.claimedBy!);
    }
    async attempt(d: Dispatch, fields: object, conn?: Conn) {
        const [result] = await (conn ?? ToolsDb.pool).query<mysql.ResultSetHeader>(
            'UPDATE MailDispatchAttempts SET ? WHERE DispatchId=? AND Attempt=?', [fields, d.id, d.attempt]);
        if (conn && result.affectedRows !== 1) throw new Error('Nie zapisano historii próby wysyłki.');
    }
    async history(id: number) {
        const [rows] = await ToolsDb.pool.query<(mysql.RowDataPacket & { resolutionNote: string | null })[]>(
            `SELECT Attempt attempt,COALESCE(MessageId,ReusedMessageId) messageId,RawSha256 rawSha256,Outcome outcome,
             SmtpResponse smtpResponse,AcceptedRecipients acceptedRecipients,RejectedRecipients rejectedRecipients,
             ClaimedBy claimedBy,ClaimedAt claimedAt,SmtpStartedAt smtpStartedAt,FinishedAt finishedAt,
             ResolvedBy resolvedBy,
             (SELECT NULLIF(TRIM(CONCAT_WS(' ',p.Name,p.Surname)),'') FROM Persons p WHERE p.Id=ResolvedBy) resolvedByName,
             Resolution resolution,ResolutionNote resolutionNote,ResolvedAt resolvedAt
             FROM MailDispatchAttempts WHERE DispatchId=? ORDER BY Attempt`, [id]);
        return rows.map(r => ({ ...r, acceptedRecipients: JSON.parse(r.acceptedRecipients ?? '[]'), rejectedRecipients: JSON.parse(r.rejectedRecipients ?? '[]') }));
    }
    async outcome(conn: Conn, d: Dispatch) {
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
            'SELECT Outcome,SmtpResponse,AcceptedRecipients,RejectedRecipients FROM MailDispatchAttempts WHERE DispatchId=? AND Attempt=? FOR UPDATE',
            [d.id, d.attempt]);
        return rows[0];
    }
    async detachUpload(conn: Conn, id: number, uploadId: string) {
        await conn.query('DELETE FROM MailDispatchUploads WHERE DispatchId=? AND UploadId=?', [id, uploadId]);
    }
    async uploadBytes(id: number, uploadId: string) {
        const [rows] = await ToolsDb.pool.query<mysql.RowDataPacket[]>(
            'SELECT Content FROM MailDispatchUploads WHERE DispatchId=? AND UploadId=? ORDER BY ChunkNumber', [id, uploadId]);
        return Buffer.concat(rows.map(row => row.Content));
    }
    async storeUpload(conn: Conn, id: number, uploadId: string, bytes: Buffer) {
        const size = 4 * 1024 * 1024;
        for (let i = 0; i < bytes.length; i += size)
            await conn.execute('INSERT INTO MailDispatchUploads (DispatchId,UploadId,ChunkNumber,Content) VALUES (?,?,?,?)',
                [id, uploadId, i / size, bytes.subarray(i, i + size)]);
    }
    async raw(messageId: string, conn?: Conn) {
        const [rows] = await (conn ?? ToolsDb.pool).query<mysql.RowDataPacket[]>(
            'SELECT Content FROM MailDispatchRaw WHERE MessageId=? ORDER BY ChunkNumber', [messageId]);
        return Buffer.concat(rows.map(r => r.Content));
    }
    async storeRaw(conn: Conn, d: Dispatch, raw: Buffer, hash: string) {
        const size = 4 * 1024 * 1024;
        for (let i = 0; i < raw.length; i += size) {
            await conn.execute('INSERT INTO MailDispatchRaw (MessageId,ChunkNumber,Content) VALUES (?,?,?)',
                [d.messageId, i / size, raw.subarray(i, i + size)]);
        }
        const [result] = await conn.query<mysql.ResultSetHeader>(
            "UPDATE MailDispatches SET RawSha256=?,RawSize=? WHERE Id=? AND State='SENDING' AND Attempt=? AND SmtpStartedAt IS NULL",
            [hash, raw.length, d.id, d.attempt]);
        return result.affectedRows;
    }

    async refreshClaim(d: Dispatch) {
        const [r] = await ToolsDb.pool.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET ClaimedAt=UTC_TIMESTAMP()
             WHERE Id=? AND State='SENDING' AND Attempt=? AND SmtpStartedAt IS NULL`,
            [d.id, d.attempt]);
        return r.affectedRows;
    }

    async startSmtp(conn: Conn, d: Dispatch) {
        // Od teraz limit liczy się od SMTP. Przywróć czas przejęcia dla kontroli zmian pisma źródłowego.
        const [r] = await conn.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET SmtpStartedAt=UTC_TIMESTAMP(), ClaimedAt=?
             WHERE Id=? AND State='SENDING' AND Attempt=? AND SmtpStartedAt IS NULL AND RawSha256=?`,
            [d.claimedAt, d.id, d.attempt, d.rawSha256]);
        return r.affectedRows;
    }
    async evidence(d: Dispatch, fields: object) {
        await ToolsDb.pool.query(
            `UPDATE MailDispatches SET ? WHERE Id=? AND Attempt=? AND State IN ('SENDING','TO_CLARIFY') AND CopyState='NONE'`,
            [fields, d.id, d.attempt]);
    }
    async copyFailure(d: Dispatch, mismatch: boolean) {
        await ToolsDb.pool.query(
            `UPDATE MailDispatches SET
                CopyState=CASE WHEN ? OR CopyAttempts+1>=5 THEN 'FAILED' ELSE 'PENDING' END,
                CopyError=CASE WHEN ? THEN 'Niezgodna lub wielokrotna kopia. Wymaga sprawdzenia.'
                    WHEN CopyAttempts+1>=5 THEN 'Po 5 próbach PS nie potwierdził zapisu kopii. Zakończono ponawianie.'
                    ELSE 'Nie potwierdzono kopii.' END,
                CopyAttempts=CopyAttempts+1
             WHERE Id=? AND Attempt=? AND CopyState='PENDING'`,
            [Number(mismatch), Number(mismatch), d.id, d.attempt]);
    }
    async confirmCopy(conn: Conn, d: Dispatch, folder: string, validity: string, uid: number, mailId: number) {
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
            `SELECT IncomingMailId FROM MailboxMessages WHERE MailboxId=? AND Folder=? AND UidValidity=? AND Uid=?
             AND Direction='OUT' AND DeletedAt IS NULL FOR UPDATE`, [d.mailboxId, folder, validity, uid]);
        if (rows[0]?.IncomingMailId !== mailId) return false;
        const [result] = await conn.query<mysql.ResultSetHeader>(
            `UPDATE MailDispatches SET CopyState='OK',CopyAttempts=CopyAttempts+1,CopyError=NULL,SentFolder=?,
                SentUidValidity=?,SentUid=?,IncomingMailId=?
             WHERE Id=? AND Attempt=? AND MessageId=? AND CopyState='PENDING'`,
            [folder, validity, uid, mailId, d.id, d.attempt, d.messageId]);
        if (result.affectedRows !== 1) return false;
        await this.attempt(d, { IncomingMailId: mailId }, conn);
        if (d.regardingLetterId) await linkLetterMail(conn, d.regardingLetterId, mailId, 'ABOUT', d.claimedBy);
        // Przed przyjęciem wysyłki kopertę dopisze markSent.
        const [sent] = await conn.query<mysql.RowDataPacket[]>("SELECT LetterId FROM MailDispatches WHERE Id=? AND State='SENT' AND LetterId IS NOT NULL", [d.id]);
        if (sent.length) await linkLetterMail(conn, sent[0].LetterId, mailId, 'CARRIES', d.claimedBy);
        // Po powiązaniach: one blokują najpierw pismo, potem mail.
        if (d.caseId) await conn.query(
            'UPDATE IncomingMails SET CaseId=IF(CaseManuallySet,CaseId,COALESCE(CaseId,(SELECT Id FROM Cases WHERE Id=?))) WHERE Id=?', [d.caseId, mailId]);
        await conn.query('DELETE FROM MailDispatchUploads WHERE DispatchId=?', [d.id]);
        await conn.query('DELETE FROM MailDispatchRaw WHERE MessageId=?', [d.messageId]);
        return true;
    }
    async pending(ids: number[]) {
        const [rows] = await ToolsDb.pool.query<mysql.RowDataPacket[]>(
            `SELECT Id id,ClaimedBy person FROM MailDispatches WHERE
             (CopyState='PENDING' OR (State='SENDING' AND COALESCE(SmtpStartedAt, ClaimedAt)<UTC_TIMESTAMP()-INTERVAL ${STALLED_MINUTES} MINUTE))
             ${ids.length ? 'AND MailboxId IN (?)' : ''} ORDER BY UpdatedAt`, ids.length ? [ids] : []);
        return rows;
    }

}
