import { letterReference, privateDispatch, privateLetter, privateMail, visible } from '../../mailboxes/mailPrivacy';
import { caseLabel } from './caseLabel';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { makeProjectScopeCondition } from '../../tools/ProjectScope';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import { letterListAccess } from '../letterListAccess';
import { envelopeOf, mailLetters, threadLinksSql, threadOf } from '../letterMails';
import LetterRepository from '../LetterRepository';
import { activeLocationSql, deliveryTimeSql, dispatchBoxesSql, restorable } from '../mailDispatches/MailDispatchRepository';
import { escapeLike, hiddenMailSql, mailboxFilters } from './CorrespondenceRepository';
import { CaseData, EntityData } from '../../types/types';
import { Candidate, FeedRequest } from './feedPage';

/** shortcut: starsze „Wymaga odpowiedzi” to nieaktualne statusy; znieść granicę po ich uporządkowaniu w rejestrze. */
const LETTER_QUEUE_DAYS = 90;

const sourceAccess = `(d.SourceMailId IS NULL OR EXISTS (SELECT 1 FROM MailboxMessages
                WHERE ${activeLocationSql('d.SourceMailId', 'd.MailboxId')}))`;

// Brak fizycznego rekordu odpina tylko tę zależność. Istniejący rekord nadal podlega zakresowi.
const caseRef = '(SELECT Id FROM Cases WHERE Id=d.CaseId)';
const contractRef = '(SELECT Id FROM Contracts WHERE Id=d.ContractId)';
function contextAccess(scope?: ProjectScope) {
    return `((${caseRef} IS NULL AND ${contractRef} IS NULL) OR EXISTS (
        SELECT 1 FROM Contracts dk JOIN Projects dp ON dp.OurId=dk.ProjectOurId
        WHERE dp.Id=b.projectId AND ${makeProjectScopeCondition('dk.ProjectOurId', scope)}
        AND (b.contractId IS NULL OR dk.Id=b.contractId) AND (${contractRef} IS NULL OR dk.Id=d.ContractId)
        AND (${caseRef} IS NULL OR EXISTS (SELECT 1 FROM Cases dc JOIN Milestones dm ON dm.Id=dc.MilestoneId
            WHERE dc.Id=d.CaseId AND dm.ContractId=dk.Id))))`;
}

// Oba liczniki mają ten sam zakres, niezależnie od strony i filtrów.
export async function countDrafts(user: UserData, scope: ProjectScope | undefined, pilot: number[]) {
    if (!pilot.length) return { myDraftCount: 0, draftCount: 0 };
    const sql = `SELECT COUNT(*) draftCount, COUNT(IF(d.CreatedBy=${mysql.escape(user.enviId)},1,NULL)) myDraftCount
        ${draftsFrom(user, scope, pilot)}`;
    const rows = await ToolsDb.getQueryCallbackAsync(sql) as mysql.RowDataPacket[];
    return { myDraftCount: Number(rows[0].myDraftCount), draftCount: Number(rows[0].draftCount) };
}

function draftsFrom(user: UserData, scope: ProjectScope | undefined, pilot: number[]) {
    const access = letterListAccess(user, scope, 'CONTRACT');
    const linked = (field: string, own?: number) => `(d.${field} IS NULL OR EXISTS (
        SELECT 1 ${access.from}
        WHERE Letters.Id=d.${field} AND Letters.ProjectId=b.projectId ${own == null ? '' : 'AND Letters.IsOur=' + own}
        AND ${access.where} AND (b.contractId IS NULL OR Contracts.Id=b.contractId)))`;
    return `FROM MailDispatches d WHERE ${visible(user, privateDispatch('d'))} AND d.DeletedAt IS NULL AND d.State='DRAFT' AND d.IncomingMailId IS NULL
        AND ${mysql.format('d.MailboxId IN (?)', [pilot])} AND ${sourceAccess}
        AND EXISTS (SELECT 1 FROM (${mysql.format(dispatchBoxesSql, [pilot])}) b
            WHERE b.id=d.MailboxId AND BINARY b.address=BINARY d.FromAddress
            AND ${contextAccess(scope)} AND ${linked('RegardingLetterId')} AND ${linked('LetterId', 1)} AND ${linked('RepliesToLetterId', 0)})`;
}

export async function letterDraftCounts(user: UserData, scope: ProjectScope | undefined, pilot: number[], ids: number[]) {
    const linked = 'COALESCE(d.LetterId,d.RegardingLetterId)';
    const sql = `SELECT ${linked} letterId, COUNT(*) total ${draftsFrom(user, scope, pilot)}
        AND ${mysql.format(linked + ' IN (?)', [ids])} GROUP BY ${linked}`;
    const rows = await ToolsDb.getQueryCallbackAsync(sql) as mysql.RowDataPacket[];
    return new Map(rows.map(row => [Number(row.letterId), Number(row.total)]));
}

// Jeden odczyt: potwierdzenie kopii nie może wypaść między odczytem wysyłek i maili.
// `mailLinks` rozpoznaje koperty na wszystkich dostępnych pismach, także tych, które filtry usunęły z wyniku.
export async function feedCandidates(user: UserData, scope: ProjectScope | undefined, ids: number[], pilot: number[], q: FeedRequest) {
    const access = letterListAccess(user, scope, 'CONTRACT');
    // Te same warunki co w rejestrze, więc wspólna lista nie może znaleźć mniej pism.
    const register = new LetterRepository();
    const linked = q.related || q.topicId || q.topics;
    const mine = q.projectOurIds && mysql.format('Contracts.ProjectOurId IN (?)', [q.projectOurIds]);
    const letterHit = (mine ? mine + ' AND ' : '') + '(' + register.makeAndConditions({ _case: q.caseId ? { id: q.caseId } as CaseData : undefined, contractId: q.contractId,
        projectId: q.projectOurId, creationDateFrom: q.dateFrom, creationDateTo: q.dateTo, statuses: q.statuses,
        _entities: q.entityIds?.map(id => ({ id } as EntityData)), approvedDocumentationFilter: q.documentation }) + ')';
    const caseHit = [
        mine,
        q.caseId && mysql.format('Cases.Id = ?', [q.caseId]),
        q.contractId && mysql.format('Contracts.Id = ?', [q.contractId]),
        q.projectOurId && mysql.format('Contracts.ProjectOurId = ?', [q.projectOurId]),
    ].filter(Boolean).join(' AND ') || '1';
    const words = q.searchText?.split(/\s+/).filter(Boolean) ?? [];
    const match = (...fields: string[]) => words.map(word =>
        '(' + fields.map(f => f + ' LIKE ' + mysql.escape('%' + escapeLike(word) + '%')).join(' OR ') + ')').join(' AND ') || '1';
    const boxMatch = q.caseId ? '0' : mailboxFilters(q).join(' AND ') || '1';
    // Baza oddaje tylko to, z czego feedPage złoży listę: pasujące pisma i maile, ich koperty i kopie wysyłek.
    // „Pokaż powiązane”, sprawy z tablicy i podgląd pisma potrzebują całego otoczenia.
    const narrowed = !linked && !q.letterId;
    const queued = q.filter === 'ATTENTION';
    const letterAttention = (alias: string) => `(${alias}.IsOur=0 AND ${alias}.Status='Wymaga odpowiedzi' AND ${alias}.ReviewedAt IS NULL AND ${alias}.RegistrationDate>=CURDATE()-INTERVAL ${LETTER_QUEUE_DAYS} DAY)`;
    // Warunek stoi w zbiorze pism, a nie dopiero na wyniku: inaczej każda lista składa najpierw cały rejestr.
    const letterRows = [
        q.letterId && mysql.format('Letters.Id=?', [q.letterId]),
        narrowed && letterHit,
        queued && `(${letterAttention('Letters')}${pilot.length ? " OR Letters.Id IN (SELECT LetterId FROM Letters_Mails WHERE Role='CARRIES' AND IncomingMailId IN (SELECT Id FROM sentCopies))" : ''})`,
    ].filter(Boolean).join(' AND ');
    // MariaDB liczy CTE od nowa przy każdym użyciu, a zbiór wszystkich pism jest najdroższy. Dlatego lista czyta
    // `accessibleLetters` raz, a maile i wysyłki dołączają `linkedLetters`: te same reguły, tylko pisma, na które coś wskazuje.
    const letters = (name: string, join = '', rows = '') => `${name}Hits AS (
        SELECT Letters.Id, MAX(${letterHit}) hit,
            MIN(Contracts.Id) contractId, MIN(Cases.Id) caseId, ${linked ? 'GROUP_CONCAT(DISTINCT Cases.Id)' : 'NULL'} caseIds
        ${access.from} ${join}
        WHERE ${access.where}${rows && ' AND ' + rows}
        GROUP BY Letters.Id
    ), ${name} AS (
        SELECT l.Id,l.ProjectId,l.IsOur,l.Number,l.Description,l.Status,l.RegistrationDate,l.CreationDate,
            ${envelopeOf('l.Id')} envelope,${linked ? letterReference(user, 'l.RelatedLetterNumber') : 'NULL'} RelatedLetterNumber,
            ${linked ? letterReference(user, 'l.ResponseIKNumber') : 'NULL'} ResponseIKNumber,l.ReviewedBy,l.ReviewedAt,a.hit,a.contractId,a.caseId,a.caseIds
        FROM Letters l JOIN ${name}Hits a ON a.Id=l.Id
    )`;
    const ctes = [`accessibleCases AS (
        SELECT Cases.Id, Cases.Name caseName, Cases.Number caseNumber, Cases.SubCaseNumber subCaseNumber, par.Number parentNumber,
            ct.Name typeName, ct.FolderNumber folderNumber, ct.IsUniquePerMilestone isUnique, Contracts.Id contractId, (${caseHit}) hit
        FROM Cases JOIN Milestones ON Milestones.Id=Cases.MilestoneId JOIN Contracts ON Contracts.Id=Milestones.ContractId
        JOIN CaseTypes ct ON ct.Id=Cases.TypeId LEFT JOIN Cases par ON par.Id=Cases.ParentCaseId
        WHERE ${makeProjectScopeCondition('Contracts.ProjectOurId', scope)}
    )`];
    if (pilot.length) ctes.push(`sentCopies AS (
        SELECT IncomingMailId Id FROM MailDispatches WHERE IncomingMailId IS NOT NULL
        UNION SELECT im.Id FROM MailDispatches d JOIN IncomingMails im ON im.MessageId=d.MessageId WHERE d.CopyState IN ('PENDING','FAILED')
    )`);
    ctes.push(letters('accessibleLetters', '', letterRows));
    if (ids.length) ctes.push(`pointed AS (
        SELECT LetterId Id FROM Letters_Mails
        ${pilot.length ? ['LetterId', 'RegardingLetterId', 'RepliesToLetterId'].flatMap(field => [field, 'Trash' + field])
            .map(field => `UNION SELECT ${field} FROM MailDispatches WHERE ${field} IS NOT NULL`).join(' ') : ''}
    )`, letters('linkedLetters', 'JOIN pointed ON pointed.Id=Letters.Id'));
    // Koperta stoi w wierszu swojego pisma, więc numer innego pisma z tego maila albo rozmowy nie może jej znaleźć: pokazałby nie to pismo.
    // `letters` ma też pisma z pozostałych wiadomości rozmowy; po ich numerach szuka się pozostałych maili. Inne kolumny liczą tylko własne powiązania maila.
    const envelope = 'k.mailId=im.Id AND k.mailId<=>l.envelope', other = 'k.mailId=im.Id AND NOT (k.mailId<=>l.envelope)';
    // Kolejność złączeń stała: przy 3 tys. maili ta wybierana przez bazę była do trzech razy wolniejsza.
    if (ids.length) ctes.push(`mailLinks AS (
        SELECT im.Id, MAX(IF(${envelope},l.hit,NULL)) hit, MAX(${envelope}) carried,
            MAX(${other}) linked, MIN(IF(${other},l.contractId,NULL)) contractId,
            IF(MAX(${envelope}),NULL,GROUP_CONCAT(CONCAT_WS(' ',l.Number,l.Description) SEPARATOR ' ')) txt,
            CONCAT('[',GROUP_CONCAT(JSON_OBJECT('id',l.Id,'number',l.Number,'mailId',k.mailId,'role',k.role)),']') letters
        FROM linkedLetters l STRAIGHT_JOIN (${threadLinksSql}) k ON k.letterId=l.Id STRAIGHT_JOIN IncomingMails im ON ${threadOf('im')}=k.threadKey GROUP BY im.Id
    )`);
    const reviewed = (alias: string) => `'reviewedAt',CONCAT(LEFT(DATE_FORMAT(${alias}.ReviewedAt,'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'),
                'reviewedByName',IF(${alias}.ReviewedAt IS NULL,NULL,NULLIF(TRIM(CONCAT_WS(' ',rv.Name,rv.Surname)),''))`;
    // Osobno i raz: pozostałe części zapytania dołączają pisma kilkakrotnie, a szukanie jest najdroższe.
    if (words.length) ctes.push(`letterText AS (
        SELECT DISTINCT Letters.Id ${access.from}
        LEFT JOIN (SELECT LetterId, MAX(Id) Id FROM LetterEvents GROUP BY LetterId) lastEvent ON lastEvent.LetterId=Letters.Id
        LEFT JOIN LetterEvents ev ON ev.Id=lastEvent.Id LEFT JOIN Persons LastEventEditor ON LastEventEditor.Id=ev.EditorId
        WHERE ${access.where} AND ${register.makeAndConditions({ searchText: q.searchText }, user)}
            ${narrowed && (mine || q.dateFrom || q.dateTo || q.projectOurId || q.contractId || q.caseId) ? 'AND Letters.Id IN (SELECT Id FROM accessibleLettersHits)' : ''}
    )`);
    const links = (json: string) => linked ? `JSON_OBJECT(${json})` : 'NULL';
    const parts = [`SELECT 'letter' kind,l.Id id,l.hit inScope,${words.length ? 'txt.Id IS NOT NULL' : '1'} textMatch,NULL numberMatch,NULL sentAt,NULL hiddenBy,NULL hiddenByName,NULL hiddenAt,
        ${ids.length ? 'l.envelope' : 'NULL'} mailId,NULL date,NULL thread,${letterAttention('l')} attention,NULL active,NULL copyId,NULL carried,
        JSON_OBJECT('confidential',${privateLetter('l')},'number',l.Number,'description',l.Description,'status',l.Status,'isOur',l.IsOur+0,
            'registrationDate',DATE_FORMAT(l.RegistrationDate,'%Y-%m-%d'),'creationDate',DATE_FORMAT(l.CreationDate,'%Y-%m-%d'),
            ${reviewed('l')}) data,
        ${links("'cases',l.caseIds,'project',l.ProjectId,'contract',l.contractId,'related',l.RelatedLetterNumber,'response',l.ResponseIKNumber,'mails',(SELECT GROUP_CONCAT(k.IncomingMailId) FROM Letters_Mails k WHERE k.LetterId=l.Id AND k.Role='CARRIES')")} links
        FROM accessibleLetters l LEFT JOIN Persons rv ON rv.Id=l.ReviewedBy ${words.length ? 'LEFT JOIN letterText txt ON txt.Id=l.Id' : ''}`];
    if (ids.length) {
        const mailText = match('im.Subject','im.Body','im.\`From\`','cp.ToText','cp.CcText','im.Attachments','mk.txt','ac.caseName','ac.typeName','ctx.txt','cp.projectOurId');
        const mailAttention = `(cp.Direction='IN' AND ac.Id IS NULL AND COALESCE(mk.linked,0)=0 AND im.ReviewedAt IS NULL AND im.Date>=cp.boxSince AND im.\`From\` NOT LIKE '%@envi.com.pl%'
            ${pilot.length ? `AND NOT EXISTS (SELECT 1 FROM MailDispatches answer WHERE ${visible(user, privateDispatch('answer'))} AND answer.SourceMailId=im.Id AND answer.State='SENT' AND answer.Kind IN ('REPLY','REPLY_ALL'))` : ''}
            AND NOT EXISTS (SELECT 1 FROM Topics_Mails tm JOIN IncomingMails filed ON filed.Id=tm.IncomingMailId
                WHERE filed.Id=im.Id OR (filed.ThreadKey=im.ThreadKey AND filed.Date>=im.Date))
            AND NOT EXISTS (SELECT 1 FROM IncomingMails later JOIN MailboxMessages lm ON lm.IncomingMailId=later.Id
                WHERE later.ThreadKey=im.ThreadKey AND later.Date>im.Date AND ${mysql.format('lm.MailboxId IN (?)', [ids])}
                AND (lm.Direction='OUT' OR later.\`From\` LIKE '%@envi.com.pl%')))`;
        const ownRow = ['ALL', 'MAIL', 'ATTENTION', 'HIDDEN'].includes(q.filter) && !q.onlyLetters;
        // Dzień zapasu z każdej strony: dokładną granicę doby liczy feedPage w czasie warszawskim.
        const own = [ '(cp.hit OR ac.hit)', 'COALESCE(mk.carried,0)=0', mailText,
            q.dateFrom && mysql.format('im.Date>=? - INTERVAL 1 DAY', [q.dateFrom]),
            q.dateTo && mysql.format('im.Date<? + INTERVAL 2 DAY', [q.dateTo]),
            queued && mailAttention,
        ].filter(Boolean).join(' AND ');
        const mailRows = narrowed ? `(${pilot.length ? 'im.Id IN (SELECT Id FROM sentCopies) OR ' : ''}mk.hit${ownRow ? ` OR (${own})` : ''})` : '1';
        // Kontrakt skrzynki, sprawy albo pisma: maila szuka się po tych samych danych kontraktu, które widać w wierszu.
        ctes.push(`contractText AS (
            SELECT c.Id, CONCAT_WS(' ',c.Number,c.Alias,c.Name,c.ProjectOurId,c.OurIdRelated,own.OurId,city.Name,
                (SELECT GROUP_CONCAT(CONCAT_WS(' ',e.Name,e.ShortName,e.Address) SEPARATOR ' ') FROM Contracts_Entities ce JOIN Entities e ON e.Id=ce.EntityId WHERE ce.ContractId=c.Id)) txt
            FROM Contracts c LEFT JOIN OurContractsData own ON own.Id=c.Id LEFT JOIN Cities city ON city.Id=own.CityId
            WHERE ${makeProjectScopeCondition('c.ProjectOurId', scope)}
        )`);
        ctes.push(`copies AS (
            SELECT mm.IncomingMailId,mm.MailboxId,mm.Direction,mm.DeletedAt,mm.ToText,mm.CcText,k.Id contractId,COALESCE(p.OurId,k.ProjectOurId) projectOurId,mb.CreatedAt boxSince,(${boxMatch}) hit,
                ROW_NUMBER() OVER (PARTITION BY mm.IncomingMailId ORDER BY mm.DeletedAt IS NULL DESC, (${boxMatch}) DESC, mm.Direction='IN' DESC, mm.Id) rn
            FROM MailboxMessages mm JOIN Mailboxes mb ON mb.Id=mm.MailboxId
            LEFT JOIN Projects p ON p.Id=mb.ProjectId LEFT JOIN Contracts k ON k.Id=mb.ContractId
            WHERE ${mysql.format('mm.MailboxId IN (?)', [ids])}
            ${q.letterId ? mysql.format(`AND mm.IncomingMailId IN (SELECT talk.Id FROM IncomingMails talk
                WHERE ${threadOf('talk')} IN (SELECT t.threadKey FROM (${threadLinksSql}) t WHERE t.letterId=?))`, [q.letterId]) : ''}
        )`);
        parts.push(`SELECT 'mail', im.Id,(cp.hit OR ac.hit),(${mailText}),
            NULL,NULL,im.HiddenBy,NULLIF(TRIM(CONCAT_WS(' ',h.Name,h.Surname)),''),IF(im.IsHidden,im.HiddenAt,NULL),NULL,im.Date,${threadOf('im')},
            ${mailAttention},cp.DeletedAt IS NULL,NULL,COALESCE(mk.carried,0),
            JSON_OBJECT('confidential',${privateMail('im')},'subject',im.Subject,'from',im.\`From\`,'snippet',LEFT(im.Body,180),'direction',cp.Direction,'mailboxId',cp.MailboxId,
                'to',cp.ToText,'cc',cp.CcText,'contextCaseId',ac.Id,'contextContractId',ctx.Id,'projectOurId',cp.projectOurId,
                'letters',JSON_EXTRACT(mk.letters,'$'),
                ${reviewed('im')}),
            ${links("'cases',ac.Id")}
            FROM IncomingMails im LEFT JOIN Persons h ON h.Id=im.HiddenBy LEFT JOIN Persons rv ON rv.Id=im.ReviewedBy LEFT JOIN mailLinks mk ON mk.Id=im.Id JOIN copies cp ON cp.IncomingMailId=im.Id AND cp.rn=1
            LEFT JOIN accessibleCases ac ON ac.Id=im.CaseId
            LEFT JOIN contractText ctx ON ctx.Id=COALESCE(ac.contractId,mk.contractId,cp.contractId)
            WHERE ${q.filter === 'HIDDEN' ? '' : 'NOT '}${hiddenMailSql} AND ${visible(user, privateMail('im'))} AND ${mailRows}`);
    }
    if (pilot.length) {
        ctes.push(`boxes AS (${mysql.format(dispatchBoxesSql, [pilot])})`);
        const ref = (field: string) => q.filter === 'TRASH' ? `COALESCE(d.${field},d.Trash${field})` : 'd.' + field;
        const linkedLetter = (alias: string, field: string, own?: number) => `LEFT JOIN linkedLetters ${alias}
            ON ${alias}.Id=${ref(field)} AND ${alias}.ProjectId=b.projectId ${own == null ? '' : 'AND ' + alias + '.IsOur=' + own}
            AND (b.contractId IS NULL OR EXISTS (SELECT 1 FROM Letters_Cases lc JOIN accessibleCases ac ON ac.Id=lc.CaseId
                WHERE lc.LetterId=${alias}.Id AND ac.contractId=b.contractId))`;
        parts.push(`SELECT 'dispatch',d.Id,(l.hit OR work.hit OR assigned.hit OR src.hit OR (${boxMatch})),(${match('d.Subject','d.BodyText','d.ToAddresses','d.CcAddresses','d.FromAddress','assigned.caseName','assigned.typeName','txt.txt')}),(${match('l.Number','work.Number')}),
            ${deliveryTimeSql},NULL,NULL,NULL,NULL,COALESCE(IF(d.State='SENDING',d.ClaimedAt,NULL),d.SentAt,d.UpdatedAt,d.CreatedAt,CAST('1970-01-01' AS DATETIME)),NULL,NULL,NULL,
            COALESCE(d.IncomingMailId, (
                SELECT MIN(sent.Id) FROM IncomingMails sent
                WHERE d.CopyState IN ('PENDING','FAILED') AND sent.MessageId=d.MessageId
                  AND BINARY sent.MessageId=BINARY d.MessageId
                  AND EXISTS (SELECT 1 FROM MailboxMessages
                    WHERE ${activeLocationSql('sent.Id', 'd.MailboxId')} AND Direction='OUT')
                HAVING COUNT(*)=1
            )),NULL,
            JSON_OBJECT('confidential',${privateDispatch('d')},'attempt',d.Attempt,'subject',d.Subject,'mailboxId',d.MailboxId,'state',d.State,'copyState',d.CopyState,
                'fromAddress',b.address,'caseInfo',JSON_OBJECT('name',assigned.caseName,'number',assigned.caseNumber,
                'parentNumber',assigned.parentNumber,'subCaseNumber',assigned.subCaseNumber,'typeName',assigned.typeName,
                'folderNumber',assigned.folderNumber,'isUnique',assigned.isUnique),
                'contractNumber',COALESCE(ownData.OurId,ctx.Number,ctx.Alias),'contractName',ctx.Name,
                'letterDescription',l.Description,'regardingLetterDescription',work.Description,
                'createdBy',d.CreatedBy,'author',CONCAT_WS(' ',u.Name,u.Surname),'letterId',l.Id,'letterNumber',l.Number,
                'regardingLetterId',work.Id,'regardingLetterNumber',work.Number,'caseId',${caseRef},'contractId',${contractRef},
                'kind',d.Kind,'to',JSON_EXTRACT(d.ToAddresses,'$'),
                'cc',JSON_EXTRACT(d.CcAddresses,'$'),
                'createdAt',DATE_FORMAT(d.CreatedAt,'%Y-%m-%dT%H:%i:%s.000Z'),
                'updatedAt',DATE_FORMAT(d.UpdatedAt,'%Y-%m-%dT%H:%i:%s.000Z'),
                'version',d.Version,'isByAgent',d.IsByAgent,'updatedBy',d.UpdatedBy,'editor',CONCAT_WS(' ',ed.Name,ed.Surname),
                'deletedBy',d.DeletedBy,'deletedByName',CONCAT_WS(' ',del.Name,del.Surname),
                'deletedAt',CONCAT(LEFT(DATE_FORMAT(d.DeletedAt,'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'),
                'contextCaseId',COALESCE(assigned.Id,l.caseId,work.caseId,src.Id),'contextContractId',ctx.Id,'projectOurId',COALESCE(p.OurId,k.ProjectOurId)),
            ${links("'cases',COALESCE(assigned.Id,src.Id),'letter',l.Id,'regarding',work.Id,'replies',reply.Id,'source',d.SourceMailId")}
            FROM MailDispatches d JOIN boxes b ON b.id=d.MailboxId AND BINARY b.address=BINARY d.FromAddress
            JOIN Mailboxes mb ON mb.Id=b.id LEFT JOIN Projects p ON p.Id=mb.ProjectId LEFT JOIN Contracts k ON k.Id=mb.ContractId
            LEFT JOIN Persons u ON u.Id=d.CreatedBy LEFT JOIN Persons ed ON ed.Id=d.UpdatedBy
            LEFT JOIN Persons del ON del.Id=d.DeletedBy LEFT JOIN accessibleCases assigned ON assigned.Id=d.CaseId
            ${linkedLetter('work','RegardingLetterId')}
            ${linkedLetter('l','LetterId',1)} ${linkedLetter('reply','RepliesToLetterId',0)}
            LEFT JOIN IncomingMails im ON im.Id=d.SourceMailId LEFT JOIN accessibleCases src ON src.Id=im.CaseId
            LEFT JOIN Contracts ctx ON ctx.Id=COALESCE(${contractRef},assigned.contractId,l.contractId,work.contractId,src.contractId,b.contractId)
                AND ${makeProjectScopeCondition('ctx.ProjectOurId', scope)}
                AND EXISTS (SELECT 1 FROM Projects pr WHERE pr.Id=b.projectId AND pr.OurId=ctx.ProjectOurId)
            LEFT JOIN OurContractsData ownData ON ownData.Id=ctx.Id LEFT JOIN contractText txt ON txt.Id=ctx.Id
            WHERE ${visible(user, privateDispatch('d'))} AND ${q.filter === 'TRASH' ? '(d.DeletedAt IS NULL OR d.' + restorable + ')' : 'd.DeletedAt IS NULL'}
            AND ${contextAccess(scope)}
            AND (${ref('RegardingLetterId')} IS NULL OR work.Id IS NOT NULL)
            AND (${ref('LetterId')} IS NULL OR l.Id IS NOT NULL)
            AND (d.State<>'DRAFT' OR ${ref('RepliesToLetterId')} IS NULL OR reply.Id IS NOT NULL)
            AND ${sourceAccess}
            ${q.letterId ? mysql.format(`AND (d.LetterId=? OR d.RegardingLetterId=? OR d.IncomingMailId IN
                (SELECT IncomingMailId FROM Letters_Mails WHERE LetterId=?) OR d.CopyState IN ('PENDING','FAILED'))`, [q.letterId, q.letterId, q.letterId]) : ''}`);
    }
    // Błąd MariaDB (sprawdzone na 10.6.25): przy nieaktualnych statystykach split_materialized gubił z wyniku wszystkie maile.
    const sql = "SET STATEMENT optimizer_switch='split_materialized=off' FOR WITH " + ctes.join(',\n') + '\n' + parts.join('\nUNION ALL\n');
    const rows = await ToolsDb.getQueryCallbackAsync(sql) as (mysql.RowDataPacket & Candidate)[];
    return rows.map(r => {
        const parse = (value: unknown) => typeof value === 'string' || Buffer.isBuffer(value) ? JSON.parse(String(value)) : value;
        const data = parse(r.data);
        if (r.kind === 'mail') data.letters = mailLetters(r.id, data.letters ?? []);
        if (data?.confidential != null) data.confidential = !!Number(data.confidential);
        if (data?.caseInfo) {
            data.caseName = data.caseInfo.typeName ? caseLabel(data.caseInfo) : null;
            delete data.caseInfo;
        }
        return { ...r, data, links: parse(r.links),
        sentAt: r.sentAt ? new Date(r.sentAt).toISOString() : null,
        hiddenAt: q.filter === 'HIDDEN' && r.hiddenAt ? new Date(r.hiddenAt).toISOString() : null,
        date: r.date ? new Date(r.date).toISOString() : undefined };
    }) as Candidate[];
}
