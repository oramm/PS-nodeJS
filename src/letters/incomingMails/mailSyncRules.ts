/**
 * Reguły synchronizacji poczty projektów bez SQL i bez IMAP (POCZTA_PROJEKTU-2): który wiersz
 * IncomingMails dostaje wiadomość, dokąd wolno przesunąć kursor UID, jaka data jest prawidłowa.
 * Repozytorium tylko wykonuje decyzję, więc te same reguły sprawdzają testy jednostkowe.
 */

type SyncStatus = 'COMPLETE' | 'PARTIAL';

/** Wiersz IncomingMails znaleziony po położeniu albo po Message-ID. */
export type ExistingMail = {
    id: number;
    /** Zapisany klucz: przy wierszu kolizyjnym pochodny, nie Message-ID z nagłówka. */
    messageId: string;
    /** NULL = odcisk niedostępny (sama koperta, treść ucięta albo wiersz agenta): taki wiersz z niczym się nie łączy. */
    contentHash: string | null;
    /** NULL = wiersz agenta (skill rejestracji pism) albo wiersz zostawiony przez cofnięcie migracji. */
    syncStatus: SyncStatus | null;
    locations: number;
    /** Treść albo Do wyczyszczone (cofnięcie migracji 006 zostawia wiersze z pismem bez treści). */
    bodyEmpty: boolean;
    toEmpty: boolean;
};

export type IncomingMessage = { messageId: string; threadKey: string; contentHash: string | null; status: SyncStatus };

/** Co zapis zmienia w istniejącym wierszu poza kolumnami uzupełnianymi tylko w puste pola. */
export type FillPlan = {
    /** Wiersz PARTIAL synchronizacji dostaje pełną treść zamiast pustej. */
    overwrite: boolean;
    refillBody: boolean;
    refillTo: boolean;
    /** Zawsze ustawiony: wiersz z treścią z synchronizacji jest chroniony także bez położeń (mailProtected). */
    syncStatus: SyncStatus;
};

export type StoreDecision =
    | { action: 'insert'; messageId: string; threadKey: string }
    | { action: 'update'; id: number; messageId: string; threadKey: string; fill: FillPlan }
    | { action: 'collision' };

/**
 * Klucze wiadomości zapisanej pod kluczem pochodnym. Wątek bez nagłówków odpowiedzi to sam Message-ID,
 * więc po kolizji staje się kluczem pochodnym - wiadomość nie dołącza do wątku drugiej.
 */
export function collisionKeys(message: IncomingMessage, derivedId: string): { messageId: string; threadKey: string } {
    return { messageId: derivedId, threadKey: message.threadKey === message.messageId ? derivedId : message.threadKey };
}

/**
 * Uzupełnienie istniejącego wiersza. Status synchronizacji ustawia każdy zapis: wiersz agenta albo wiersz po
 * cofnięciu migracji, do którego synchronizacja dopisała treść, przestaje wyglądać na dawną kopertę skilla
 * i zostaje chroniony regułą skrzynki także po utracie położeń (np. zmiana UIDVALIDITY).
 */
export function planFill(row: Pick<ExistingMail, 'syncStatus' | 'bodyEmpty' | 'toEmpty'>, message: Pick<IncomingMessage, 'status'>, overwrite: boolean): FillPlan {
    const refillBody = !overwrite && row.bodyEmpty && message.status === 'COMPLETE';
    const hasBody = !row.bodyEmpty || refillBody || overwrite;
    return {
        overwrite,
        refillBody,
        refillTo: !overwrite && row.toEmpty,
        syncStatus: overwrite ? 'COMPLETE' : row.syncStatus ?? (hasBody ? 'COMPLETE' : 'PARTIAL'),
    };
}

/**
 * Gdzie zapisać wiadomość:
 * - to samo położenie już jest w bazie -> ten sam wiersz, z jego zapisanym kluczem (także pochodnym po kolizji);
 *   ponowienie PARTIAL nadpisuje pustą treść;
 * - brak wiersza z tym Message-ID -> nowy wiersz;
 * - wiersz agenta bez położeń -> przyjmuje położenie bez porównania (nie ma odcisku);
 * - ten sam pełny odcisk treści -> ta sama wiadomość w innym miejscu (np. Odebrane i Wysłane);
 * - w każdym innym razie (inny odcisk albo nie da się porównać: sama koperta, treść ucięta)
 *   -> kolizja: osobny wiersz pod kluczem pochodnym. Wątpliwość rozstrzyga się na korzyść rozdzielenia,
 *   bo scalenie pokazałoby treść jednej skrzynki czytelnikom drugiej.
 */
export function decideStore(message: IncomingMessage, byLocation: ExistingMail | undefined, existing: ExistingMail | undefined): StoreDecision {
    if (byLocation) {
        const keys = byLocation.messageId === message.messageId ? message : collisionKeys(message, byLocation.messageId);
        const overwrite = byLocation.syncStatus === 'PARTIAL' && message.status === 'COMPLETE';
        return { action: 'update', id: byLocation.id, messageId: keys.messageId, threadKey: keys.threadKey, fill: planFill(byLocation, message, overwrite) };
    }
    if (!existing) return { action: 'insert', messageId: message.messageId, threadKey: message.threadKey };
    const update = (): StoreDecision => ({ action: 'update', id: existing.id, messageId: message.messageId, threadKey: message.threadKey, fill: planFill(existing, message, false) });
    if (existing.syncStatus === null && existing.locations === 0) return update();
    if (message.contentHash && existing.contentHash === message.contentHash) return update();
    return { action: 'collision' };
}

/**
 * Po kolizji: wiersz pod kluczem pochodnym (`twin`) jest użyty tylko po ponownym porównaniu odcisków.
 * Druga kolizja na kluczu pochodnym (inna treść w tym samym położeniu) to stan niespójny - błąd zatrzymuje
 * folder z komunikatem, zamiast scalać różne wiadomości.
 */
export function decideCollision(message: IncomingMessage, derivedId: string, twin: ExistingMail | undefined): StoreDecision {
    const derived = { ...message, ...collisionKeys(message, derivedId) };
    const decision = decideStore(derived, undefined, twin);
    if (decision.action === 'collision') throw new Error(`Kolizja klucza pochodnego ${derivedId}: różna treść w tym samym położeniu.`);
    return decision;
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
