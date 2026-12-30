import type { MailReader } from '../mailboxes/mailPrivacy';
import { withLockConnection } from '../tools/lockConnection';
import { DispatchError } from './mailDispatches/dispatchRules';
import NamedLockRepository, { LockHandle } from '../repositories/NamedLockRepository';
import LetterDispatchRepository from './LetterDispatchRepository';

export const managedByEnvi = () => new DispatchError('Wysyłkę tego pisma prowadzi ENVI', 409);

export function assertMutable(state?: string, deleting = false) {
    if (state === 'PRIVATE') throw managedByEnvi();
    if (state === 'SENDING' || state === 'TO_CLARIFY' || (deleting && state))
        throw new DispatchError('Pismo ma zlecenie wysyłki. Zakończ je przed zmianą pisma.', 409);
}

/** Łączy operacje DB i plikowe z przejęciem zlecenia. Nie utrzymuje transakcji podczas pracy z Dyskiem. */
export async function withMutableLetter<T>(id: number | undefined | null, work: (conn?: LockHandle['conn'], state?: string) => Promise<T>, deleting = false, envelope = false, user?: MailReader): Promise<T> {
    if (id == null) return work();
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new DispatchError('Nieprawidłowy numer pisma.', 400);
    return withLetterDependencies([Number(id)], async conn => {
        const state = await LetterDispatchRepository.dispatchState(conn!, id, deleting, user);
        assertMutable(state, deleting);
        if (envelope && (state === 'SENT' || state === 'ATTEMPTED')) throw new DispatchError('Kopertą pisma zarządza wysyłka PS.', 409);
        return withLockConnection(conn!, () => work(conn, state));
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
