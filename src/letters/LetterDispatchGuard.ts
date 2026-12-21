import { DispatchError } from './mailDispatches/dispatchRules';
import NamedLockRepository, { LockHandle } from '../repositories/NamedLockRepository';
import LetterDispatchRepository from './LetterDispatchRepository';

export function assertMutable(state?: string, deleting = false) {
    if (state === 'SENDING' || state === 'TO_CLARIFY' || (deleting && state))
        throw new DispatchError('Pismo ma zlecenie wysyłki. Zakończ je przed zmianą pisma.', 409);
}

/** Łączy operacje DB i plikowe z przejęciem zlecenia. Nie utrzymuje transakcji podczas pracy z Dyskiem. */
export async function withMutableLetter<T>(id: number | undefined | null, work: () => Promise<T>, deleting = false): Promise<T> {
    if (id == null) return work();
    return withLetterDependencies([Number(id)], async conn => {
        assertMutable(await LetterDispatchRepository.dispatchState(conn!, id, deleting), deleting);
        return work();
    });
}

/** Powiązanie nie edytuje pisma. Blokujemy jego usunięcie, również dla odpowiedzi i „dotyczy”. */
export async function withLetterDependencies<T>(ids: (number | null | undefined)[], work: (conn?: LockHandle['conn']) => Promise<T>) {
    const ordered = [...new Set(ids.filter((id): id is number => id != null))].sort((a, b) => a - b);
    const locks = new NamedLockRepository();
    async function acquire(index: number, conn?: LockHandle['conn']): Promise<T> {
        if (index === ordered.length) return work(conn);
        const name = 'letter:dispatch:' + ordered[index];
        const lock = await (conn ? locks.tryLock(name, conn) : locks.tryLock(name));
        if (!lock) throw new DispatchError('Pismo jest teraz zmieniane.', 409);
        try { return await acquire(index + 1, lock.conn); }
        finally { await lock.release(); }
    }
    return acquire(0);
}
