import { AsyncLocalStorage } from 'async_hooks';
import type { PoolConnection } from 'mysql2/promise';

// Starsze ścieżki edycji, podpisu i konsolidacji wywołują ToolsDb przez wiele warstw.
// Właścicielem pozostaje blokada. Zadania odroczone nie mogą użyć zwróconego połączenia.
const owner = new AsyncLocalStorage<{ conn?: PoolConnection }>();
export const lockConnection = () => owner.getStore()?.conn;
export async function withLockConnection<T>(conn: PoolConnection, work: () => Promise<T>) {
    const context: { conn?: PoolConnection } = { conn };
    try { return await owner.run(context, work); }
    finally { context.conn = undefined; }
}
