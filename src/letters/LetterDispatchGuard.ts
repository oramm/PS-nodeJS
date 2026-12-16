import { DispatchError } from './mailDispatches/dispatchRules';
import NamedLockRepository from '../repositories/NamedLockRepository';
import LetterDispatchRepository from './LetterDispatchRepository';

export function assertMutable(state?: string, deleting = false) {
    if (state === 'SENDING' || state === 'TO_CLARIFY' || (deleting && state))
        throw new DispatchError('Pismo ma zlecenie wysyłki. Zakończ je przed zmianą pisma.', 409);
}

/** Łączy operacje DB i plikowe z przejęciem zlecenia. Nie utrzymuje transakcji podczas pracy z Dyskiem. */
export async function withMutableLetter<T>(id: number | undefined | null, work: () => Promise<T>, deleting = false): Promise<T> {
    if (id == null) return work();
    const lock = await new NamedLockRepository().tryLock('letter:dispatch:' + Number(id));
    if (!lock) throw new DispatchError('Pismo jest teraz zmieniane.', 409);
    try {
        assertMutable(await LetterDispatchRepository.dispatchState(lock.conn, id, deleting), deleting);
        return await work();
    } finally { await lock.release(); }
}
