import ToolsDb from '../tools/ToolsDb';
import { SbAccessError } from './sbAccessPolicy';

export type ConflictOwner = { personId: number; deviceHash: string };
type Row = {
    id: string;
    personId: number;
    items: string | null;
    choices: string | null;
    createdAt: Date;
};

// mysql2 errors and the normal SQL logger can contain user text.
async function query<T>(sql: string, values: (string | number)[] = []): Promise<T> {
    try {
        const [result] = await ToolsDb.pool.execute(sql, values);
        return result as T;
    } catch {
        throw new SbAccessError(503, 'Kolejka konfliktów jest chwilowo niedostępna.');
    }
}

const active = `
    JOIN SbAccess s ON s.PersonId=c.PersonId AND s.StatusCode='ACTIVE' AND s.DeviceTokenHash=c.DeviceHash
    JOIN PersonAccounts a ON a.PersonId=c.PersonId AND a.IsActive=1`;

export default class SbConflictRepository {
    // Compare against the current database value, never a token from a stale request.
    // A replacement token cannot recover the old decision, even if it belongs to the same person.
    async purgeRotated(personId?: number) {
        await query(`UPDATE SbConflicts c
            LEFT JOIN SbAccess s ON s.PersonId=c.PersonId
            SET c.Items=NULL, c.ClosedAt=NOW()
            WHERE c.ClosedAt IS NULL AND NOT (s.DeviceTokenHash <=> c.DeviceHash)
            ${personId === undefined ? '' : 'AND c.PersonId=?'}`,
            personId === undefined ? [] : [personId]);
    }

    async open(id: string, owner: ConflictOwner, items: string) {
        await query(`INSERT INTO SbConflicts (Id,PersonId,DeviceHash,Items) VALUES (?,?,?,?)
            ON DUPLICATE KEY UPDATE Id=Id`, [id, owner.personId, owner.deviceHash, items]);
    }

    async own(id: string, owner: ConflictOwner) {
        const rows = await query<Pick<Row, 'items' | 'choices'>[]>(
            `SELECT c.Items AS items, c.Choices AS choices FROM SbConflicts c ${active}
             WHERE c.Id=? AND c.PersonId=? AND c.DeviceHash=?`,
            [id, owner.personId, owner.deviceHash],
        );
        return rows[0];
    }

    async close(id: string, owner: ConflictOwner) {
        // A close can arrive before an earlier retry of open.
        await query(`INSERT INTO SbConflicts (Id, PersonId, DeviceHash, ClosedAt) VALUES (?,?,?,NOW())
            ON DUPLICATE KEY UPDATE
            Items=IF(PersonId=? AND DeviceHash=?, NULL, Items),
            ClosedAt=IF(PersonId=? AND DeviceHash=?, COALESCE(ClosedAt,NOW()), ClosedAt)`,
            [id, owner.personId, owner.deviceHash, owner.personId, owner.deviceHash, owner.personId, owner.deviceHash]);
    }

    async list(id?: string) {
        return query<Row[]>(`SELECT c.Id AS id, c.PersonId AS personId, c.Items AS items,
            c.Choices AS choices, c.CreatedAt AS createdAt FROM SbConflicts c ${active}
            WHERE c.ClosedAt IS NULL ${id ? 'AND c.Id=?' : ''} ORDER BY c.CreatedAt`, id ? [id] : []);
    }

    async decide(id: string, admin: number, choices: string) {
        const result = await query<{ affectedRows: number }>(
            `UPDATE SbConflicts c ${active}
            SET c.Choices=?, c.DecidedBy=?, c.DecidedAt=NOW()
            WHERE c.Id=? AND c.ClosedAt IS NULL AND c.Choices IS NULL`, [choices, admin, id]);
        return result.affectedRows === 1;
    }
}
