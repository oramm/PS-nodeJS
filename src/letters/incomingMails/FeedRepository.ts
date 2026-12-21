import { milestoneVisibilitySql } from '../../contracts/milestones/sharing/milestoneVisibilitySql';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { makeProjectScopeCondition } from '../../tools/ProjectScope';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import { letterListAccess } from '../letterListAccess';
import { activeLocationSql, deliveryTimeSql, dispatchBoxesSql } from '../mailDispatches/MailDispatchRepository';
import { escapeLike, hiddenMailSql, mailboxFilters } from './CorrespondenceRepository';
import { Candidate, FeedRequest } from './feedPage';

const sourceAccess = `(d.SourceMailId IS NULL OR EXISTS (SELECT 1 FROM MailboxMessages
                WHERE ${activeLocationSql('d.SourceMailId', 'd.MailboxId')}))`;

// Po ustaleniu uprawnień czytamy tylko własne szkice. Sprawdzamy powiązania bez budowania listy.
export async function countDrafts(user: UserData, scope: ProjectScope | undefined, pilot: number[]) {
    if (!pilot.length) return 0;
    const access = letterListAccess(user, scope, 'CONTRACT');
    const linked = (field: string, own: number) => `(d.${field} IS NULL OR EXISTS (
        SELECT 1 ${access.from}
        WHERE Letters.Id=d.${field} AND Letters.ProjectId=b.projectId AND Letters.IsOur=${own}
        AND ${access.where} AND (b.contractId IS NULL OR Contracts.Id=b.contractId)))`;
    const sql = `SELECT COUNT(*) myDraftCount FROM MailDispatches d
        WHERE d.CreatedBy=${mysql.escape(user.enviId)} AND d.State='DRAFT' AND d.IncomingMailId IS NULL
        AND ${mysql.format('d.MailboxId IN (?)', [pilot])} AND ${sourceAccess}
        AND EXISTS (SELECT 1 FROM (${mysql.format(dispatchBoxesSql, [pilot])}) b
            WHERE b.id=d.MailboxId AND BINARY b.address=BINARY d.FromAddress
            AND ${linked('LetterId', 1)} AND ${linked('RepliesToLetterId', 0)})`;
    const rows = await ToolsDb.getQueryCallbackAsync(sql) as mysql.RowDataPacket[];
    return Number(rows[0].myDraftCount);
}

// Jeden odczyt: potwierdzenie kopii nie może wypaść między odczytem wysyłek i maili.
// Filtry oznaczają dopasowanie, nigdy nie usuwają pism przed rozpoznaniem kopert.
export async function feedCandidates(user: UserData, scope: ProjectScope | undefined, ids: number[], pilot: number[], q: FeedRequest) {
    const access = letterListAccess(user, scope, 'CONTRACT');
    const cases = (letter: boolean) => [
        q.caseId && mysql.format('Cases.Id = ?', [q.caseId]),
        q.contractId && (letter ? milestoneVisibilitySql({ contractId: q.contractId }) : mysql.format('Contracts.Id = ?', [q.contractId])),
        q.projectOurId && mysql.format(letter ? 'Projects.OurId = ?' : 'Contracts.ProjectOurId = ?', [q.projectOurId]),
    ].filter(Boolean).join(' AND ') || '1';
    const match = (...fields: string[]) => q.searchText
        ? fields.map(f => f + ' LIKE ' + mysql.escape('%' + escapeLike(q.searchText!) + '%')).join(' OR ') : '1';
    const boxMatch = q.caseId ? '0' : mailboxFilters(q).join(' AND ') || '1';
    const ctes = [`accessibleCases AS (
        SELECT Cases.Id, Contracts.Id contractId, (${cases(false)}) hit
        FROM Cases JOIN Milestones ON Milestones.Id=Cases.MilestoneId JOIN Contracts ON Contracts.Id=Milestones.ContractId
        WHERE ${makeProjectScopeCondition('Contracts.ProjectOurId', scope)}
    )`, `letterHits AS (
        SELECT Letters.Id, MAX(${cases(true)}) hit
        ${access.from}
        WHERE ${access.where}
        GROUP BY Letters.Id
    )`, `accessibleLetters AS (
        SELECT l.Id,l.ProjectId,l.IsOur,l.Number,l.Description,l.Status,l.RegistrationDate,l.CreationDate,
            l.IncomingMailId,a.hit
        FROM Letters l JOIN letterHits a ON a.Id=l.Id
    )`];
    const parts = [`SELECT 'letter' kind,l.Id id,l.hit inScope,(${match('l.Number','l.Description')}) textMatch,NULL numberMatch,NULL sentAt,NULL hiddenBy,NULL hiddenByName,NULL hiddenAt,
        ${ids.length ? 'l.IncomingMailId' : 'NULL'} mailId,NULL date,NULL thread,NULL attention,NULL active,NULL copyId,
        JSON_OBJECT('number',l.Number,'description',l.Description,'status',l.Status,'isOur',l.IsOur+0,
            'registrationDate',DATE_FORMAT(l.RegistrationDate,'%Y-%m-%d'),'creationDate',DATE_FORMAT(l.CreationDate,'%Y-%m-%d')) data
        FROM accessibleLetters l ${q.letterId ? mysql.format('WHERE l.Id=?', [q.letterId]) : ''}`];
    if (ids.length) {
        ctes.push(`copies AS (
            SELECT mm.IncomingMailId,mm.MailboxId,mm.Direction,mm.DeletedAt,(${boxMatch}) hit,
                ROW_NUMBER() OVER (PARTITION BY mm.IncomingMailId ORDER BY mm.DeletedAt IS NULL DESC, (${boxMatch}) DESC, mm.Direction='IN' DESC, mm.Id) rn
            FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id=mm.MailboxId
            LEFT JOIN Projects p ON p.Id=mb.ProjectId LEFT JOIN Contracts k ON k.Id=mb.ContractId
            WHERE ${mysql.format('mm.MailboxId IN (?)', [ids])}
            ${q.letterId ? mysql.format('AND mm.IncomingMailId IN (SELECT IncomingMailId FROM accessibleLetters WHERE Id=?)', [q.letterId]) : ''}
        )`);
        parts.push(`SELECT 'mail', im.Id,(cp.hit OR ac.hit),(${match('im.Subject','im.Body','im.\`From\`')}),
            NULL,NULL,im.HiddenBy,NULLIF(TRIM(CONCAT_WS(' ',h.Name,h.Surname)),''),IF(im.IsHidden,im.HiddenAt,NULL),NULL,im.Date,COALESCE(im.ThreadKey,im.MessageId),
            (cp.Direction='IN' AND ac.Id IS NULL AND im.Date>=UTC_TIMESTAMP()-INTERVAL 30 DAY),cp.DeletedAt IS NULL,NULL,
            JSON_OBJECT('subject',im.Subject,'from',im.\`From\`,'snippet',LEFT(im.Body,180),'direction',cp.Direction,'mailboxId',cp.MailboxId)
            FROM IncomingMails im LEFT JOIN Persons h ON h.Id=im.HiddenBy JOIN copies cp ON cp.IncomingMailId=im.Id AND cp.rn=1
            LEFT JOIN accessibleCases ac ON ac.Id=im.CaseId
            WHERE ${q.filter === 'HIDDEN' ? '' : 'NOT '}${hiddenMailSql}`);
    }
    if (pilot.length) {
        ctes.push(`boxes AS (${mysql.format(dispatchBoxesSql, [pilot])})`);
        const linked = (alias: string, field: string, own: number) => `LEFT JOIN accessibleLetters ${alias}
            ON ${alias}.Id=d.${field} AND ${alias}.ProjectId=b.projectId AND ${alias}.IsOur=${own}
            AND (b.contractId IS NULL OR EXISTS (SELECT 1 FROM Letters_Cases lc JOIN accessibleCases ac ON ac.Id=lc.CaseId
                WHERE lc.LetterId=${alias}.Id AND ac.contractId=b.contractId))`;
        parts.push(`SELECT 'dispatch',d.Id,(l.hit OR src.hit OR (${boxMatch})),(${match('d.Subject','d.BodyText')}),(${match('l.Number')}),
            ${deliveryTimeSql},NULL,NULL,NULL,NULL,COALESCE(IF(d.State='SENDING',d.ClaimedAt,NULL),d.SentAt,d.UpdatedAt,d.CreatedAt,CAST('1970-01-01' AS DATETIME)),NULL,NULL,NULL,
            COALESCE(d.IncomingMailId, (
                SELECT MIN(sent.Id) FROM IncomingMails sent
                WHERE d.CopyState IN ('PENDING','FAILED') AND sent.MessageId=d.MessageId
                  AND BINARY sent.MessageId=BINARY d.MessageId
                  AND EXISTS (SELECT 1 FROM MailboxMessages
                    WHERE ${activeLocationSql('sent.Id', 'd.MailboxId')} AND Direction='OUT')
                HAVING COUNT(*)=1
            )),
            JSON_OBJECT('attempt',d.Attempt,'subject',d.Subject,'mailboxId',d.MailboxId,'state',d.State,'copyState',d.CopyState,
                'createdBy',d.CreatedBy,'author',CONCAT_WS(' ',u.Name,u.Surname),'letterId',d.LetterId)
            FROM MailDispatches d JOIN boxes b ON b.id=d.MailboxId AND BINARY b.address=BINARY d.FromAddress
            JOIN Mailboxes mb ON mb.Id=b.id LEFT JOIN Projects p ON p.Id=mb.ProjectId LEFT JOIN Contracts k ON k.Id=mb.ContractId
            LEFT JOIN Persons u ON u.Id=d.CreatedBy
            ${linked('l','LetterId',1)} ${linked('reply','RepliesToLetterId',0)}
            LEFT JOIN IncomingMails im ON im.Id=d.SourceMailId LEFT JOIN accessibleCases src ON src.Id=im.CaseId
            WHERE (d.LetterId IS NULL OR l.Id IS NOT NULL)
            AND (d.State<>'DRAFT' OR d.RepliesToLetterId IS NULL OR reply.Id IS NOT NULL)
            AND ${sourceAccess}
            ${q.letterId ? mysql.format(`AND (d.LetterId=? OR d.IncomingMailId IN
                (SELECT IncomingMailId FROM accessibleLetters WHERE Id=?) OR d.CopyState IN ('PENDING','FAILED'))`, [q.letterId, q.letterId]) : ''}`);
    }
    const sql = 'WITH ' + ctes.join(',\n') + '\n' + parts.join('\nUNION ALL\n');
    const rows = await ToolsDb.getQueryCallbackAsync(sql) as (mysql.RowDataPacket & Candidate)[];
    return rows.map(r => ({ ...r, data: typeof r.data === 'string' || Buffer.isBuffer(r.data) ? JSON.parse(String(r.data)) : r.data,
        sentAt: r.sentAt ? new Date(r.sentAt).toISOString() : null,
        hiddenAt: q.filter === 'HIDDEN' && r.hiddenAt ? new Date(r.hiddenAt).toISOString() : null,
        date: r.date ? new Date(r.date).toISOString() : undefined })) as Candidate[];
}
