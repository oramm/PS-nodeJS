import type { PoolConnection } from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';
import type { SystemRoleName } from '../types/sessionTypes';
import { SbAccessError } from './sbAccessPolicy';

export type EagMode = 'inherit' | 'grant' | 'deny';
export type EagChange = { mode: EagMode; revision: number; reason: string };
export type EagAccount = {
    personId: number;
    label: string;
    role: SystemRoleName | null;
    active: number;
    fidman: number;
    fin: number;
    mode: EagMode;
    revision: number;
    reason: string | null;
    updatedAt: string | null;
    updatedBy: string | null;
};

// One statement per read. The account, role, application flags and latest decision
// must come from the same snapshot. No dependency on invitation or repository rights.
export default class EagAccessRepository {
    static async accounts(personId?: number): Promise<EagAccount[]> {
        return await ToolsDb.getQueryCallbackAsync(
            `SELECT p.Id AS personId,
                    CONCAT_WS(' ', p.Name, p.Surname, CONCAT('(#',p.Id,')')) AS label,
                    r.Name AS role, a.IsActive AS active,
                    a.FidmanEnabled AS fidman, a.FinEnabled AS fin,
                    COALESCE(e.Mode, 'inherit') AS mode, COALESCE(e.Revision, 0) AS revision,
                    e.Reason AS reason, DATE_FORMAT(e.UpdatedAt,'%Y-%m-%dT%H:%i:%s.%fZ') AS updatedAt,
                    CASE WHEN e.UpdatedBy IS NOT NULL THEN CONCAT_WS(' ', actor.Name, actor.Surname) END AS updatedBy
             FROM PersonAccounts a
             JOIN Persons p ON p.Id = a.PersonId
             LEFT JOIN SystemRoles r ON r.Id = a.SystemRoleId
             LEFT JOIN EagAccessEvents e ON e.AccountId = a.Id AND e.Revision = (
                 SELECT MAX(h.Revision) FROM EagAccessEvents h WHERE h.AccountId = a.Id
             )
             LEFT JOIN Persons actor ON actor.Id = e.UpdatedBy
             WHERE a.IsActive = 1 AND NULLIF(TRIM(a.SystemEmail),'') IS NOT NULL AND r.Id IS NOT NULL
             ${personId === undefined ? 'ORDER BY p.Surname,p.Name,p.Id' : 'AND p.Id = ?'}`,
            undefined, personId === undefined ? [] : [personId],
        ) as EagAccount[];
    }

    static async append(conn: PoolConnection, personId: number, actor: number, change: EagChange): Promise<void> {
        // Lock the account even for the first decision (there is no event yet).
        const [account] = await ToolsDb.getQueryCallbackAsync(
            `SELECT a.Id AS id FROM PersonAccounts a JOIN SystemRoles r ON r.Id = a.SystemRoleId
             WHERE a.PersonId = ? AND a.IsActive = 1 AND NULLIF(TRIM(a.SystemEmail),'') IS NOT NULL FOR UPDATE`,
            conn, [personId],
        ) as { id: number }[];
        if (!account) throw new SbAccessError(404, 'Brak aktywnego konta PS.');
        const [last] = await ToolsDb.getQueryCallbackAsync(
            'SELECT Revision AS revision FROM EagAccessEvents WHERE AccountId = ? ORDER BY Revision DESC LIMIT 1 FOR UPDATE',
            conn, [account.id],
        ) as { revision: number }[];
        if ((last?.revision ?? 0) !== change.revision)
            throw new SbAccessError(409, 'Prawa EAG tej osoby zmieniły się. Odśwież listę.');
        await ToolsDb.getQueryCallbackAsync(
            'INSERT INTO EagAccessEvents (AccountId, Revision, Mode, Reason, UpdatedBy) VALUES (?, ?, ?, ?, ?)',
            conn, [account.id, change.revision + 1, change.mode, change.reason, actor],
        );
    }
}
