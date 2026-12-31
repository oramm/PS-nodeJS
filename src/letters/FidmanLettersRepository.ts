import { letterReference } from '../mailboxes/mailPrivacy';
import ToolsDb from '../tools/ToolsDb';
import type { SystemRoleName } from '../types/sessionTypes';
import type { LettersQuery } from './FidmanLettersValidator';
import { letterListAccess } from './letterListAccess';
import { deliveryTimeSql } from './mailDispatches/MailDispatchRepository';

// Data samego pisma jak w feedPage, bez zdarzeń pocztowych.
const day = 'COALESCE(Letters.RegistrationDate, Letters.CreationDate)';
const pageSize = 50;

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

    /** Wysyłki mailem bez szkiców. */
    static async deliveries(letterIds: number[]) {
        return await ToolsDb.getQueryCallbackAsync(
            `SELECT d.LetterId letterId, d.MailboxId mailboxId, d.State state, ${deliveryTimeSql} sentAt
             FROM MailDispatches d WHERE d.LetterId IN (?) AND d.DeletedAt IS NULL AND d.State <> 'DRAFT'`,
            undefined, [letterIds],
        ) as { letterId: number; mailboxId: number; state: 'SENDING' | 'SENT' | 'TO_CLARIFY'; sentAt: Date | string | null }[];
    }
}
