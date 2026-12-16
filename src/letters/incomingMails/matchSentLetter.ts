/**
 * Czy mail z folderu Wysłane to wysyłka naszego pisma z pominięciem PS? Funkcja czysta: nic nie zapisuje,
 * liczy się przy odczycie Wysłanych i szczegółów oraz ponownie w `confirmSent`.
 *
 * Cechy: N = numer pisma jako samodzielny token w temacie albo nazwie załącznika; R = DOKŁADNY adres
 * e-mail adresata (To/Cc) zgodny z e-mailem podmiotu MAIN pisma; D = data maila w [data pisma, +45 dni].
 * Sam numer to słaby dowód (numery są czysto liczbowe), dlatego HIGH wymaga N, R i D razem.
 */
export type SentMatchLevel = 'HIGH' | 'LOW' | 'CONFLICT' | 'NONE';

export type SentMatchMail = {
    id: number;
    /** Data wysłania jako dzień kalendarzowy YYYY-MM-DD w Europe/Warsaw. */
    day: string;
    subject: string;
    attachmentNames: string[];
    /** Adresy z To i Cc. */
    recipients: string[];
    hasPdf: boolean;
};

export type SentMatchCandidate = {
    id: number;
    number: string;
    /** Data pisma YYYY-MM-DD. */
    creationDay: string;
    status: string;
    /** Mail, z którym pismo jest już powiązane (Letters.IncomingMailId). */
    incomingMailId: number | null;
    /** E-maile podmiotów MAIN pisma. */
    entityEmails: string[];
};

export type SentMatch = { level: SentMatchLevel; letterId?: number; letterNumber?: string; reasons: string[] };

const MAX_DAYS_AFTER = 45;

const dayNumber = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** Dzień kalendarzowy w Europe/Warsaw (data pisma i `registrationDate` liczą się w czasie polskim). */
export function warsawDay(date: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Numer jako samodzielny token: `7093` nie trafia w `170930` ani w `A7093`. */
export function hasNumberToken(text: string, number: string): boolean {
    if (!number.trim()) return false;
    return new RegExp(`(?<![0-9A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż])${escapeRegExp(number.trim())}(?![0-9A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż])`).test(text);
}

const isCancelled = (status: string) => /anul|cancel/i.test(status);

export function matchSentLetter(mail: SentMatchMail, candidates: SentMatchCandidate[]): SentMatch {
    const recipients = new Set(mail.recipients.map((a) => a.trim().toLowerCase()));
    const live = candidates.filter((c) => !isCancelled(c.status));
    const haystacks = [mail.subject, ...mail.attachmentNames];
    const addressed = (c: SentMatchCandidate) => c.entityEmails.some((e) => recipients.has(e.trim().toLowerCase()));
    const inWindow = (c: SentMatchCandidate) => {
        const delta = dayNumber(mail.day) - dayNumber(c.creationDay);
        return delta >= 0 && delta <= MAX_DAYS_AFTER;
    };
    const none = (reason: string): SentMatch => ({ level: 'NONE', reasons: [reason] });
    const conflict = (reason: string, letterId?: number): SentMatch => ({ level: 'CONFLICT', letterId, reasons: [reason] });

    const byNumber = live.filter((c) => haystacks.some((h) => hasNumberToken(h, c.number)));
    if (byNumber.length > 1) return conflict('Numer pasuje do kilku pism.');
    if (byNumber.length === 1) {
        const letter = byNumber[0];
        const found = { letterId: letter.id, letterNumber: letter.number };
        if (letter.incomingMailId === mail.id) return { level: 'NONE', ...found, reasons: ['Pismo jest już powiązane z tym mailem.'] };
        if (letter.incomingMailId !== null) return { level: 'CONFLICT', ...found, reasons: ['Pismo jest już powiązane z innym mailem.'] };
        if (dayNumber(mail.day) < dayNumber(letter.creationDay)) return { level: 'CONFLICT', ...found, reasons: ['Mail jest starszy niż pismo.'] };
        if (letter.entityEmails.length && !addressed(letter)) return { level: 'CONFLICT', ...found, reasons: ['Żaden adresat maila nie jest adresatem pisma.'] };
        if (!inWindow(letter)) return { level: 'NONE', ...found, reasons: ['Mail wysłano ponad 45 dni po dacie pisma.'] };
        return letter.entityEmails.length
            ? { level: 'HIGH', ...found, reasons: ['Numer pisma w temacie lub załączniku, adresat zgodny, data zgodna.'] }
            : { level: 'LOW', ...found, reasons: ['Numer pisma i data zgodne; podmioty pisma nie mają adresów e-mail.'] };
    }

    // Brak numeru: tylko pismo zatwierdzone, jeszcze niepowiązane z żadnym mailem, adresat i data zgodne, w mailu jest PDF.
    if (mail.hasPdf) {
        const guess = live.filter((c) => c.status === 'Zatwierdzony' && c.incomingMailId === null && addressed(c) && inWindow(c));
        if (guess.length === 1) return { level: 'LOW', letterId: guess[0].id, letterNumber: guess[0].number, reasons: ['Brak numeru w mailu; jedyne zatwierdzone pismo do tego adresata, z PDF w mailu.'] };
    }
    return none('Brak pasującego pisma.');
}

type Copy = { locationId: number; direction: 'IN' | 'OUT'; mailboxId: number; deletedAt: unknown; recipientAddresses: string | null };

/**
 * Jedna reguła wyboru kopii w Wysłanych dla propozycji i dla potwierdzenia, na zbiorze wszystkich czytelnych kopii OUT
 * (przed zawężeniem do projektu pisma). Bez wskazanej skrzynki - tylko jedyna kopia; ze wskazaną - kopia tej skrzynki,
 * o ile wszystkie jej kopie mają tych samych adresatów. Niejednoznaczność = brak kopii: brak propozycji i odmowa potwierdzenia.
 */
export function pickOutLocation<T extends Copy>(locations: T[], mailboxId?: number): T | undefined {
    const out = locations.filter((l) => l.direction === 'OUT' && !l.deletedAt).sort((a, b) => a.locationId - b.locationId);
    if (!mailboxId) return out.length === 1 ? out[0] : undefined;
    const own = out.filter((l) => l.mailboxId === mailboxId);
    return own.length && new Set(own.map((l) => l.recipientAddresses ?? '')).size === 1 ? own[0] : undefined;
}

/**
 * Kopia, z której pokazuje się adresatów (Do, DW): przy wskazanej skrzynce - jej kopia, inaczej (i gdy jej tam nie ma)
 * czytelna kopia o najniższym numerze położenia. `locations` to wyłącznie kopie czytelne dla osoby.
 */
export function pickRecipientCopy<T extends Pick<Copy, 'locationId' | 'mailboxId'>>(locations: T[], mailboxId?: number): T | undefined {
    const sorted = [...locations].sort((a, b) => a.locationId - b.locationId);
    return (mailboxId ? sorted.find((l) => l.mailboxId === mailboxId) : undefined) ?? sorted[0];
}
