import type { PoolConnection } from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';
import ToolsGd from '../tools/ToolsGd';
import { caseDisplayNumber } from '../contracts/milestones/cases/caseDisplayNumber';
import { BoardData, ProjectLetter, TopicRow } from './boardRules';
import { Relation, Step, TopicItem, TopicRecord } from './topicTypes';

export type Conn = PoolConnection;
export type TopicEvent = {
    contractId: number;
    topicId: number | null;
    stepId: number | null;
    kind: string;
    before: unknown;
    after: unknown;
};

const q = async (sql: string, params: unknown[] = [], conn?: Conn) =>
    (await ToolsDb.getQueryCallbackAsync(sql, conn, params as any[])) as any;
const text = (value: string | null) => (value === null ? null : ToolsDb.sqlToString(value));
// Puste daty pism leżą w bazie jako 0000-00-00; bez zamiany na NULL wyglądałyby na zaległe.
const day = (column: string) => `NULLIF(DATE_FORMAT(${column}, '%Y-%m-%d'), '0000-00-00')`;
const stamp = (column: string) => `DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%sZ')`;
const personName = (alias: string) => `CONCAT(${alias}.Name, ' ', ${alias}.Surname)`;
const ENVI_ROLES = ['ADMIN', 'ENVI_MANAGER', 'ENVI_EMPLOYEE', 'ENVI_COOPERATOR'];

const TOPIC_SELECT = `SELECT t.Id AS id, t.ContractId AS contractId, t.Title AS title, t.Summary AS summary,
    t.LeadPersonId AS leadPersonId, ${personName('lp')} AS leadName, t.NoteKey AS noteKey, t.NoteInfo AS noteInfo,
    ${day('t.CheckedAt')} AS checkedAt, ${stamp('t.ClosedAt')} AS closedAt, t.ClosedBasis AS closedBasis,
    t.Version AS version, ${stamp('t.CreatedAt')} AS createdAt, ${stamp('t.UpdatedAt')} AS updatedAt
    FROM Topics t LEFT JOIN Persons lp ON lp.Id = t.LeadPersonId`;

const STEP_SELECT = `SELECT s.Id AS id, s.ContractId AS contractId, s.TopicId AS topicId, s.Action AS action,
    s.PersonId AS personId, s.EntityId AS entityId, s.PartyName AS partyName,
    COALESCE(${personName('p')}, e.Name, s.PartyName) AS performerName, ${day('s.DueDate')} AS dueDate,
    s.ConditionText AS conditionText, s.DueKind AS dueKind, s.SourceText AS sourceText,
    s.SourceLetterId AS sourceLetterId, l.Number AS sourceLetterNumber, s.Status AS status, ${day('s.DoneAt')} AS doneAt,
    ${day('s.RemindedAt')} AS remindedAt,
    s.Outcome AS outcome, s.Evidence AS evidence, s.Version AS version,
    ${stamp('s.CreatedAt')} AS createdAt, ${stamp('s.UpdatedAt')} AS updatedAt
    FROM TopicSteps s
    LEFT JOIN Persons p ON p.Id = s.PersonId
    LEFT JOIN Entities e ON e.Id = s.EntityId
    LEFT JOIN Letters l ON l.Id = s.SourceLetterId`;

/** Maile przypisane do tematu razem z pismami, które niosą. */
const CARRIED = "FROM Topics_Mails x JOIN Letters_Mails lk ON lk.IncomingMailId = x.IncomingMailId AND lk.Role = 'CARRIES'";
const CASE_JOINS = `JOIN Milestones m ON m.Id = c.MilestoneId JOIN Contracts co ON co.Id = m.ContractId`;

const TOPIC_COLUMNS = {
    title: 'Title', summary: 'Summary', leadPersonId: 'LeadPersonId', noteKey: 'NoteKey',
    noteInfo: 'NoteInfo', checkedAt: 'CheckedAt',
} as const;
const STEP_COLUMNS = {
    contractId: 'ContractId', topicId: 'TopicId', action: 'Action', personId: 'PersonId', entityId: 'EntityId',
    partyName: 'PartyName', dueDate: 'DueDate', conditionText: 'ConditionText', dueKind: 'DueKind',
    sourceText: 'SourceText', sourceLetterId: 'SourceLetterId', status: 'Status', doneAt: 'DoneAt',
    outcome: 'Outcome', evidence: 'Evidence', remindedAt: 'RemindedAt', dedupKey: 'DedupKey',
} as const;

function columns(map: Record<string, string>, data: Record<string, unknown>) {
    const keys = Object.keys(map).filter((key) => data[key] !== undefined);
    return { names: keys.map((key) => map[key]), values: keys.map((key) => data[key]) };
}

const topicRow = (r: any): TopicRow => ({
    ...r, title: text(r.title), summary: text(r.summary), leadName: text(r.leadName), noteInfo: text(r.noteInfo), closedBasis: text(r.closedBasis),
});
const stepRow = (r: any): Step => ({ ...r, performerName: text(r.performerName) });

export default class TopicRepository {
    static async findEvent(personId: number, requestId: string): Promise<{ requestHash: string; after: any } | undefined> {
        const [row] = await q('SELECT RequestHash AS requestHash, `After` AS after FROM TopicEvents WHERE PersonId = ? AND RequestId = ?', [personId, requestId]);
        return row && { requestHash: row.requestHash, after: JSON.parse(row.after) };
    }

    static async addEvent(conn: Conn, e: TopicEvent & { personId: number; isByAgent: boolean; requestId: string | null; requestHash: string | null }) {
        await q(
            'INSERT INTO TopicEvents (ContractId, TopicId, StepId, PersonId, IsByAgent, Kind, `Before`, `After`, RequestId, RequestHash) VALUES (?)',
            [[e.contractId, e.topicId, e.stepId, e.personId, e.isByAgent ? 1 : 0, e.kind,
                e.before === null ? null : JSON.stringify(e.before), JSON.stringify(e.after), e.requestId, e.requestHash]],
            conn
        );
    }

    static async contractProject(contractId: number, conn?: Conn): Promise<string | undefined> {
        const [row] = await q('SELECT ProjectOurId AS projectOurId FROM Contracts WHERE Id = ?', [contractId], conn);
        return row?.projectOurId;
    }

    static async isEnviPerson(personId: number, conn: Conn): Promise<boolean> {
        const rows = await q(
            `SELECT 1 FROM PersonAccounts a JOIN SystemRoles r ON r.Id = a.SystemRoleId
             WHERE a.PersonId = ? AND a.IsActive = 1 AND r.Name IN (?) LIMIT 1`,
            [personId, ENVI_ROLES], conn
        );
        return rows.length > 0;
    }

    static async entityExists(entityId: number, conn: Conn): Promise<boolean> {
        return (await q('SELECT 1 FROM Entities WHERE Id = ?', [entityId], conn)).length > 0;
    }

    static async casesInProject(caseIds: number[], projectOurId: string, conn: Conn): Promise<number> {
        if (!caseIds.length) return 0;
        const [row] = await q(`SELECT COUNT(*) AS n FROM Cases c ${CASE_JOINS} WHERE c.Id IN (?) AND co.ProjectOurId = ?`, [caseIds, projectOurId], conn);
        return row.n;
    }

    /** Pismo należy do projektu przez swoje tematy - tak samo czyta je tablica. */
    static async lettersInProject(letterIds: number[], projectOurId: string, conn: Conn): Promise<number> {
        if (!letterIds.length) return 0;
        const [row] = await q(
            `SELECT COUNT(DISTINCT lc.LetterId) AS n FROM Letters_Cases lc JOIN Cases c ON c.Id = lc.CaseId ${CASE_JOINS}
             WHERE lc.LetterId IN (?) AND co.ProjectOurId = ?`,
            [letterIds, projectOurId], conn
        );
        return row.n;
    }

    static async existingTopics(topicIds: number[], conn: Conn): Promise<number> {
        if (!topicIds.length) return 0;
        const [row] = await q('SELECT COUNT(*) AS n FROM Topics WHERE Id IN (?)', [topicIds], conn);
        return row.n;
    }

    /**
     * Dla kroków: umowa i zamknięcie prosto z odczytu blokującego. Zwykły SELECT po blokadzie
     * mógłby oddać stan sprzed niej (REPEATABLE READ), gdy transakcja już coś czytała.
     */
    static async lockTopicState(topicId: number, conn: Conn): Promise<{ contractId: number; closedAt: Date | null } | undefined> {
        const [row] = await q('SELECT ContractId AS contractId, ClosedAt AS closedAt FROM Topics WHERE Id = ? FOR UPDATE', [topicId], conn);
        return row;
    }

    /**
     * Blokuje wiersz tematu do końca transakcji (zapis, zamknięcie i nowe kroki idą po kolei).
     * Wywołuj jako pierwsze zapytanie transakcji.
     */
    static async lockTopic(topicId: number, conn: Conn): Promise<TopicRecord | undefined> {
        const rows = await q('SELECT Id FROM Topics WHERE Id = ? FOR UPDATE', [topicId], conn);
        return rows.length ? this.topicRecord(topicId, conn) : undefined;
    }

    static async topicRecord(topicId: number, conn?: Conn): Promise<TopicRecord | undefined> {
        const [row] = await q(`${TOPIC_SELECT} WHERE t.Id = ?`, [topicId], conn);
        if (!row) return undefined;
        const cases = await q('SELECT CaseId AS id FROM Topics_Cases WHERE TopicId = ? ORDER BY CaseId', [topicId], conn);
        const letters = await q('SELECT LetterId AS id FROM Topics_Letters WHERE TopicId = ? ORDER BY LetterId', [topicId], conn);
        const mails = await q('SELECT IncomingMailId AS id FROM Topics_Mails WHERE TopicId = ? ORDER BY IncomingMailId', [topicId], conn);
        const relations = await q(
            `SELECT FromTopicId AS fromId, ToTopicId AS toId, Kind AS kind FROM TopicRelations
             WHERE FromTopicId = ? OR ToTopicId = ? ORDER BY Kind, FromTopicId, ToTopicId`,
            [topicId, topicId], conn
        );
        const { leadName, ...topic } = topicRow(row);
        return {
            ...topic,
            caseIds: cases.map((r: any) => r.id),
            letterIds: letters.map((r: any) => r.id),
            mailIds: mails.map((r: any) => r.id),
            relations: relations.map((r: any): Relation => r.fromId === topicId
                ? { topicId: r.toId, kind: r.kind, direction: 'out' }
                : { topicId: r.fromId, kind: r.kind, direction: r.kind === 'wspolne-pismo' ? 'out' : 'in' }),
        };
    }

    static async insertTopic(contractId: number, data: Record<string, unknown>, conn: Conn): Promise<number> {
        const { names, values } = columns(TOPIC_COLUMNS, data);
        const result = await q(`INSERT INTO Topics (ContractId, ${names.join(', ')}) VALUES (?)`, [[contractId, ...values]], conn);
        return result.insertId;
    }

    /** `touch` = zmiana treści; samo sprawdzenie (CheckedAt) nie przesuwa daty zmiany. */
    static async updateTopic(topicId: number, data: Record<string, unknown>, touch: boolean, conn: Conn) {
        const { names, values } = columns(TOPIC_COLUMNS, data);
        const sets = [...names.map((n) => `${n} = ?`), 'Version = Version + 1', ...(touch ? ['UpdatedAt = CURRENT_TIMESTAMP'] : [])];
        await q(`UPDATE Topics SET ${sets.join(', ')} WHERE Id = ?`, [...values, topicId], conn);
    }

    static async setClosed(topicId: number, basis: string | null, conn: Conn) {
        await q(
            `UPDATE Topics SET ClosedAt = ${basis === null ? 'NULL' : 'CURRENT_TIMESTAMP'}, ClosedBasis = ?,
             Version = Version + 1, UpdatedAt = CURRENT_TIMESTAMP WHERE Id = ?`,
            [basis, topicId], conn
        );
    }

    static async replaceLinks(table: 'Topics_Cases' | 'Topics_Letters', topicId: number, ids: number[], conn: Conn) {
        const column = table === 'Topics_Cases' ? 'CaseId' : 'LetterId';
        await q(`DELETE FROM ${table} WHERE TopicId = ?`, [topicId], conn);
        if (ids.length) await q(`INSERT INTO ${table} (TopicId, ${column}) VALUES ?`, [ids.map((id) => [topicId, id])], conn);
    }

    static async setItem(topicId: number, item: TopicItem, conn: Conn) {
        const [table, column] = item.kind === 'letter' ? ['Topics_Letters', 'LetterId'] : ['Topics_Mails', 'IncomingMailId'];
        await q(item.assigned ? `INSERT IGNORE INTO ${table} (TopicId, ${column}) VALUES (?, ?)` : `DELETE FROM ${table} WHERE TopicId = ? AND ${column} = ?`, [topicId, item.id], conn);
        if (item.kind !== 'letter' || item.assigned) return;
        // Pismo bywa w temacie przez swój mail, przypisany, zanim je z niego zarejestrowano. Inne pisma z tego maila zostają.
        await q(`INSERT IGNORE INTO Topics_Letters (TopicId, LetterId) SELECT x.TopicId, other.LetterId ${CARRIED}
            JOIN Letters_Mails other ON other.IncomingMailId = x.IncomingMailId AND other.Role = 'CARRIES' AND other.LetterId <> lk.LetterId
            WHERE x.TopicId = ? AND lk.LetterId = ?`, [topicId, item.id], conn);
        await q(`DELETE x ${CARRIED} WHERE x.TopicId = ? AND lk.LetterId = ?`, [topicId, item.id], conn);
    }

    /** Maile niosące pismo, które są osobno przypisane do tego tematu. */
    static async mailsOfLetter(topicId: number, letterId: number, conn: Conn): Promise<number[]> {
        return (await q(`SELECT x.IncomingMailId id ${CARRIED} WHERE x.TopicId = ? AND lk.LetterId = ?`, [topicId, letterId], conn)).map((row: any) => row.id);
    }

    static async mailReadable(mailId: number, mailboxIds: number[], conn: Conn): Promise<boolean> {
        return mailboxIds.length > 0 && (await q('SELECT 1 FROM MailboxMessages WHERE IncomingMailId = ? AND MailboxId IN (?) LIMIT 1', [mailId, mailboxIds], conn)).length > 0;
    }

    /** Mail należy do projektu przez skrzynkę, sprawę PS albo powiązane pismo; liczą się tylko skrzynki, które osoba może czytać. */
    static async mailInProject(mailId: number, projectOurId: string, mailboxIds: number[], conn: Conn): Promise<boolean> {
        if (!mailboxIds.length) return false;
        const rows = await q(
            `SELECT 1 FROM MailboxMessages mm JOIN Mailboxes b ON b.Id = mm.MailboxId JOIN IncomingMails im ON im.Id = mm.IncomingMailId
             LEFT JOIN Projects p ON p.Id = b.ProjectId LEFT JOIN Contracts k ON k.Id = b.ContractId
             WHERE im.Id = ? AND mm.MailboxId IN (?) AND (p.OurId = ? OR k.ProjectOurId = ?
                 OR EXISTS (SELECT 1 FROM Cases c ${CASE_JOINS} LEFT JOIN Letters_Cases lc ON lc.CaseId = c.Id
                         AND lc.LetterId IN (SELECT lk.LetterId FROM Letters_Mails lk WHERE lk.IncomingMailId = im.Id)
                     WHERE (c.Id = im.CaseId OR lc.LetterId IS NOT NULL) AND co.ProjectOurId = ?)) LIMIT 1`,
            [mailId, mailboxIds, projectOurId, projectOurId, projectOurId], conn
        );
        return rows.length > 0;
    }

    static async replaceRelations(topicId: number, relations: Relation[], conn: Conn) {
        await q('DELETE FROM TopicRelations WHERE FromTopicId = ? OR ToTopicId = ?', [topicId, topicId], conn);
        const rows = relations.map((r) => {
            // Symetryczne zapisujemy zawsze od mniejszego numeru, więc druga strona nie zdubluje pary.
            const reverse = r.kind === 'wspolne-pismo' ? r.topicId < topicId : r.direction === 'in';
            return reverse ? [r.topicId, topicId, r.kind] : [topicId, r.topicId, r.kind];
        });
        if (rows.length) await q('INSERT IGNORE INTO TopicRelations (FromTopicId, ToTopicId, Kind) VALUES ?', [rows], conn);
    }

    /** Druga strona relacji też się zmieniła: jej stara wersja nie może nadpisać tej zmiany. */
    static async bumpTopics(topicIds: number[], conn: Conn) {
        if (topicIds.length) await q('UPDATE Topics SET Version = Version + 1, UpdatedAt = CURRENT_TIMESTAMP WHERE Id IN (?)', [topicIds], conn);
    }

    static async openSteps(topicId: number, conn: Conn): Promise<Step[]> {
        return (await q(`${STEP_SELECT} WHERE s.TopicId = ? AND s.Status = 'OPEN' ORDER BY s.Id`, [topicId], conn)).map(stepRow);
    }

    static async topicSteps(topicId: number): Promise<Step[]> {
        return (await q(`${STEP_SELECT} WHERE s.TopicId = ? ORDER BY s.Status, s.DueDate IS NULL, s.DueDate, s.Id`, [topicId])).map(stepRow);
    }

    static async stepRecord(stepId: number, conn?: Conn): Promise<Step | undefined> {
        const [row] = await q(`${STEP_SELECT} WHERE s.Id = ?`, [stepId], conn);
        return row && stepRow(row);
    }

    static async lockStep(stepId: number, conn: Conn): Promise<Step | undefined> {
        const rows = await q('SELECT Id FROM TopicSteps WHERE Id = ? FOR UPDATE', [stepId], conn);
        return rows.length ? this.stepRecord(stepId, conn) : undefined;
    }

    static async stepByDedupKey(dedupKey: string): Promise<Step | undefined> {
        const [row] = await q(`${STEP_SELECT} WHERE s.DedupKey = ?`, [dedupKey]);
        return row && stepRow(row);
    }

    static async insertStep(data: Record<string, unknown>, conn: Conn): Promise<number> {
        const { names, values } = columns(STEP_COLUMNS, data);
        const result = await q(`INSERT INTO TopicSteps (${names.join(', ')}) VALUES (?)`, [values], conn);
        return result.insertId;
    }

    static async updateStep(stepId: number, data: Record<string, unknown>, conn: Conn) {
        const { names, values } = columns(STEP_COLUMNS, data);
        await q(
            `UPDATE TopicSteps SET ${names.map((n) => `${n} = ?`).join(', ')}, Version = Version + 1, UpdatedAt = CURRENT_TIMESTAMP WHERE Id = ?`,
            [...values, stepId], conn
        );
    }

    static async allProjects(): Promise<string[]> {
        return (await q('SELECT OurId AS ourId FROM Projects')).map((row: { ourId: string }) => row.ourId);
    }

    /** Stała liczba zapytań (9), niezależnie od liczby tematów, kroków i pism. */
    static async loadBoard(projectOurIds: string[]): Promise<BoardData> {
        const inProjects = 'co.ProjectOurId IN (?)';
        const topicJoin = `JOIN Topics t ON t.Id = x.TopicId JOIN Contracts co ON co.Id = t.ContractId`;
        const [projects, contracts, topics, links, relations, steps, letters, tasks, topicNotes] = await Promise.all([
            q('SELECT OurId AS ourId, Name AS name, Alias AS alias FROM Projects WHERE OurId IN (?) ORDER BY OurId', [projectOurIds]),
            q(
                `SELECT co.Id AS id, co.ProjectOurId AS projectOurId, o.OurId AS ourId, co.Number AS number, co.Name AS name,
                 co.Alias AS alias, co.Status AS status, co.GdFolderId AS gdFolderId, co.FidmanContractId AS fidmanId, cs.Uri AS chatUrl
                 FROM Contracts co LEFT JOIN OurContractsData o ON o.Id = co.Id LEFT JOIN ChatSpaces cs ON cs.Id = co.ChatSpaceId WHERE ${inProjects} ORDER BY co.ProjectOurId, o.OurId, co.Number`,
                [projectOurIds]
            ),
            q(`${TOPIC_SELECT} JOIN Contracts co ON co.Id = t.ContractId WHERE ${inProjects} ORDER BY t.Id`, [projectOurIds]),
            q(
                `SELECT x.TopicId AS topicId, x.CaseId AS caseId, NULL AS letterId FROM Topics_Cases x ${topicJoin} WHERE ${inProjects}
                 UNION
                 SELECT x.TopicId, NULL, x.LetterId FROM Topics_Letters x ${topicJoin} WHERE ${inProjects}
                 UNION
                 SELECT x.TopicId, NULL, lk.LetterId ${CARRIED} ${topicJoin} WHERE ${inProjects}`,
                [projectOurIds, projectOurIds, projectOurIds]
            ),
            q(
                `SELECT r.FromTopicId AS fromTopicId, r.ToTopicId AS toTopicId, r.Kind AS kind, f.Title AS fromTitle, tt.Title AS toTitle
                 FROM TopicRelations r
                 JOIN Topics f ON f.Id = r.FromTopicId JOIN Contracts fc ON fc.Id = f.ContractId
                 JOIN Topics tt ON tt.Id = r.ToTopicId JOIN Contracts tc ON tc.Id = tt.ContractId
                 WHERE fc.ProjectOurId IN (?) OR tc.ProjectOurId IN (?)`,
                [projectOurIds, projectOurIds]
            ),
            q(
                `${STEP_SELECT} JOIN Contracts co ON co.Id = s.ContractId
                 WHERE s.Status = 'OPEN' AND ${inProjects} ORDER BY s.DueDate IS NULL, s.DueDate, s.Id`,
                [projectOurIds]
            ),
            q(
                `SELECT l.Id AS id, l.IsOur AS isOur, l.Number AS number, l.Description AS description, l.Status AS status,
                 ${day('l.RegistrationDate')} AS registrationDate, ${day('l.CreationDate')} AS creationDate,
                 ${day('l.LastUpdated')} AS lastUpdated, ${day('l.ResponseDueDate')} AS responseDueDate,
                 l.ResponseIKNumber AS responseIKNumber, l.RelatedLetterNumber AS relatedLetterNumber,
                 l.GdDocumentId AS gdDocumentId, l.GdFolderId AS gdFolderId,
                 (SELECT ${day('MAX(ev.LastUpdated)')} FROM LetterEvents ev WHERE ev.LetterId = l.Id) AS lastEventDate,
                 (SELECT ${day('MAX(ev.LastUpdated)')} FROM LetterEvents ev WHERE ev.LetterId = l.Id AND ev.EventType = 'SENT') AS sentAt,
                 co.ProjectOurId AS projectOurId, co.Id AS contractId, c.Id AS caseId
                 FROM Contracts co
                 JOIN Milestones m ON m.ContractId = co.Id
                 JOIN Cases c ON c.MilestoneId = m.Id
                 JOIN Letters_Cases lc ON lc.CaseId = c.Id
                 JOIN Letters l ON l.Id = lc.LetterId
                 WHERE ${inProjects} ORDER BY l.RegistrationDate, l.Id, co.Id`,
                [projectOurIds]
            ),
            q(
                `SELECT k.Id AS id, co.Id AS contractId, c.Id AS caseId, k.Name AS name, ${day('k.DeadLine')} AS deadline,
                 k.OwnerId AS ownerId, ${personName('p')} AS ownerName
                 FROM Contracts co
                 JOIN Milestones m ON m.ContractId = co.Id
                 JOIN Cases c ON c.MilestoneId = m.Id
                 JOIN Tasks k ON k.CaseId = c.Id AND k.Status = 'W trakcie'
                 LEFT JOIN Persons p ON p.Id = k.OwnerId
                 WHERE ${inProjects} ORDER BY k.DeadLine IS NULL, k.DeadLine, k.Id`,
                [projectOurIds]
            ),
            q(`SELECT x.TopicId AS topicId, COUNT(*) AS count FROM WorkNotes x ${topicJoin} WHERE ${inProjects} GROUP BY x.TopicId`, [projectOurIds]),
        ]);

        // Pismo z kilkoma tematami przychodzi w kilku wierszach; umową pisma jest umowa pierwszego z nich.
        const byLetter = new Map<string, ProjectLetter>();
        for (const { caseId, gdDocumentId, gdFolderId, ...row } of letters) {
            const key = `${row.projectOurId}|${row.id}`;
            const known = byLetter.get(key);
            if (known) known.caseIds.push(caseId);
            else byLetter.set(key, {
                ...row,
                isOur: Boolean(row.isOur),
                description: ToolsDb.sqlToString(row.description),
                status: row.status || '',
                documentUrl: (gdDocumentId && ToolsGd.createDocumentOpenUrl(gdDocumentId)) || null,
                folderUrl: gdFolderId ? ToolsGd.createGdFolderUrl(gdFolderId) : null,
                caseIds: [caseId],
            });
        }
        return {
            projects: projects.map((p: any) => ({ ...p, name: text(p.name) })),
            contracts: contracts.map(({ gdFolderId, fidmanId, ...c }: any) => ({
                ...c, name: text(c.name), alias: text(c.alias), gdFolderUrl: gdFolderId ? ToolsGd.createGdFolderUrl(gdFolderId) : null,
                fidmanUrl: fidmanId ? `https://nowy.fidman.eu/#/contract/${fidmanId}` : null,
            })),
            topics: topics.map(topicRow),
            topicCases: links.filter((l: any) => l.caseId).map(({ topicId, caseId }: any) => ({ topicId, caseId })),
            topicLetters: links.filter((l: any) => l.letterId).map(({ topicId, letterId }: any) => ({ topicId, letterId })),
            relations: relations.map((r: any) => ({ ...r, fromTitle: text(r.fromTitle), toTitle: text(r.toTitle) })),
            steps: steps.map(stepRow),
            letters: Array.from(byLetter.values()),
            tasks: tasks.map((t: any) => ({ ...t, name: text(t.name), ownerName: text(t.ownerName) })),
            topicNotes,
        };
    }

    static async topicCases(topicId: number) {
        const rows = await q(
            `SELECT c.Id AS id, c.Number AS number, c.SubCaseNumber AS subCaseNumber, c.ParentCaseId AS parentCaseId,
             pc.Number AS parentNumber, c.Name AS name, ct.Name AS typeName, c.Status AS status,
             c.GdFolderId AS gdFolderId, co.Id AS contractId
             FROM Topics_Cases x JOIN Cases c ON c.Id = x.CaseId ${CASE_JOINS}
             LEFT JOIN Cases pc ON pc.Id = c.ParentCaseId
             LEFT JOIN CaseTypes ct ON ct.Id = c.TypeId
             WHERE x.TopicId = ? ORDER BY c.Id`,
            [topicId]
        );
        return rows.map((r: any) => ({
            id: r.id as number,
            contractId: r.contractId as number,
            displayNumber: caseDisplayNumber(r),
            name: text(r.name),
            typeName: text(r.typeName),
            status: r.status as string,
            folderUrl: r.gdFolderId ? ToolsGd.createGdFolderUrl(r.gdFolderId) : null,
        }));
    }

    static async topicHistory(topicId: number) {
        const rows = await q(
            `SELECT e.Id AS id, e.StepId AS stepId, e.Kind AS kind, e.PersonId AS personId, ${personName('p')} AS personName,
             e.IsByAgent AS isByAgent, e.\`Before\` AS beforeJson, e.\`After\` AS afterJson, ${stamp('e.CreatedAt')} AS createdAt
             FROM TopicEvents e LEFT JOIN Persons p ON p.Id = e.PersonId WHERE e.TopicId = ? ORDER BY e.Id DESC`,
            [topicId]
        );
        return rows.map(({ beforeJson, afterJson, ...r }: any) => ({
            ...r,
            personName: text(r.personName),
            isByAgent: Boolean(r.isByAgent),
            before: beforeJson && JSON.parse(beforeJson),
            after: JSON.parse(afterJson),
        }));
    }
}
