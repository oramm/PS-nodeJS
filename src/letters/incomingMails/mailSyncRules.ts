/**
 * Reguły synchronizacji poczty projektów bez SQL i bez IMAP (POCZTA_PROJEKTU-2): który wiersz
 * IncomingMails dostaje wiadomość, dokąd wolno przesunąć kursor UID, jaka data jest prawidłowa.
 * Repozytorium tylko wykonuje decyzję, więc te same reguły sprawdzają testy jednostkowe.
 */

/** Wiersz IncomingMails znaleziony po Message-ID. */
export type ExistingMail = {
    id: number;
    contentHash: string | null;
    /** NULL = wiersz agenta (skill rejestracji pism), PARTIAL/COMPLETE = wiersz synchronizacji. */
    syncStatus: 'COMPLETE' | 'PARTIAL' | null;
    locations: number;
};

/** Wiersz już powiązany z tym samym położeniem (skrzynka, folder, UIDVALIDITY, UID). */
export type KnownLocation = { id: number; syncStatus: 'COMPLETE' | 'PARTIAL' | null };

export type StoreDecision =
    | { action: 'insert' }
    | { action: 'update'; id: number; overwrite: boolean }
    | { action: 'collision' };

/**
 * Gdzie zapisać wiadomość:
 * - to samo położenie już jest w bazie -> ten sam wiersz (ponowienie PARTIAL nadpisuje pustą treść);
 * - brak wiersza z tym Message-ID -> nowy wiersz;
 * - wiersz agenta bez położeń -> przyjmuje położenie bez porównania (nie ma odcisku);
 * - ten sam odcisk treści -> ta sama wiadomość w innym miejscu (np. Odebrane i Wysłane);
 * - w każdym innym razie (inny odcisk albo nie da się porównać, bo któraś strona ma samą kopertę)
 *   -> kolizja: osobny wiersz pod kluczem pochodnym. Wątpliwość rozstrzyga się na korzyść rozdzielenia,
 *   bo scalenie pokazałoby treść jednej skrzynki czytelnikom drugiej.
 */
export function decideStore(
    message: { contentHash: string | null; status: 'COMPLETE' | 'PARTIAL' },
    byLocation: KnownLocation | undefined,
    existing: ExistingMail | undefined,
): StoreDecision {
    if (byLocation) return { action: 'update', id: byLocation.id, overwrite: byLocation.syncStatus === 'PARTIAL' && message.status === 'COMPLETE' };
    if (!existing) return { action: 'insert' };
    if (existing.syncStatus === null && existing.locations === 0) return { action: 'update', id: existing.id, overwrite: false };
    if (message.contentHash && existing.contentHash === message.contentHash) return { action: 'update', id: existing.id, overwrite: false };
    return { action: 'collision' };
}

/**
 * Najwyższy UID, do którego wolno przesunąć kursor: wszystkie żądane UID-y do niego włącznie są
 * zapisane albo serwer potwierdził, że ich już nie ma. Zwraca `floor`, gdy pierwszy UID nie jest rozliczony.
 */
export function safeCursor(requested: number[], settled: Set<number>, floor: number): number {
    let cursor = floor;
    for (const uid of [...requested].sort((a, b) => a - b)) {
        if (!settled.has(uid)) break;
        cursor = uid;
    }
    return cursor;
}

/** Pierwsza prawidłowa data z listy (biblioteka IMAP potrafi oddać nieprawidłową datę jako tekst). */
export function validDate(...candidates: unknown[]): Date | null {
    for (const value of candidates) {
        if (value === null || value === undefined || value === '') continue;
        const date = value instanceof Date ? value : new Date(value as string);
        if (!Number.isNaN(date.getTime())) return date;
    }
    return null;
}
