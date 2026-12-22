/**
 * Reguły synchronizacji poczty projektów bez SQL i bez IMAP (POCZTA_PROJEKTU-2): który wiersz
 * IncomingMails dostaje wiadomość, dokąd wolno przesunąć kursor UID, jaka data jest prawidłowa.
 * Repozytorium tylko wykonuje decyzję, więc te same reguły sprawdzają testy jednostkowe.
 */

/** Skrzynki pobierane harmonogramem (MAIL_SYNC_MAILBOX_IDS, numery po przecinku). Pusta lista = żadna. */
export const autoSyncMailboxIds = () =>
    (process.env.MAIL_SYNC_MAILBOX_IDS ?? '').split(',').map((v) => Number(v.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);

type SyncStatus = 'COMPLETE' | 'PARTIAL';
type MailText = { body: string; subject: string; from: string; date: Date };

/** Wiersz IncomingMails znaleziony po położeniu albo po Message-ID. */
export type ExistingMail = MailText & {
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
    /** Account = CLEARED_ACCOUNT: koperta wyczyszczona przez cofnięcie 006. */
    envelopeCleared: boolean;
};

export type IncomingMessage = MailText & {
    messageId: string;
    threadKey: string;
    /** NULL przy PARTIAL i przy treści uciętej: bez pełnej treści nie da się porównać wiadomości. */
    contentHash: string | null;
    status: SyncStatus;
    cleanDecode: boolean;
};

/** Co zapis zmienia w istniejącym wierszu poza kolumnami uzupełnianymi tylko w puste pola. */
export type FillPlan = {
    /** Wiersz PARTIAL synchronizacji dostaje pełną treść zamiast pustej. */
    overwrite: boolean;
    refillBody: boolean;
    refillTo: boolean;
    /** Temat, nadawca, skrzynka i data wyczyszczone przez cofnięcie 006 - wpisywane z synchronizacji na nowo. */
    refillEnvelope: boolean;
    /** Zawsze ustawiony: wiersz z treścią z synchronizacji jest chroniony także bez położeń (mailProtected). */
    syncStatus: SyncStatus;
    /**
     * Kolumny sprzed migracji 006, które ten zapis wypełnia treścią z synchronizacji: trwały znacznik (IncomingMails.SyncWrittenFields),
     * po którym cofnięcie migracji czyści dokładnie je - także w wierszu przejętym potem przez skill.
     */
    syncWritten: SyncWrittenField[];
};

/**
 * Kolumny sprzed 006 (koperta i treść) wpisane przez synchronizację, czyszczone przy cofnięciu migracji 006 - stary backend
 * oddaje je przy duplikacie bez sprawdzania dostępu. MessageId zostaje: to klucz, który wołający sam podaje.
 * Pozostałe kolumny synchronizacji down usuwa.
 */
export type SyncWrittenField = 'Body' | 'To' | 'Subject' | 'From' | 'Account' | 'Date';
const ENVELOPE: SyncWrittenField[] = ['Subject', 'From', 'Account', 'Date'];
/** Account po cofnięciu 006 (006_mail_sync_down.sql): stary backend wymaga niepustej skrzynki, a znacznik nie nazywa żadnej. */
export const CLEARED_ACCOUNT = 'wyczyszczone-006';
export const SYNC_WRITTEN_ON_INSERT: SyncWrittenField[] = ['Body', 'To', ...ENVELOPE];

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
export function planFill(row: Pick<ExistingMail, 'syncStatus' | 'bodyEmpty' | 'toEmpty' | 'envelopeCleared'>, message: Pick<IncomingMessage, 'status'>, overwrite: boolean): FillPlan {
    const refillBody = !overwrite && row.bodyEmpty && message.status === 'COMPLETE';
    const hasBody = !row.bodyEmpty || refillBody || overwrite;
    const refillTo = !overwrite && row.toEmpty;
    const refillEnvelope = !overwrite && row.envelopeCleared;
    return {
        overwrite,
        refillBody,
        refillTo,
        refillEnvelope,
        syncStatus: overwrite ? 'COMPLETE' : row.syncStatus ?? (hasBody ? 'COMPLETE' : 'PARTIAL'),
        // overwrite: wiersz PARTIAL założyła synchronizacja (Account i Date oznaczone przy wstawieniu)
        syncWritten: overwrite
            ? ['Body', 'To', 'Subject', 'From']
            : [...(refillBody ? (['Body'] as const) : []), ...(refillTo ? (['To'] as const) : []), ...(refillEnvelope ? ENVELOPE : [])],
    };
}

const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();

function matchesAgentMail(row: ExistingMail, message: IncomingMessage): boolean {
    const body = normalized(row.body);
    if (body) return body === normalized(message.body);
    const subject = normalized(row.subject);
    const from = normalized(row.from);
    return !!subject && !!from && subject === normalized(message.subject) && from === normalized(message.from)
        && row.date.getTime() > 0 && message.date.getTime() > 0
        && Math.abs(row.date.getTime() - message.date.getTime()) <= 60_000;
}

/**
 * Gdzie zapisać wiadomość:
 * - to samo położenie już jest w bazie -> ten sam wiersz, z jego zapisanym kluczem (także pochodnym po kolizji);
 *   ponowienie PARTIAL nadpisuje pustą treść;
 * - brak wiersza z tym Message-ID -> nowy wiersz;
 * - wiersz agenta wymaga zgodności treści albo, przy jej braku, tematu, nadawcy i daty;
 * - ten sam pełny odcisk treści -> ta sama wiadomość w innym miejscu (np. Odebrane i Wysłane);
 * - w każdym innym razie (inny odcisk albo nie da się porównać: sama koperta, treść ucięta - także wobec dawnej koperty)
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
    // Wiadomość niepełna albo ucięta nigdy nie łączy się z innym wierszem.
    if (!message.contentHash) return { action: 'collision' };
    if (existing.syncStatus === null && existing.locations === 0 && !existing.contentHash
        && message.cleanDecode && matchesAgentMail(existing, message)) return update();
    if (existing.contentHash === message.contentHash) return update();
    return { action: 'collision' };
}

/**
 * Po kolizji: wiersz pod kluczem pochodnym (`twin`) jest użyty tylko przy zgodnym pełnym odcisku - bez wyjątku dla
 * wiersza bez położeń i bez statusu. Każdy inny zastany wiersz pochodny (inna treść, brak odcisku po którejś stronie,
 * np. wiersz z pismem zostawiony przez cofnięcie 006) to znowu kolizja: wołający bierze kolejny klucz pochodny,
 * więc różne treści nigdy się nie łączą, a folder nie staje.
 */
export function decideCollision(message: IncomingMessage, derivedId: string, twin: ExistingMail | undefined): StoreDecision {
    const keys = collisionKeys(message, derivedId);
    if (!twin) return { action: 'insert', ...keys };
    if (message.contentHash && twin.contentHash === message.contentHash) return { action: 'update', id: twin.id, ...keys, fill: planFill(twin, message, false) };
    return { action: 'collision' };
}

/** Ile kolejnych kluczy pochodnych sprawdza zapis jednej wiadomości, zanim uzna stan za niespójny. */
export const MAX_COLLISION_DEPTH = 3;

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
