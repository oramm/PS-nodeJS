import mysql from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';

export type LockHandle = { conn: mysql.PoolConnection; release(): Promise<void> };

export default class NamedLockRepository {
    /** Blokada nazwana MariaDB na dedykowanym połączeniu: ten sam folder nie jest synchronizowany dwa razy naraz, także między dynami. */
    async tryLock(name: string, existing?: mysql.PoolConnection): Promise<LockHandle | null> {
        const conn = existing ?? await ToolsDb.pool.getConnection();
        try {
            const [rows] = (await conn.query('SELECT GET_LOCK(?, 0) AS got', [name])) as any;
            if (Number(rows[0]?.got) !== 1) {
                if (!existing) conn.release();
                return null;
            }
        } catch (error) {
            if (!existing) conn.release();
            throw error;
        }
        return {
            conn,
            release: async () => {
                try {
                    await conn.query('SELECT RELEASE_LOCK(?)', [name]);
                } finally {
                    if (!existing) conn.release();
                }
            },
        };
    }

}
