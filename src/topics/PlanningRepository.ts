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
};
export type Planning = { day: string; projects: { ourId: string; name: string; alias: string | null; contracts: PlanningContract[] }[] };

const q = async (sql: string, params: unknown[]) => (await ToolsDb.getQueryCallbackAsync(sql, undefined, params as any[])) as any;
const text = (value: string | null) => (value === null ? null : ToolsDb.sqlToString(value));

/** Planowanie ma jeden zapis na tydzień, pod datą poniedziałku; spotkanie przesunięte na wtorek trafia do tego samego. */
export function meetingDay(today = warsawDay()): string {
    return new Date(Date.parse(weekEnd(today)) - 6 * 86_400_000).toISOString().slice(0, 10);
}

/** Omówienia umów na planowaniu: jedno źródło dla trybu planowania i znacznika w Scrumboardzie. */
export default class PlanningRepository {
    /** Umowy w trakcie. Bez umów AQM, tak jak lista w Scrumboardzie. */
    static async load(day = meetingDay()): Promise<Planning> {
        const rows = await q(
            `SELECT p.OurId AS projectOurId, p.Name AS projectName, p.Alias AS projectAlias, co.Id AS id, o.OurId AS ourId, co.Number AS number,
             co.Name AS name, co.Alias AS alias, r.State AS state, r.Note AS note,
             (SELECT DATE_FORMAT(MAX(x.DiscussedOn), '%Y-%m-%d') FROM PlanningReviews x WHERE x.ContractId = co.Id AND x.MeetingDay < ?) AS lastDiscussed
             FROM Contracts co
             JOIN Projects p ON p.OurId = co.ProjectOurId
             LEFT JOIN OurContractsData o ON o.Id = co.Id
             LEFT JOIN ContractTypes ct ON ct.Id = co.TypeId
             LEFT JOIN PlanningReviews r ON r.ContractId = co.Id AND r.MeetingDay = ?
             WHERE co.Status = ? AND NOT (o.Id IS NOT NULL AND COALESCE(ct.Name, '') LIKE '%AQM%')
             ORDER BY p.OurId, o.OurId IS NULL, o.OurId, co.Number, co.Id`,
            [day, day, Setup.ContractStatus.IN_PROGRESS]
        );
        const projects = new Map<string, Planning['projects'][number]>();
        for (const { projectOurId, projectName, projectAlias, ...contract } of rows) {
            const project: Planning['projects'][number] = projects.get(projectOurId) ?? { ourId: projectOurId, name: text(projectName)!, alias: text(projectAlias), contracts: [] };
            project.contracts.push({ ...contract, name: text(contract.name), alias: text(contract.alias), note: text(contract.note) });
            projects.set(projectOurId, project);
        }
        return { day, projects: Array.from(projects.values()) };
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
