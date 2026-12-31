import type { PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { canReadConfidential } from '../../mailboxes/mailboxAccessPolicy';
import ToolsDb from '../../tools/ToolsDb';
import { privateMail, privateDispatch, privateLetter, visible } from '../../mailboxes/mailPrivacy';
import { SystemRoleName, UserData } from '../../types/sessionTypes';
import { hiddenMailSql } from '../incomingMails/CorrespondenceRepository';
import type { Identity } from './FidmanMailValidator';

type Contract = { id: number; fidmanId: number; name: string; number: string | null };
type Target = { project: string; projectOurId: string; mailboxId: number | null; address: string | null };
type Thread = { id: number; contractId: number | null; unread: number; count: number; lastIncoming: number | null };
type Summary = Thread & {
    subject: string;
    from: string;
    to: string | null;
    date: Date;
    preview: string;
    direction: 'IN' | 'OUT';
    hasAttachments: number;
    total: number;
    confidential: number;
};

async function rows<T>(sql: string, values: unknown[], conn?: PoolConnection) {
    return (await (conn ?? ToolsDb.pool).query<RowDataPacket[]>(sql, values))[0] as unknown as T[];
}

// Wybór skrzynki jest niezależny od praw. Brak prawa do skrzynki umowy nie daje zastępczej.
const mailbox = `(SELECT b.Id FROM Mailboxes b WHERE b.StatusCode='ACTIVE' AND b.PasswordVersion IS NOT NULL
    AND ((b.ContractId=c.Id AND (b.ProjectId IS NULL OR b.ProjectId=p.Id)) OR (b.ContractId IS NULL AND b.ProjectId=p.Id))
    ORDER BY b.ContractId DESC,b.Id LIMIT 1)`;

export default class FidmanMailRepository {
    static async account(person: number, conn?: PoolConnection) {
        return (
            await rows<{ systemRoleName: SystemRoleName; systemEmail: string }>(
                `SELECT r.Name systemRoleName,a.SystemEmail systemEmail FROM PersonAccounts a
             JOIN Persons pe ON pe.Id=a.PersonId JOIN SystemRoles r ON r.Id=a.SystemRoleId
             WHERE a.PersonId=? AND a.IsActive=1 AND a.FidmanEnabled=1 AND TRIM(a.SystemEmail)<>''
             ${conn ? 'LOCK IN SHARE MODE' : ''}`,
                [person],
                conn,
            )
        )[0];
    }
    static async target(q: Identity, conn?: PoolConnection) {
        return (
            await rows<Target>(
                `SELECT p.OurId projectOurId, COALESCE(NULLIF(p.Alias,''),p.Name) project,
                mb.Id mailboxId, mb.Address address
            FROM Contracts c JOIN Projects p ON p.OurId=c.ProjectOurId LEFT JOIN Mailboxes mb ON mb.Id=${mailbox}
            WHERE c.Id=? AND c.FidmanContractId=? ${conn ? 'LOCK IN SHARE MODE' : ''}`,
                [q.contractId, q.fidmanContractId],
                conn,
            )
        )[0];
    }
    constructor(
        readonly user: UserData,
        readonly box: number,
        readonly project: string,
    ) {}

    contracts() {
        return rows<Contract>(
            `SELECT c.Id id,c.FidmanContractId fidmanId,c.Name name,c.Number number
            FROM Contracts c JOIN Projects p ON p.OurId=c.ProjectOurId
            WHERE p.OurId=? AND c.FidmanContractId>0 AND ${mailbox}=? ORDER BY c.Id`,
            [this.project, this.box],
        );
    }

    // Id wiadomości jest kotwicą, nigdy kluczem rozmowy. Grupa zmienia się także przy późnym nadejściu rodzica.
    private threads(search?: string, anchorId?: number, sent = false) {
        // Tylko lista (również z pustą frazą) pokazuje spinacz. Nie licz messages ponownie dla każdego wątku.
        const attachment = search === undefined ? '0' : "im.Attachments NOT IN ('','[]')";
        // Kotwica tylko zawęża koszt obliczeń. Nadal musi sama przejść filtr copies
        // (skrzynka, ukrycie i prywatność) oraz końcowe złączenie w members.
        const anchor = anchorId === undefined ? '' : 'JOIN IncomingMails root ON root.Id=?';
        const restrict = anchorId === undefined ? '' : `AND (im.ThreadKey=COALESCE(root.ThreadKey,root.MessageId)
            OR (im.ThreadKey IS NULL AND im.MessageId=COALESCE(root.ThreadKey,root.MessageId)))`;
        const restrictAttempts = anchorId === undefined ? '' : 'AND a.ThreadKey=COALESCE(root.ThreadKey,root.MessageId)';
        const params = anchorId === undefined ? [] : [anchorId];
        const match = search
            ? "CONCAT_WS(' ',im.Subject,im.Body,im.`From`,mm.ToText,mm.CcText,im.Attachments) LIKE ? ESCAPE '!'"
            : '1';
        // Wszystkie wiadomości nadal rozstrzygają przypisanie rozmowy. W „Wysłanych”
        // zamiast podsumowania rozmowy pokazujemy każdą wiadomość z aktywną kopią OUT.
        const summary = sent
            ? '0 unread,1 count,NULL lastIncoming,m.hit,m.attached hasAttachments,1 rn'
            : `SUM(m.unread) OVER (PARTITION BY m.tk) unread,COUNT(*) OVER (PARTITION BY m.tk) count,
                MAX(IF(m.unread,m.loc,NULL)) OVER (PARTITION BY m.tk) lastIncoming,
                MAX(m.hit) OVER (PARTITION BY m.tk) hit,MAX(m.attached) OVER (PARTITION BY m.tk) hasAttachments,
                ROW_NUMBER() OVER (PARTITION BY m.tk ORDER BY m.stamp DESC,m.id DESC) rn`;
        const sql = `WITH copies AS (
            SELECT mm.IncomingMailId id,MAX(IF(mm.Direction='IN',mm.Id,NULL)) loc,
                MAX(IF(mm.Direction='OUT',mm.Id,NULL)) outgoing,MAX(${sent && search ? "mm.Direction='OUT' AND " : ''}${match}) hit,MAX(${attachment}) attached
            FROM MailboxMessages mm JOIN IncomingMails im ON im.Id=mm.IncomingMailId
            ${anchor}
            WHERE mm.MailboxId=? ${restrict} AND mm.DeletedAt IS NULL AND NOT ${hiddenMailSql} AND ${visible(this.user, privateMail('im'))}
            GROUP BY mm.IncomingMailId
        ), messages AS (
            SELECT cp.*, COALESCE(im.ThreadKey,im.MessageId) tk, im.Date stamp, im.CaseId,
                (cp.loc IS NOT NULL AND im.Date >= UTC_TIMESTAMP()-INTERVAL 30 DAY AND r.MailId IS NULL) unread
            FROM copies cp JOIN IncomingMails im ON im.Id=cp.id
            LEFT JOIN MailPersonReads r ON r.PersonId=? AND r.MailboxId=? AND r.MailId=cp.id
        ), choices AS (
            SELECT m.tk,a.ContractId,1 priority,a.Id seq FROM MailContractAssignments a
                JOIN messages m ON m.id=a.MailId WHERE a.MailboxId=?
            UNION ALL
            SELECT m.tk,d.ContractId,2,d.Id FROM MailDispatches d JOIN messages m
                ON m.id=d.IncomingMailId OR (d.Kind IN ('REPLY','REPLY_ALL') AND m.id=d.SourceMailId)
                WHERE d.MailboxId=? AND d.State='SENT' AND d.DeletedAt IS NULL AND ${visible(this.user, privateDispatch('d'))}
            UNION ALL
            SELECT a.ThreadKey,d.ContractId,2,d.Id FROM MailDispatchAttempts a JOIN MailDispatches d ON d.Id=a.DispatchId
                ${anchor}
                WHERE d.MailboxId=? ${restrictAttempts} AND d.State='SENT' AND d.DeletedAt IS NULL AND ${visible(this.user, privateDispatch('d'))}
            UNION ALL
            SELECT m.tk,ms.ContractId,3,m.id FROM messages m JOIN Cases cs ON cs.Id=m.CaseId JOIN Milestones ms ON ms.Id=cs.MilestoneId
            UNION ALL
            SELECT m.tk,ms.ContractId,IF(lk.Role='CARRIES',3,4),m.id FROM messages m JOIN Letters_Mails lk ON lk.IncomingMailId=m.id JOIN Letters l ON l.Id=lk.LetterId
                JOIN Letters_Cases lc ON lc.LetterId=l.Id JOIN Cases cs ON cs.Id=lc.CaseId JOIN Milestones ms ON ms.Id=cs.MilestoneId
                WHERE m.CaseId IS NULL AND ${visible(this.user, privateLetter('l'))}
        ), ranked AS (
            SELECT x.tk,x.ContractId,ROW_NUMBER() OVER (PARTITION BY x.tk ORDER BY x.priority,x.seq DESC,x.ContractId) rn
            FROM choices x JOIN Contracts c ON c.Id=x.ContractId JOIN Projects p ON p.OurId=c.ProjectOurId
            WHERE p.OurId=? AND c.FidmanContractId>0 AND ${mailbox}=?
        ), summary AS (
            SELECT m.id,m.tk,m.outgoing,m.stamp, r.ContractId contractId,
                ${summary}
            FROM messages m LEFT JOIN ranked r ON r.tk=m.tk AND r.rn=1
            ${sent ? 'WHERE m.outgoing IS NOT NULL' : ''}
        ) `;
        return {
            sql,
            values: [
                ...(search ? ['%' + search.replace(/[!%_]/g, '!$&') + '%'] : []),
                ...params,
                this.box,
                this.user.enviId,
                this.box,
                this.box,
                this.box,
                ...params,
                this.box,
                this.project,
                this.box,
            ],
        };
    }
    async unread() {
        const { sql, values } = this.threads();
        return rows<Thread>(
            sql +
                'SELECT id,contractId,unread,count,lastIncoming FROM summary WHERE rn=1 AND unread>0 ORDER BY lastIncoming DESC',
            values,
        );
    }
    async page(contract: number | null, search: string, page: number, sent = false) {
        const { sql, values } = this.threads(search, undefined, sent);
        const confidential = canReadConfidential(this.user.systemRoleName) ? privateMail('im') : '0';
        return rows<Summary>(
            sql +
                `SELECT s.id,s.contractId,s.unread,s.count,s.lastIncoming,im.Subject subject,im.\`From\` AS \`from\`,
            im.Date date, LEFT(im.Body,180) preview, IF(s.outgoing,'OUT','IN') direction,
            sent.ToText AS \`to\`,s.hasAttachments, ${confidential} confidential,
            COUNT(*) OVER () total FROM summary s JOIN IncomingMails im ON im.Id=s.id
            LEFT JOIN MailboxMessages sent ON sent.Id=s.outgoing
            WHERE s.rn=1 AND s.hit=1 AND s.contractId <=> ? ORDER BY s.stamp DESC,s.id DESC LIMIT 50 OFFSET ?`,
            [...values, contract, (page - 1) * 50],
        );
    }
    async members(id: number) {
        const { sql, values } = this.threads(undefined, id);
        return rows<{ id: number; contractId: number | null }>(
            sql +
                `SELECT s.id,s.contractId FROM summary s
            JOIN messages anchor ON anchor.tk=s.tk WHERE anchor.id=?`,
            [...values, id],
        );
    }
    async replyHeader(id: number) {
        return (
            await rows<{ replyTo: string | null }>(
                `SELECT im.ReplyTo replyTo FROM IncomingMails im
            JOIN MailboxMessages mm ON mm.IncomingMailId=im.Id WHERE im.Id=? AND mm.MailboxId=? AND mm.DeletedAt IS NULL
            AND ${visible(this.user, privateMail('im'))} LIMIT 1`,
                [id, this.box],
            )
        )[0];
    }
    async read(ids: number[]) {
        await ToolsDb.pool.query('INSERT IGNORE INTO MailPersonReads (PersonId,MailboxId,MailId,ReadAt) VALUES ?', [
            ids.map((id) => [this.user.enviId, this.box, id, new Date()]),
        ]);
    }
    async assign(id: number, contract: number) {
        await ToolsDb.pool.query(
            `INSERT INTO MailContractAssignments (MailboxId,MailId,ContractId,ChangedBy,ChangedAt)
            VALUES (?,?,?,?,UTC_TIMESTAMP(3))`,
            [this.box, id, contract, this.user.enviId],
        );
    }
    async visit() {
        await ToolsDb.pool.query(
            `INSERT INTO MailPersonVisits (PersonId,MailboxId,SeenLocation)
            VALUES (?,?,(SELECT COALESCE(MAX(Id),0) FROM MailboxMessages WHERE MailboxId=?))
            ON DUPLICATE KEY UPDATE SeenLocation=GREATEST(SeenLocation,VALUES(SeenLocation)),NotifiedAt=NULL`,
            [this.user.enviId, this.box, this.box],
        );
    }
    async claimNotice(location: number) {
        await ToolsDb.pool.query('INSERT IGNORE INTO MailPersonVisits (PersonId,MailboxId) VALUES (?,?)', [
            this.user.enviId,
            this.box,
        ]);
        const [result] = await ToolsDb.pool.query<ResultSetHeader>(
            `UPDATE MailPersonVisits SET NotifiedAt=UTC_TIMESTAMP(3),NotifiedLocation=?
            WHERE PersonId=? AND MailboxId=? AND SeenLocation<? AND NotifiedLocation<?
            AND (NotifiedAt IS NULL OR NotifiedAt<=UTC_TIMESTAMP()-INTERVAL 1 DAY)`,
            [location, this.user.enviId, this.box, location, location],
        );
        return result.affectedRows === 1;
    }
    static recipients(ids: number[]) {
        return rows<Identity>(
            `SELECT DISTINCT pp.PersonId personId,c.Id contractId,c.FidmanContractId fidmanContractId
            FROM PersonProjects pp JOIN PersonAccounts a ON a.PersonId=pp.PersonId JOIN SystemRoles r ON r.Id=a.SystemRoleId
            JOIN Projects p ON p.OurId=pp.ProjectOurId JOIN Contracts c ON c.ProjectOurId=p.OurId
            WHERE a.IsActive=1 AND a.FidmanEnabled=1 AND r.Name=? AND c.FidmanContractId>0 AND ${mailbox} IN (?)
            ORDER BY personId,contractId`,
            [SystemRoleName.ENVI_COOPERATOR, ids],
        );
    }
}
