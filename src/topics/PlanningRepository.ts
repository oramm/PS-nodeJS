import Setup from '../setup/Setup';
import ToolsDb from '../tools/ToolsDb';
import { warsawDay, weekEnd } from './boardRules';

export type ReviewState = 'discussed' | 'later' | null;
export type PlanningContract = {
    id: number;
    ourId: string | null;
    number: string | null;
    name: string;
    alias: string | null;
    state: ReviewState;
    note: string | null;
    /** Ostatnie omówienie przed tym tygodniem. */
    lastDiscussed: string | null;
    /** Prowadzone (niezamknięte) sprawy umowy. */
    topicCount: number;
    /** Koordynator umowy; przy umowie wykonawcy koordynator powiązanej umowy ENVI. */
    coordinatorId: number | null;
    /** Wszyscy, którzy mają tu coś do omówienia, razem z koordynatorem. */
    personIds: number[];
};
export type Planning = { day: string; people: { id: number; name: string }[]; projects: { ourId: string; name: string; alias: string | null; contracts: PlanningContract[] }[] };

const q = async (sql: string, params: unknown[]) => (await ToolsDb.getQueryCallbackAsync(sql, undefined, params as any[])) as any;
const text = (value: string | null) => (value === null ? null : ToolsDb.sqlToString(value));

/** Planowanie ma jeden zapis na tydzień, pod datą poniedziałku; spotkanie przesunięte na wtorek trafia do tego samego. */
export function meetingDay(today = warsawDay()): string {
    return new Date(Date.parse(weekEnd(today)) - 6 * 86_400_000).toISOString().slice(0, 10);
}

/** Na planowanie wchodzi umowa w trakcie i każda inna, która ma otwartą sprawę; inaczej sprawa zniknęłaby ze spotkania. */
const PLANNED = '(co.Status = ? OR EXISTS (SELECT 1 FROM Topics ot WHERE ot.ContractId = co.Id AND ot.ClosedAt IS NULL))';

/** Omówienia umów na planowaniu: jedno źródło dla trybu planowania i znacznika w Scrumboardzie. */
export default class PlanningRepository {
    /** Umowy według PLANNED. Bez umów AQM, tak jak lista w Scrumboardzie. */
    static async load(day = meetingDay()): Promise<Planning> {
        const [rows, involved] = await Promise.all([q(
            `SELECT p.OurId AS projectOurId, p.Name AS projectName, p.Alias AS projectAlias, co.Id AS id, o.OurId AS ourId, co.Number AS number,
             co.Name AS name, co.Alias AS alias, r.State AS state, r.Note AS note,
             COALESCE(o.ManagerId, related.ManagerId) AS coordinatorId,
             (SELECT COUNT(*) FROM Topics t WHERE t.ContractId = co.Id AND t.ClosedAt IS NULL) AS topicCount,
             (SELECT DATE_FORMAT(MAX(x.DiscussedOn), '%Y-%m-%d') FROM PlanningReviews x WHERE x.ContractId = co.Id AND x.MeetingDay < ?) AS lastDiscussed
             FROM Contracts co
             JOIN Projects p ON p.OurId = co.ProjectOurId
             LEFT JOIN OurContractsData o ON o.Id = co.Id
             LEFT JOIN OurContractsData related ON related.OurId = co.OurIdRelated
             LEFT JOIN ContractTypes ct ON ct.Id = co.TypeId
             LEFT JOIN PlanningReviews r ON r.ContractId = co.Id AND r.MeetingDay = ?
             WHERE ${PLANNED} AND NOT (o.Id IS NOT NULL AND COALESCE(ct.Name, '') LIKE '%AQM%')
             ORDER BY p.OurId, o.OurId IS NULL, o.OurId, co.Number, co.Id`,
            [day, day, Setup.ContractStatus.IN_PROGRESS]
        ), this.involved()]);
        const personIds = new Map<number, number[]>();
        const people = new Map<number, string>();
        const planned = new Set(rows.map((row: any) => row.id));
        for (const { contractId, personId, name } of involved) {
            if (!planned.has(contractId)) continue;
            people.set(personId, text(name)!);
            personIds.set(contractId, [...(personIds.get(contractId) ?? []), personId]);
        }
        const projects = new Map<string, Planning['projects'][number]>();
        for (const { projectOurId, projectName, projectAlias, ...contract } of rows) {
            const project: Planning['projects'][number] = projects.get(projectOurId) ?? { ourId: projectOurId, name: text(projectName)!, alias: text(projectAlias), contracts: [] };
            project.contracts.push({ ...contract, personIds: personIds.get(contract.id) ?? [], name: text(contract.name), alias: text(contract.alias), note: text(contract.note) });
            projects.set(projectOurId, project);
        }
        return {
            day, projects: Array.from(projects.values()),
            people: Array.from(people, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'pl')),
        };
    }

    /** Osoby przy umowach z planowania: koordynator i administrator, role po stronie Inżyniera, prowadzący sprawy, wykonawcy kroków i zadań. */
    private static async involved(): Promise<{ contractId: number; personId: number; name: string }[]> {
        return q(
            `SELECT x.ContractId AS contractId, x.PersonId AS personId, CONCAT(p.Surname, ' ', p.Name) AS name
             FROM (
                SELECT co.Id AS ContractId, COALESCE(o.ManagerId, related.ManagerId) AS PersonId FROM Contracts co
                    LEFT JOIN OurContractsData o ON o.Id = co.Id LEFT JOIN OurContractsData related ON related.OurId = co.OurIdRelated WHERE ${PLANNED}
                UNION SELECT co.Id, COALESCE(o.AdminId, related.AdminId) FROM Contracts co
                    LEFT JOIN OurContractsData o ON o.Id = co.Id LEFT JOIN OurContractsData related ON related.OurId = co.OurIdRelated WHERE ${PLANNED}
                UNION SELECT co.Id, r.PersonId FROM Roles r JOIN Contracts co ON co.Id = r.ContractId WHERE r.GroupName = 'Inżynier' AND ${PLANNED}
                UNION SELECT co.Id, r.PersonId FROM Roles r JOIN Contracts co ON co.ProjectOurId = r.ProjectOurId
                    WHERE r.ContractId IS NULL AND r.GroupName = 'Inżynier' AND ${PLANNED}
                UNION SELECT t.ContractId, t.LeadPersonId FROM Topics t WHERE t.ClosedAt IS NULL
                UNION SELECT s.ContractId, s.PersonId FROM TopicSteps s WHERE s.Status = 'OPEN'
                UNION SELECT m.ContractId, k.OwnerId FROM Tasks k JOIN Cases c ON c.Id = k.CaseId JOIN Milestones m ON m.Id = c.MilestoneId WHERE k.Status = ?
             ) x JOIN Persons p ON p.Id = x.PersonId`,
            [...Array(4).fill(Setup.ContractStatus.IN_PROGRESS), Setup.TaskStatus.IN_PROGRESS]
        );
    }

    static async discussedContracts(day = meetingDay()): Promise<{ contractId: number; discussedOn: string; personId: number | null }[]> {
        return q(
            `SELECT ContractId AS contractId, DATE_FORMAT(DiscussedOn, '%Y-%m-%d') AS discussedOn, PersonId AS personId
             FROM PlanningReviews WHERE MeetingDay = ? AND State = 'discussed'`,
            [day]
        );
    }

    static async save(contractIds: number[], state: ReviewState, note: string | null, personId: number | null, today = warsawDay()) {
        const discussedOn = state === 'discussed' ? today : null;
        await q(
            `INSERT INTO PlanningReviews (ContractId, MeetingDay, State, Note, DiscussedOn, PersonId) VALUES ?
             ON DUPLICATE KEY UPDATE State = VALUES(State), Note = VALUES(Note), DiscussedOn = VALUES(DiscussedOn), PersonId = VALUES(PersonId)`,
            [contractIds.map((id) => [id, meetingDay(today), state, note, discussedOn, personId])]
        );
    }

    /** Zeruje bieżące planowanie. Data omówienia zostaje, bo reset bywa robiony zaraz po spotkaniu. */
    static async reset(day = meetingDay()) {
        await q('UPDATE PlanningReviews SET State = NULL, Note = NULL WHERE MeetingDay = ?', [day]);
    }
}
