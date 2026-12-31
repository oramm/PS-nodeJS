import { privateMail, privateMailId, visible } from '../../mailboxes/mailPrivacy';
import { setThreadPrivacy } from './threadPrivacy';
import LetterDispatchRepository from '../LetterDispatchRepository';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { letterListAccess } from '../letterListAccess';
import { envelopeOf, lettersOfMail, linkLetterMail, LetterMailRole, mailLetters, MailLetter, mailsOfLetter, threadLinksSql, threadOf, unlinkLetterMail } from '../letterMails';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import MailboxMessageRepository, { MailboxStatus } from './MailboxMessageRepository';

// Kopia wysyłki z PS (także poprzednich prób po powrocie do szkicu): formalna albo mail roboczy.
// Dawne kolizje bez nagłówka pozostają chronione do ponownego odczytu.
const original = 'COALESCE(im.OriginalMessageId,im.MessageId)';
const dispatchCopySql = `(EXISTS (SELECT 1 FROM MailDispatches d WHERE d.IncomingMailId=im.Id)
    OR EXISTS (SELECT 1 FROM MailDispatchAttempts a WHERE a.IncomingMailId=im.Id)
    OR EXISTS (SELECT 1 FROM MailDispatchAttempts a WHERE a.MessageId=${original}
        AND BINARY a.MessageId=BINARY ${original})
    OR EXISTS (SELECT 1 FROM MailDispatches d WHERE d.MessageId=${original}
        AND BINARY d.MessageId=BINARY ${original})
    OR (im.OriginalMessageId IS NULL AND im.MessageId LIKE '%@ps.collision>'))`;
// Także pisma spoza zakresu czytelnika.
const unprotected = `NOT EXISTS (SELECT 1 FROM Letters_Mails lk WHERE lk.IncomingMailId=im.Id AND lk.Role='CARRIES') AND NOT ${dispatchCopySql}`;
// Późniejsze powiązanie z pismem lub kopią zawsze ma pierwszeństwo.
export const hiddenMailSql = `(im.IsHidden=1 AND ${unprotected})`;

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
    /** 1 = kopia wysyłki z PS (formalnej albo maila roboczego): status pisma zmienia tylko sama wysyłka. */
    psCopy?: number;
    confidential?: number;
    messageId: string;
    subject: string;
    from: string;
    date: Date;
    inReplyTo: string | null;
    caseId: number | null;
    attachments: string | null;
    messagesInThread?: number;
    canHide?: number;
    hidden?: number;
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
    /** Numer położenia: kopię wybiera się deterministycznie (najniższy numer). */
    locationId: number;
    incomingMailId: number;
    mailboxId: number;
    folder: string;
    direction: 'IN' | 'OUT';
    deletedAt: Date | null;
    /** Adresy Do i DW z koperty tej kopii (dopasowanie pism wysłanych). */
    recipientAddresses: string | null;
    /** Do i DW tej kopii do wyświetlenia: adresaci pokazywani są tylko z kopii czytelnej dla osoby. */
    toText: string | null;
    ccText: string | null;
};

/** Zawężenie ekranu (skrzynka, projekt, kontrakt) dla statusu i synchronizacji. */
export type MailboxScope = { mailboxId?: number; projectOurId?: string; projectOurIds?: string[]; contractId?: number };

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
    mailIds: number[];
    entityEmails: string[];
};

const FOLDER_DIRECTION: Record<CorrespondenceFolder, 'IN' | 'OUT'> = { INBOX: 'IN', SENT: 'OUT', ATTENTION: 'IN' };

/** `%`, `_` i `\` w szukanej frazie są zwykłymi znakami. */
export const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

const THREAD = threadOf('im');

// Bez Do i DW: wspólne pola wiadomości niosą adresatów pierwszej zapisanej kopii, także z cudzej skrzynki (LocationRow.toText).
const MESSAGE_COLUMNS = `im.Id AS id, ${privateMail('im')} AS confidential, im.MessageId AS messageId, im.Subject AS subject, im.\`From\` AS \`from\`,
    im.Date AS date, im.InReplyTo AS inReplyTo, im.CaseId AS caseId, im.Attachments AS attachments, ${dispatchCopySql} AS psCopy`;

/** Filtry skrzynki `mb` (z `p` = projekt skrzynki, `k` = kontrakt skrzynki): kontrakt = skrzynka kontraktu + skrzynka jego projektu. */
export function mailboxFilters(c?: MailboxScope): string[] {
    const where: string[] = [];
    if (c?.mailboxId) where.push(mysql.format('mb.Id = ?', [c.mailboxId]));
    if (c?.projectOurId) where.push(mysql.format('COALESCE(p.OurId, k.ProjectOurId) = ?', [c.projectOurId]));
    if (c?.projectOurIds) where.push(mysql.format('COALESCE(p.OurId, k.ProjectOurId) IN (?)', [c.projectOurIds]));
    if (c?.contractId)
        where.push(
            mysql.format(
                `(mb.ContractId = ? OR mb.ProjectId = (SELECT pr.Id FROM Contracts ck JOIN Projects pr ON pr.OurId = ck.ProjectOurId WHERE ck.Id = ?))`,
                [c.contractId, c.contractId],
            ),
        );
    return where;
}

/** SQL odczytu korespondencji i przypisań. Bez logiki biznesowej: reguły widoczności składa Controller z `readableIds` i zakresu. */
export default class CorrespondenceRepository extends LetterDispatchRepository {
    private letterScope(user: UserData | undefined, scope: ProjectScope | undefined, alias = 'l') {
        if (!user || (scope && !scope.projectOurIds.length)) return '0';
        const access = letterListAccess(user, scope, 'CONTRACT');
        return `EXISTS (SELECT 1 ${access.from} WHERE Letters.Id=${alias}.Id AND ${access.where})`;
    }

    async visibleLetter(id: number, user: UserData | undefined, scope: ProjectScope | undefined, conn?: mysql.PoolConnection) {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id FROM Letters l WHERE l.Id=? AND ${this.letterScope(user, scope)}${conn ? ' FOR UPDATE' : ''}`,
            conn, [id]) as any[];
        return rows.length > 0;
    }

    /** Sprawy widoczne dla zakresu projektów (rola zakresowa) jako fragment SQL o sprawie `alias`; bez zakresu - wszystkie. */
    private caseScope(scope: ProjectScope | undefined, alias: string): string {
        if (!scope) return '1';
        if (!scope.projectOurIds.length) return '0';
        return mysql.format(
            `EXISTS (SELECT 1 FROM Milestones sm JOIN Contracts sk ON sk.Id = sm.ContractId WHERE sm.Id = ${alias}.MilestoneId AND sk.ProjectOurId IN (?))`,
            [scope.projectOurIds],
        );
    }

    /** Warunek: wiadomość ma położenie w czytelnej skrzynce (i spełnia filtry skrzynki oraz folderu). */
    private locationExists(readableIds: number[], c: Partial<ListCriteria> | undefined, mode: 'list' | 'active' | 'history', linked?: string): string {
        const where = ['mm.IncomingMailId = im.Id', mysql.format('mm.MailboxId IN (?)', [readableIds])];
        if (c?.folder) where.push(mysql.format('mm.Direction = ?', [FOLDER_DIRECTION[c.folder]]));
        where.push(...mailboxFilters(c));
        // Wątek znika z listy, gdy wszystkie jego położenia usunięto z serwera i nie ma pisma.
        if (mode === 'active') where.push('mm.DeletedAt IS NULL');
        if (mode === 'list') where.push(`(mm.DeletedAt IS NULL OR EXISTS (SELECT 1 FROM ${lettersOfMail('hl', 'im.Id')} AND ${linked}))`);
        return `EXISTS (SELECT 1 FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId LEFT JOIN Projects p ON p.Id = mb.ProjectId
            LEFT JOIN Contracts k ON k.Id = mb.ContractId WHERE ${where.join(' AND ')})`;
    }

    /** Każda wartość formatowana tu dokładnie raz; wynik nie może już przejść przez drugie `mysql.format` (fraza może mieć `?`). */
    private criteriaSql(c: ListCriteria, readableIds: number[], scope: ProjectScope | undefined, user: UserData | undefined): string {
        const parts = [this.locationExists(readableIds, c, 'list', this.letterScope(user, scope, 'hl'))];
        if (c.folder === 'ATTENTION')
            parts.push('im.Date >= (UTC_TIMESTAMP() - INTERVAL 30 DAY)', 'im.CaseId IS NULL', `NOT EXISTS (SELECT 1 FROM ${lettersOfMail('al', 'im.Id')} AND ${this.letterScope(user, scope, 'al')})`);
        // Sprawa i pismo tylko z zakresu wołającego, jak w szukaniu: filtr nie może zdradzić powiązania z cudzą sprawą.
        if (c.caseId)
            parts.push(
                `(EXISTS (SELECT 1 FROM Cases fc WHERE fc.Id = im.CaseId AND ${mysql.format('fc.Id = ?', [c.caseId])} AND ${this.caseScope(scope, 'fc')})
                OR EXISTS (SELECT 1 FROM Letters_Cases clc JOIN Cases fcc ON fcc.Id = clc.CaseId JOIN ${lettersOfMail('cl', 'im.Id')}
                    AND clc.LetterId = cl.Id AND ${mysql.format('clc.CaseId = ?', [c.caseId])} AND ${this.letterScope(user, scope, 'cl')} AND ${this.caseScope(scope, 'fcc')}))`,
            );
        if (c.dateFrom) parts.push(mysql.format('im.Date >= ?', [c.dateFrom]));
        if (c.dateTo) parts.push(mysql.format('im.Date < (? + INTERVAL 1 DAY)', [c.dateTo]));
        if (c.searchText) {
            const like = mysql.escape(`%${escapeLike(c.searchText)}%`);
            // shortcut: LIKE po pełnej tabeli; przejść na FULLTEXT + LIKE dla numerów, gdy >50 tys. wierszy albo p95 > 1 s
            // Numery pism i nazwy spraw tylko z rekordów, które wołający widzi (zakres projektów roli).
            // Adresaci tylko z kopii w czytelnych skrzynkach (przy wskazanej skrzynce - z niej), nie ze wspólnych pól wiadomości.
            const copies = [mysql.format('rm.MailboxId IN (?)', [readableIds]), ...(c.mailboxId ? [mysql.format('rm.MailboxId = ?', [c.mailboxId])] : [])].join(' AND ');
            parts.push(
                `(im.Subject LIKE ${like} OR im.Body LIKE ${like} OR im.\`From\` LIKE ${like} OR im.Attachments LIKE ${like}
                OR EXISTS (SELECT 1 FROM MailboxMessages rm WHERE rm.IncomingMailId = im.Id AND ${copies} AND (rm.ToText LIKE ${like} OR rm.CcText LIKE ${like}))
                OR EXISTS (SELECT 1 FROM ${lettersOfMail('sl', 'im.Id')} AND sl.Number LIKE ${like} AND ${this.letterScope(user, scope, 'sl')})
                OR EXISTS (SELECT 1 FROM Cases sc WHERE sc.Id = im.CaseId AND (sc.Name LIKE ${like} OR CAST(sc.Number AS CHAR) LIKE ${like}) AND ${this.caseScope(scope, 'sc')})
                OR EXISTS (SELECT 1 FROM Letters_Cases tlc JOIN Cases tc ON tc.Id = tlc.CaseId JOIN ${lettersOfMail('tl', 'im.Id')}
                    AND tlc.LetterId = tl.Id AND (tc.Name LIKE ${like} OR CAST(tc.Number AS CHAR) LIKE ${like}) AND ${this.letterScope(user, scope, 'tl')} AND ${this.caseScope(scope, 'tc')}))`,
            );
        }
        return parts.join(' AND ');
    }

    /** Najnowsza wiadomość każdego wątku spełniająca kryteria (grupy kryteriów łączone przez OR, ograniczenie do czytelnych skrzynek poza grupą). */
    async listThreads(groups: ListCriteria[], readableIds: number[], scope: ProjectScope | undefined, limit: number, user: UserData | undefined): Promise<MessageRow[]> {
        if (!readableIds.length || !groups.length) return [];
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Nieprawidłowy limit listy.');
        const or = groups.map((g) => `(${this.criteriaSql(g, readableIds, scope, user)})`).join(' OR ');
        const sql = `SELECT t.* FROM (
            SELECT ${MESSAGE_COLUMNS},
                ROW_NUMBER() OVER (PARTITION BY ${THREAD} ORDER BY im.Date DESC, im.Id DESC) AS rn,
                COUNT(*) OVER (PARTITION BY ${THREAD}) AS messagesInThread
            FROM IncomingMails im
            WHERE NOT ${hiddenMailSql} AND ${visible(user, privateMail('im'))} AND (${or}) AND ${this.locationExists(readableIds, undefined, 'history')}
        ) t WHERE t.rn = 1 ORDER BY t.date DESC, t.id DESC LIMIT ${limit}`;
        // Bez parametrów: fragmenty są już sformatowane, drugie formatowanie wstawiłoby wartości w `?` z frazy użytkownika.
        return this.mapMessages((await ToolsDb.getQueryCallbackAsync(sql)) as any[]);
    }

    /** Wiadomości wątku, do którego należy `id`, tylko te z położeniem w czytelnej skrzynce; rosnąco po dacie. */
    async threadMessages(id: number, readableIds: number[], user?: UserData): Promise<MessageRow[]> {
        if (!readableIds.length) return [];
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${MESSAGE_COLUMNS}, im.Body AS body, im.Html AS html,
                (im.IsHidden=0 AND ${unprotected}) canHide, ${hiddenMailSql} hidden FROM IncomingMails im
             WHERE ${visible(user, privateMail('im'))} AND (im.Id=${mysql.escape(id)} OR NOT ${hiddenMailSql}) AND ${THREAD} = (SELECT ${threadOf('x')} FROM IncomingMails x WHERE ${mysql.format('x.Id = ?', [id])})
               AND ${this.locationExists(readableIds, undefined, 'history')}
             ORDER BY im.Date ASC, im.Id ASC`,
        )) as any[];
        return this.mapMessages(rows);
    }

    async setConfidential(conn: mysql.PoolConnection, id: number, readable: number[], person: number, value: boolean) {
        if (!readable.length) return false;
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
            `SELECT COALESCE(im.ThreadKey, im.MessageId) threadKey FROM IncomingMails im WHERE im.Id=? AND ${this.locationExists(readable, undefined, 'history')} FOR UPDATE`, [id]);
        if (!rows.length) return false;
        await setThreadPrivacy(conn, rows[0].threadKey, value, person);
        return true;
    }

    async setHidden(id: number, readableIds: number[], person: number, hidden: boolean, user?: UserData) {
        if (!readableIds.length) return false;
        const action = hidden ? 'Hidden' : 'Restored';
        const result = await ToolsDb.getQueryCallbackAsync(
            `UPDATE IncomingMails im SET IsHidden=?, ${action}By=?, ${action}At=UTC_TIMESTAMP(3)
             WHERE ${visible(user, privateMail('im'))} AND im.Id=? AND im.IsHidden<>? AND ${this.locationExists(readableIds, undefined, 'active')}
             ${hidden ? 'AND ' + unprotected : ''}`, undefined, [Number(hidden), person, id, Number(hidden)]);
        return (result as mysql.ResultSetHeader).affectedRows === 1;
    }

    /** „Przejrzane” obejmuje wątek do tej wiadomości włącznie: nowsza wiadomość wraca do kolejki. Cofnięcie zdejmuje tylko tę samą decyzję. */
    async setReviewed(id: number, readableIds: number[], person: number, reviewed: boolean, user?: UserData) {
        if (!readableIds.length) return false;
        const allowed = visible(user, privateMail('im')) + ' AND ' + this.locationExists(readableIds, undefined, 'active');
        const thread = 'COALESCE(im.ThreadKey,im.MessageId)=COALESCE(base.ThreadKey,base.MessageId)';
        const result = await ToolsDb.getQueryCallbackAsync(reviewed
            ? `UPDATE IncomingMails im JOIN IncomingMails base ON base.Id=? SET im.ReviewedBy=?, im.ReviewedAt=UTC_TIMESTAMP(3)
                WHERE im.ReviewedAt IS NULL AND ${thread} AND im.Date<=base.Date AND ${allowed}`
            : `UPDATE IncomingMails im JOIN (SELECT Id,ThreadKey,MessageId,ReviewedBy,ReviewedAt FROM IncomingMails WHERE Id=?) base
                SET im.ReviewedBy=NULL, im.ReviewedAt=NULL
                WHERE ${thread} AND im.ReviewedAt=base.ReviewedAt AND im.ReviewedBy=base.ReviewedBy AND ${allowed}`,
            undefined, reviewed ? [id, person] : [id]);
        return (result as mysql.ResultSetHeader).affectedRows > 0;
    }

    async setLetterReviewed(id: number, person: number, reviewed: boolean) {
        await ToolsDb.getQueryCallbackAsync(reviewed
            ? 'UPDATE Letters SET ReviewedBy=?, ReviewedAt=UTC_TIMESTAMP(3) WHERE Id=? AND ReviewedAt IS NULL'
            : 'UPDATE Letters SET ReviewedBy=NULL, ReviewedAt=NULL WHERE Id=?', undefined, reviewed ? [person, id] : [id]);
    }

    /** Pojedyncza wiadomość, o ile ma położenie w czytelnej skrzynce. */
    async visibleMessage(id: number, readableIds: number[], mode: 'active' | 'history' = 'history', user?: UserData): Promise<MessageRow | undefined> {
        if (!readableIds.length) return undefined;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT ${MESSAGE_COLUMNS} FROM IncomingMails im WHERE ${visible(user, privateMail('im'))} AND ${mysql.format('im.Id = ?', [id])} AND ${this.locationExists(readableIds, undefined, mode)}`,
        )) as any[];
        return this.mapMessages(rows)[0];
    }

    private mapMessages(rows: any[]): MessageRow[] {
        return rows.map((r) => ({ ...r, messagesInThread: r.messagesInThread === undefined ? undefined : Number(r.messagesInThread) }));
    }

    async locations(ids: number[], readableIds: number[], user?: UserData): Promise<LocationRow[]> {
        if (!ids.length || !readableIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT Id AS locationId, IncomingMailId AS incomingMailId, MailboxId AS mailboxId, Folder AS folder, Direction AS direction, DeletedAt AS deletedAt,
                RecipientAddresses AS recipientAddresses, ToText AS toText, CcText AS ccText
             FROM MailboxMessages WHERE ${visible(user, privateMailId('MailboxMessages.IncomingMailId'))} AND IncomingMailId IN (?) AND MailboxId IN (?) ORDER BY DeletedAt IS NOT NULL, Id`,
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

    /** Skrzynki synchronizowane (z hasłem PS, przypisane do projektu albo kontraktu) w zawężeniu ekranu, tylko czytelne. */
    async syncableInScope(readableIds: number[], scope: MailboxScope): Promise<{ mailboxId: number; address: string; projectOurId: string; autoSync: boolean }[]> {
        if (!readableIds.length) return [];
        const where = [
            mysql.format('mb.Id IN (?)', [readableIds]),
            "mb.StatusCode = 'ACTIVE' AND mb.PasswordVersion IS NOT NULL AND (mb.ProjectId IS NOT NULL OR mb.ContractId IS NOT NULL)",
            ...mailboxFilters(scope),
        ];
        // Skrzynka kontraktu przed skrzynką projektu: ekran bierze nadawcę w tej kolejności, tak jak wysyłka pisma.
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Address AS address, COALESCE(p.OurId, k.ProjectOurId) AS projectOurId, mb.AutoSync AS autoSync
             FROM Mailboxes mb LEFT JOIN Projects p ON p.Id = mb.ProjectId
             LEFT JOIN Contracts k ON k.Id = mb.ContractId WHERE ${where.join(' AND ')} ORDER BY mb.ContractId IS NULL, mb.Address`,
        )) as any[];
        return rows.map((row) => ({ ...row, autoSync: !!row.autoSync }));
    }

    /** Jedno zapytanie stanu dla synchronizacji i ekranu (MailboxMessageRepository.statuses). */
    async syncStates(mailboxIds: number[]): Promise<MailboxStatus[]> {
        return new MailboxMessageRepository().statuses(mailboxIds);
    }

    /** Pisma maili: powiązane wprost i odziedziczone w rozmowie. Kolejność złączeń stała, bo baza potrafi zacząć od wszystkich spraw. */
    async letters(ids: number[], scope: ProjectScope | undefined, user: UserData | undefined): Promise<(MailLetter & { incomingMailId: number; envelopeLocked: boolean })[]> {
        if (!ids.length) return [];
        // Fragment zakresu doklejany po formatowaniu: sformatowany SQL nie przechodzi drugiego formatowania.
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `${mysql.format(`SELECT STRAIGHT_JOIN im.Id AS incomingMailId, l.Id AS id, l.Number AS number, t.mailId AS mailId, t.role AS role,
                (im.Id=${envelopeOf('l.Id')} AND EXISTS (SELECT 1 FROM MailDispatches d WHERE d.LetterId=l.Id
                    AND (d.Attempt>0 OR d.State IN ('SENT','SENDING','TO_CLARIFY')))) AS locked
                FROM IncomingMails im JOIN (${threadLinksSql}) t ON t.threadKey=${THREAD} JOIN Letters l ON l.Id=t.letterId
                WHERE im.Id IN (?)`, [ids])}
             AND ${this.letterScope(user, scope)}`,
        )) as any[];
        return ids.flatMap((id) => {
            const own = rows.filter((row) => row.incomingMailId === id);
            return mailLetters(id, own).map((letter) => ({ ...letter, incomingMailId: id, envelopeLocked: own.some((row) => row.id === letter.id && !!Number(row.locked)) }));
        });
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
             LEFT JOIN Cases par ON par.Id = ca.ParentCaseId WHERE ${mysql.format('ca.Id IN (?)', [ids])} ${scoped}`,
        )) as any[];
    }

    /** Pisma wiadomości dla szczegółów: id wiadomości -> sprawy pism nie są potrzebne, tylko numery. */
    async caseIdsOfLetters(letterIds: number[]): Promise<{ letterId: number; caseId: number }[]> {
        if (!letterIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync('SELECT LetterId AS letterId, CaseId AS caseId FROM Letters_Cases WHERE LetterId IN (?)', undefined, [letterIds])) as any[];
    }

    /** Kandydaci dla `matchSentLetter`: nasze pisma projektu skrzynki z ostatnich 60 dni przed datą maila. */
    async sentCandidates(projectDbId: number, mailDay: string, scope: ProjectScope | undefined, user: UserData | undefined, conn?: mysql.PoolConnection): Promise<SentCandidateRow[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id AS id, l.Number AS number, DATE_FORMAT(l.CreationDate, '%Y-%m-%d') AS creationDay, l.Status AS status,
                (SELECT GROUP_CONCAT(lk.IncomingMailId) FROM Letters_Mails lk WHERE lk.LetterId = l.Id AND lk.Role = 'CARRIES') AS mailIds,
                GROUP_CONCAT(DISTINCT NULLIF(TRIM(e.Email), '') SEPARATOR ';') AS emails
             FROM Letters l LEFT JOIN Letters_Entities le ON le.LetterId = l.Id AND le.LetterRole = 'MAIN' LEFT JOIN Entities e ON e.Id = le.EntityId
             WHERE l.IsOur = 1 AND ${mysql.format('l.ProjectId = ? AND l.CreationDate >= (? - INTERVAL 60 DAY)', [projectDbId, mailDay])}
               AND ${this.letterScope(user, scope)} GROUP BY l.Id`,
            conn,
        )) as any[];
        return rows.map((r) => ({
            id: r.id,
            number: String(r.number ?? ''),
            creationDay: r.creationDay,
            status: r.status ?? '',
            mailIds: String(r.mailIds ?? '').split(',').filter(Boolean).map(Number),
            entityEmails: String(r.emails ?? '').split(/[;,\s]+/).filter((e) => e.includes('@')),
        }));
    }

    /** Położenie nieusunięte w czytelnej skrzynce, z danymi do zalogowania na serwer poczty. */
    async attachmentTarget(id: number, readableIds: number[], user?: UserData): Promise<AttachmentTarget | undefined> {
        if (!readableIds.length) return undefined;
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Code AS code, mb.Address AS address, mb.PasswordVersion AS passwordVersion, mm.Folder AS folder,
                mm.UidValidity AS uidValidity, mm.Uid AS uid
             FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId
             WHERE ${visible(user, privateMailId('mm.IncomingMailId'))} AND mm.IncomingMailId = ? AND mm.MailboxId IN (?) AND mm.DeletedAt IS NULL AND mb.StatusCode = 'ACTIVE' AND mb.PasswordVersion IS NOT NULL
             ORDER BY mm.Id LIMIT 1`,
            undefined,
            [id, readableIds],
        )) as any[];
        return rows[0] && { ...rows[0], uidValidity: String(rows[0].uidValidity), uid: Number(rows[0].uid) };
    }

    async attachmentsJson(id: number, user?: UserData): Promise<string | null> {
        const rows = (await ToolsDb.getQueryCallbackAsync(`SELECT Attachments FROM IncomingMails WHERE Id = ? AND ${visible(user, privateMail('IncomingMails'))}`, undefined, [id])) as any[];
        return rows[0]?.Attachments ?? null;
    }

    async setCase(id: number, caseId: number | null): Promise<void> {
        await ToolsDb.getQueryCallbackAsync('UPDATE IncomingMails SET CaseId = ?, CaseManuallySet=1 WHERE Id = ?', undefined, [caseId, id]);
    }

    async linkLetter(letterId: number, mailId: number, role: LetterMailRole, person: number, conn: mysql.PoolConnection): Promise<void> {
        await linkLetterMail(conn, letterId, mailId, role, person);
    }

    async unlinkLetter(letterId: number, mailId: number, conn: mysql.PoolConnection): Promise<boolean> {
        return unlinkLetterMail(conn, letterId, mailId);
    }

    /** Maile niosące pismo; pierwszy jest kopertą. */
    async mailsOfLetter(letterId: number, conn?: mysql.PoolConnection): Promise<number[]> {
        return mailsOfLetter(conn ?? ToolsDb.pool, letterId);
    }

    async forbiddenEnvelope(mailId: number, letterId?: number, conn?: mysql.PoolConnection) {
        const [row] = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${dispatchCopySql} AS psCopy FROM IncomingMails im
             WHERE im.Id=? AND (? IS NULL OR EXISTS (SELECT 1 FROM Letters WHERE Id=? AND IsOur=1))`,
            conn, [mailId, letterId ?? null, letterId ?? null]) as { psCopy: number }[];
        return !!Number(row?.psCopy);
    }

    /**
     * Czy mail jest korespondencją skrzynki (a nie starą kopertą skilla): ma położenie na serwerze albo założyła go
     * synchronizacja. Drugi warunek trzyma ochronę także wtedy, gdy położenia zniknęły (zmiana UIDVALIDITY, usunięta skrzynka).
     */
    async mailProtected(id: number): Promise<boolean> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            'SELECT 1 FROM IncomingMails im WHERE im.Id = ? AND (im.SyncStatus IS NOT NULL OR EXISTS (SELECT 1 FROM MailboxMessages mm WHERE mm.IncomingMailId = im.Id))',
            undefined,
            [id],
        )) as any[];
        return rows.length > 0;
    }

    /** Położenia maila z kodem skrzynki (POST /incomingMail przy duplikacie); `readableIds` null = wszystkie (agent systemowy). */
    async mailCopies(id: number, readableIds: number[] | null, user?: UserData): Promise<{ locationId: number; mailboxId: number; toText: string | null; code: string }[]> {
        if (readableIds && !readableIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT mm.Id AS locationId, mm.MailboxId AS mailboxId, mm.ToText AS toText, mb.Code AS code
             FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId WHERE ${visible(user, privateMailId('mm.IncomingMailId'))} AND mm.IncomingMailId = ?${readableIds ? ' AND mm.MailboxId IN (?)' : ''}`,
            undefined,
            readableIds ? [id, readableIds] : [id],
        )) as any[];
    }

    async mailReadable(id: number, readableIds: number[], user?: UserData): Promise<boolean> {
        return !!(await this.visibleMessage(id, readableIds, 'history', user));
    }

    // ---- confirmSent: wywoływane w jednej transakcji z Controllera

    /** Wszystkie kopie w Wysłanych czytelnych skrzynek (przed zawężeniem do projektu pisma); wybór jednej - `pickOutLocation`. */
    async visibleOutLocations(conn: mysql.PoolConnection, mailId: number, readableIds: number[], user?: UserData): Promise<(MailboxRow & LocationRow)[]> {
        if (!readableIds.length) return [];
        return (await ToolsDb.getQueryCallbackAsync(
            `SELECT mb.Id AS mailboxId, mb.Address AS address, mb.ProjectId AS projectId, mb.ContractId AS contractId,
                COALESCE(p.OurId, k.ProjectOurId) AS projectOurId, COALESCE(mb.ProjectId, pk.Id) AS projectDbId,
                mm.Id AS locationId, mm.IncomingMailId AS incomingMailId, mm.Folder AS folder, mm.Direction AS direction, mm.DeletedAt AS deletedAt,
                mm.RecipientAddresses AS recipientAddresses, mm.ToText AS toText, mm.CcText AS ccText
             FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id = mm.MailboxId LEFT JOIN Projects p ON p.Id = mb.ProjectId
             LEFT JOIN Contracts k ON k.Id = mb.ContractId LEFT JOIN Projects pk ON pk.OurId = k.ProjectOurId
             WHERE ${visible(user, privateMailId('mm.IncomingMailId'))} AND mm.IncomingMailId = ? AND mm.Direction = 'OUT' AND mm.DeletedAt IS NULL AND mm.MailboxId IN (?) ORDER BY mm.Id`,
            conn,
            [mailId, readableIds],
        )) as any[];
    }

    async mailForMatch(mailId: number, conn?: mysql.PoolConnection, user?: UserData) {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT im.Id AS id, im.Date AS date, im.Subject AS subject, im.Attachments AS attachments, ${dispatchCopySql} AS psCopy
             FROM IncomingMails im WHERE im.Id = ? AND ${visible(user, privateMail('im'))}`,
            conn,
            [mailId],
        )) as any[];
        return rows[0] as { id: number; date: Date; subject: string; attachments: string | null; psCopy?: number } | undefined;
    }
}
