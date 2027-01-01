import { letterReference } from '../mailboxes/mailPrivacy';
import ToolsDb from '../tools/ToolsDb';
import type { SystemRoleName } from '../types/sessionTypes';
import { caseDisplayNumber } from '../contracts/milestones/cases/caseDisplayNumber';
import type { CasesQuery, LettersQuery } from './FidmanLettersValidator';
import { letterListAccess } from './letterListAccess';
import { deliveryTimeSql } from './mailDispatches/MailDispatchRepository';

// Data samego pisma jak w feedPage, bez zdarzeń pocztowych.
const day = 'COALESCE(Letters.RegistrationDate, Letters.CreationDate)';
const pageSize = 50;

type CaseRow = {
    id: number; number: number | null; subCaseNumber: number | null; parentCaseId: number | null; parentNumber: number | null;
    name: string | null; type: string | null; milestoneType: string | null; milestone: string | null;
};

export default class FidmanLettersRepository {
    static async account(personId: number) {
        const [account] = await ToolsDb.getQueryCallbackAsync(
            `SELECT a.IsActive active, a.FidmanEnabled fidman, r.Name role
             FROM PersonAccounts a JOIN Persons p ON p.Id = a.PersonId
             JOIN SystemRoles r ON r.Id = a.SystemRoleId
             WHERE p.Id = ? AND NULLIF(TRIM(a.SystemEmail),'') IS NOT NULL`,
            undefined, [personId],
        ) as { active: number; fidman: number; role: SystemRoleName }[];
        return account;
    }

    static async findIds(q: LettersQuery, systemRoleName: SystemRoleName) {
        // Wszystkie trzy role zespołu mają w PS nieograniczony zakres projektów.
        const access = letterListAccess({ enviId: q.personId, systemRoleName }, undefined, 'CONTRACT');
        const where = [access.where, 'Milestones.ContractId = ?', 'Contracts.FidmanContractId = ?'];
        const params: (number | string)[] = [q.contractId, q.fidmanContractId];
        if (q.direction) {
            where.push('Letters.IsOur = ?');
            params.push(q.direction === 'OUT' ? 1 : 0);
        }
        if (q.caseId) {
            where.push('Cases.Id = ?');
            params.push(q.caseId);
        }
        if (q.dateFrom) {
            where.push(day + ' >= ?');
            params.push(q.dateFrom);
        }
        if (q.dateTo) {
            where.push(day + ' <= ?');
            params.push(q.dateTo);
        }
        for (const word of q.searchText?.split(/\s+/).filter(Boolean) ?? []) {
            const pattern = '%' + word.replace(/[!%_]/g, '!$&') + '%';
            where.push(`(Letters.Number LIKE ? ESCAPE '!' OR Letters.Description LIKE ? ESCAPE '!'
                OR Letters.Status LIKE ? ESCAPE '!' OR ${letterReference({ systemRoleName }, 'Letters.RelatedLetterNumber')} LIKE ? ESCAPE '!'
                OR Cases.Name LIKE ? ESCAPE '!' OR CaseTypes.Name LIKE ? ESCAPE '!'
                OR CONCAT(IF(Cases.Number >= 10, 'S', 'S0'), COALESCE(Cases.Number, 0)) LIKE ? ESCAPE '!'
                OR EXISTS (SELECT 1 FROM Letters_Entities le JOIN Entities e ON e.Id = le.EntityId
                    WHERE le.LetterId = Letters.Id AND (e.Name LIKE ? ESCAPE '!' OR e.ShortName LIKE ? ESCAPE '!')))`);
            params.push(...Array<string>(9).fill(pattern));
        }

        // Para, licznik i strona w jednym obrazie bazy. LEFT JOIN zachowuje licznik także poza końcem listy.
        const rows = await ToolsDb.getQueryCallbackAsync(
            `WITH matches AS (
                SELECT DISTINCT Letters.Id, ${day} AS letterDay
                ${access.from} WHERE ${where.join(' AND ')}
             ), pageIds AS (
                SELECT * FROM matches ORDER BY letterDay DESC, Id DESC LIMIT ? OFFSET ?
             )
             SELECT (SELECT COUNT(*) FROM matches) total, pg.Id id
             FROM Contracts c LEFT JOIN pageIds pg ON 1
             WHERE c.Id = ? AND c.FidmanContractId = ?
             ORDER BY pg.letterDay DESC, pg.Id DESC`,
            undefined, [...params, pageSize, ((q.page ?? 1) - 1) * pageSize, q.contractId, q.fidmanContractId],
        ) as { id: number | null; total: number }[];
        if (!rows.length) return undefined;
        return { ids: rows.flatMap(row => row.id ?? []), total: Number(rows[0].total) };
    }

    /** Sprawy umowy do agendy spotkania w FIDmanie, z tematami, w których leżą. */
    static async cases(q: Omit<CasesQuery, 'personId'>) {
        const contract = await ToolsDb.getQueryCallbackAsync('SELECT Id FROM Contracts WHERE Id = ? AND FidmanContractId = ?', undefined, [q.contractId, q.fidmanContractId]) as { Id: number }[];
        if (!contract.length) return undefined;
        const [cases, topics] = await Promise.all([
            ToolsDb.getQueryCallbackAsync(
                `SELECT c.Id id, c.Number number, c.SubCaseNumber subCaseNumber, c.ParentCaseId parentCaseId, pc.Number parentNumber, c.Name name, ct.Name type, mt.Name milestoneType, m.Name milestone
                 FROM Cases c JOIN Milestones m ON m.Id = c.MilestoneId LEFT JOIN MilestoneTypes mt ON mt.Id = m.TypeId
                 LEFT JOIN CaseTypes ct ON ct.Id = c.TypeId LEFT JOIN Cases pc ON pc.Id = c.ParentCaseId
                 WHERE m.ContractId = ? ORDER BY m.Id, COALESCE(pc.Number, c.Number), c.SubCaseNumber, c.Id LIMIT 2000`, undefined, [q.contractId]),
            ToolsDb.getQueryCallbackAsync(
                `SELECT x.CaseId caseId, t.Title title FROM Topics_Cases x JOIN Topics t ON t.Id = x.TopicId JOIN Cases c ON c.Id = x.CaseId JOIN Milestones m ON m.Id = c.MilestoneId
                 WHERE m.ContractId = ? AND t.ClosedAt IS NULL ORDER BY t.Id`, undefined, [q.contractId]),
        ]) as unknown as [CaseRow[], { caseId: number; title: string }[]];
        const text = (value: string | null) => ToolsDb.sqlToString(value?.trim() ?? '') || null;
        return cases.map((c) => ({
            id: c.id, number: caseDisplayNumber(c), name: text(c.name), type: c.type,
            milestone: [c.milestoneType, (c.milestone?.trim().length ?? 0) > 1 && c.milestone!.trim()].filter(Boolean).join(' - ') || null,
            topics: topics.filter((t) => t.caseId === c.id).map((t) => ToolsDb.sqlToString(t.title)),
        }));
    }

    /** Otwarte tematy projektu, do którego należy umowa. */
    static async openTopics(contractId: number) {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT t.Title title FROM Topics t JOIN Contracts k ON k.Id = t.ContractId JOIN Contracts c ON c.ProjectOurId = k.ProjectOurId
             WHERE c.Id = ? AND t.ClosedAt IS NULL ORDER BY t.Id LIMIT 300`, undefined, [contractId]) as { title: string }[];
        return rows.map((row) => ToolsDb.sqlToString(row.title) as string);
    }

    /** Te same sprawy dla agenta; opis jak w oknie „Powiąż punkt” w FIDmanie. */
    static async casesForAgent(fidmanContractId: number) {
        const [contract] = await ToolsDb.getQueryCallbackAsync('SELECT Id FROM Contracts WHERE FidmanContractId = ?', undefined, [fidmanContractId]) as { Id: number }[];
        const cases = contract && await this.cases({ contractId: contract.Id, fidmanContractId });
        return (cases ?? []).map(({ id, number, type, name, topics }) => ({ id, label: [number, type, name].filter(Boolean).join(' · ').slice(0, 400), topics })).filter((c) => c.label);
    }

    /** Wysyłki mailem bez szkiców. */
    static async deliveries(letterIds: number[]) {
        return await ToolsDb.getQueryCallbackAsync(
            `SELECT d.LetterId letterId, d.MailboxId mailboxId, d.State state, ${deliveryTimeSql} sentAt
             FROM MailDispatches d WHERE d.LetterId IN (?) AND d.DeletedAt IS NULL AND d.State <> 'DRAFT'`,
            undefined, [letterIds],
        ) as { letterId: number; mailboxId: number; state: 'SENDING' | 'SENT' | 'TO_CLARIFY'; sentAt: Date | string | null }[];
    }
}
