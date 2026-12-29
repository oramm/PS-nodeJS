import ToolsDb from '../tools/ToolsDb';
import type { SystemRoleName } from '../types/sessionTypes';
import type { LettersQuery } from './FidmanLettersValidator';
import { letterListAccess } from './letterListAccess';

type Letter = {
    id: number;
    number: string | null;
    description: string | null;
    date: string | null;
    direction: 'IN' | 'OUT';
    status: string | null;
    main: string[];
    cc: string[];
};
type Row = Omit<Letter, 'main' | 'cc' | 'id'> & {
    id: number | null;
    total: number;
    name: string | null;
    role: 'MAIN' | 'CC' | null;
};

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

    static async find(q: LettersQuery, systemRoleName: SystemRoleName) {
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
                OR EXISTS (SELECT 1 FROM Letters_Entities le JOIN Entities e ON e.Id = le.EntityId
                    WHERE le.LetterId = Letters.Id AND (e.Name LIKE ? ESCAPE '!' OR e.ShortName LIKE ? ESCAPE '!')))`);
            params.push(pattern, pattern, pattern, pattern);
        }

        // Para, licznik i strona w jednym obrazie bazy. LEFT JOIN zachowuje licznik także poza końcem listy.
        const rows = await ToolsDb.getQueryCallbackAsync(
            `WITH matches AS (
                SELECT DISTINCT Letters.Id, ${day} AS letterDay
                ${access.from} WHERE ${where.join(' AND ')}
             ), pageIds AS (
                SELECT * FROM matches ORDER BY letterDay DESC, Id DESC LIMIT ? OFFSET ?
             )
             SELECT (SELECT COUNT(*) FROM matches) total, l.Id id, l.Number number, l.Description description,
                    DATE_FORMAT(pg.letterDay,'%Y-%m-%d') date, IF(l.IsOur,'OUT','IN') direction,
                    l.Status status, le.LetterRole role, e.Name name
             FROM Contracts c
             LEFT JOIN pageIds pg ON 1
             LEFT JOIN Letters l ON l.Id = pg.Id
             LEFT JOIN Letters_Entities le ON le.LetterId = pg.Id
             LEFT JOIN Entities e ON e.Id = le.EntityId
             WHERE c.Id = ? AND c.FidmanContractId = ?
             ORDER BY pg.letterDay DESC, pg.Id DESC, e.Name, e.Id`,
            undefined, [...params, pageSize, ((q.page ?? 1) - 1) * pageSize, q.contractId, q.fidmanContractId],
        ) as Row[];
        if (!rows.length) return undefined;
        const letters = new Map<number, Letter>();
        for (const { id, number, description, date, direction, status, role, name } of rows) {
            if (id === null) continue;
            const letter: Letter = letters.get(id) ?? { id, number, description, date, direction, status, main: [], cc: [] };
            if (name && role === 'MAIN') letter.main.push(name);
            if (name && role === 'CC') letter.cc.push(name);
            letters.set(id, letter);
        }
        return { letters: [...letters.values()], total: Number(rows[0].total) };
    }
}
