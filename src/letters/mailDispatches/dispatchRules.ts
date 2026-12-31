import addressparser from 'nodemailer/lib/addressparser';
import { parseReferences } from '../incomingMails/mailHeaders';

export class DispatchError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}
export const conflict = () => new DispatchError('Stan lub wersja zlecenia uległy zmianie. Odśwież widok.', 409);
export const dispatchMailboxIds = () => new Set((process.env.MAIL_DISPATCH_MAILBOX_IDS ?? '').split(',').map(s => s.trim()));
export const unavailable = () => new DispatchError('Nie znaleziono zlecenia lub powiązania.', 404);
export type State = 'DRAFT' | 'SENDING' | 'SENT' | 'TO_CLARIFY';
export type Reason = 'PARTIAL' | 'REJECTED' | 'UNKNOWN';
export type Event = 'CLAIM' | 'PRE_FAILURE' | 'ACCEPTED' | Reason | 'BACK_TO_DRAFT' | 'CONFIRM_SENT' | 'RESEND';
export type Snapshot = {
    state: State; attempt: number; clarifyReason: Reason | null; smtpStartedAt: Date | null;
    copyState: 'NONE' | 'PENDING' | 'OK' | 'FAILED';
};

export function pendingCopyBlocksReturn(s: Snapshot, event: Event) {
    return event === 'BACK_TO_DRAFT' && s.state === 'TO_CLARIFY' && s.clarifyReason === 'PARTIAL' && s.copyState === 'PENDING';
}

/** Brak przejścia oznacza brak prawa do zmiany zlecenia (wynik nadal trafia do historii próby). */
export function transition(s: Snapshot, event: Event, attempt: number, confirmed = false) {
    if (s.attempt !== attempt || pendingCopyBlocksReturn(s, event)) return null;
    const next = (state: State, clarifyReason: Reason | null = null) =>
        ({ state, clarifyReason, attempt: attempt + Number(state === 'SENDING' || state === 'DRAFT') });
    if (s.state === 'DRAFT' && event === 'CLAIM') return next('SENDING');
    if (s.state === 'TO_CLARIFY') {
        if (s.clarifyReason === 'REJECTED' && event === 'BACK_TO_DRAFT') return next('DRAFT');
        if (s.clarifyReason === 'PARTIAL') {
            if (event === 'CONFIRM_SENT') return next('SENT');
            return confirmed && event === 'BACK_TO_DRAFT' ? next('DRAFT') : null;
        }
        if (s.clarifyReason !== 'UNKNOWN') return null;
        if (event === 'CONFIRM_SENT') return next('SENT');
        if (confirmed && event === 'RESEND') return next('DRAFT');
    } else if (s.state !== 'SENDING') return null;
    if (!s.smtpStartedAt) return event === 'PRE_FAILURE' ? next('DRAFT') : null;
    if (event === 'ACCEPTED') return next('SENT');
    if (event === 'REJECTED' || event === 'PARTIAL' || (event === 'UNKNOWN' && s.state === 'SENDING'))
        return next('TO_CLARIFY', event);
    return null;
}

export const STALLED_MINUTES = 15;
export function stalled(s: Snapshot & { claimedAt: Date | null }, now: number): Event | null {
    const started = s.smtpStartedAt ?? s.claimedAt;
    if (s.state !== 'SENDING' || !started || now - started.getTime() <= STALLED_MINUTES * 60_000) return null;
    return s.smtpStartedAt ? 'UNKNOWN' : 'PRE_FAILURE';
}

export const ADDRESS = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
export type Address = { name: string; address: string };
export const internal = (a: Address) => /@envi\.com\.pl$/i.test(a.address);
export const CHOOSE_REPLY = 'CHOOSE_REPLY';
export const replyPrompt = 'Wskaż pismo źródłowe lub wybierz „To nie jest odpowiedź”. PS oznaczy odpowiedź tylko na jedno pismo.';

export function addresses(input: string | Address[], exclude: Address[] = []): Address[] {
    const seen = new Set(exclude.map(a => a.address.toLowerCase()));
    const parsed = typeof input === 'string' ? addressparser(input, { flatten: true }) : input;
    if (!Array.isArray(parsed)) throw new DispatchError('Nieprawidłowa lista adresatów.');
    const result: Address[] = [];
    for (const a of parsed) {
        const name = a?.name ?? '';
        const value = typeof a?.address === 'string' ? a.address.trim() : '';
        if (typeof name !== 'string' || /[\r\n\x00]/.test(name) || value.length > 254 ||
            !ADDRESS.test(value))
            throw new DispatchError(`Nieprawidłowy adres e-mail: „${`${name} ${value}`.trim().slice(0, 254)}”. Popraw go w wiadomości albo w kontaktach.`);
        // Bez separatora parser chowa adres jednej osoby w nazwie drugiej i mail do niej nie wychodzi.
        if (typeof input === 'string' && name.split(/[\s,;<>()"']+/).some(word => ADDRESS.test(word) && word.toLowerCase() !== value.toLowerCase()))
            throw new DispatchError(`Oddziel adresy przecinkiem: „${name} ${value}”.`);
        if (!seen.has(value.toLowerCase())) result.push({ name, address: value });
        seen.add(value.toLowerCase());
    }
    return result;
}

export function envelope(from: string, to: Address[], cc: Address[], pattern?: string) {
    const recipients = addresses([...to, ...cc]).map(a => a.address);
    if (!to.length || recipients.length > 150 || recipients.length !== to.length + cc.length)
        throw new DispatchError('Wymagany adresat Do i maksymalnie 150 różnych adresatów.');
    let allowed: RegExp | undefined;
    try {
        if (pattern?.trim()) allowed = new RegExp('^(?:' + pattern.trim() + ')$', 'i');
    } catch { /* błędna konfiguracja zamyka wysyłkę */ }
    if (!allowed || !recipients.every(a => allowed!.test(a))) throw new DispatchError('Adresat poza listą dozwoloną w pilotażu.');
    return { from: addresses([{ name: '', address: from }])[0].address, to: recipients };
}

export const MAX_RAW = 52_428_800 - 65_536;
export function checkSize(bytes: number) {
    if (bytes > MAX_RAW) throw new DispatchError('Wiadomość po złożeniu przekracza limit rozmiaru.');
}
export const letterSubject = (number: string, description: string) =>
    ('Pismo nr ' + number + ' - ' + description).replace(/[\r\n]+/g, ' ').slice(0, 200);
export const quote = (body: string) => body.split(/\r?\n/).map(line => '> ' + line).join('\n');
export const references = (header: string | null, id: string) => [...parseReferences(header).filter(r => r !== id), id].slice(-20).join(' ');

/** Wysłanie choć do jednego DW wymaga kopii, ale nie zamyka pisma. */
export function effects(result: Event) {
    return {
        closeLetter: result === 'ACCEPTED' || result === 'CONFIRM_SENT',
        copy: result === 'ACCEPTED' || result === 'CONFIRM_SENT' || result === 'PARTIAL',
    };
}
export function isLetterFile(p: { kind: string; source?: string }) {
    return p.kind === 'DRIVE' && (!p.source || p.source === 'LETTER');
}
export function ready(d: { subject: string; letterId: number | null; attachments: { kind: string; source?: string }[]; pdfOlderAck: string | null; warnings: string[] }, warning: string | null) {
    if (d.warnings.includes(CHOOSE_REPLY)) throw new DispatchError(replyPrompt);
    if (!d.subject.trim()) throw new DispatchError('Wpisz temat wiadomości.');
    if (d.letterId && !d.attachments.some(isLetterFile)) throw new DispatchError('Dołącz plik pisma.');
    if (warning && d.pdfOlderAck !== warning) throw new DispatchError('Dokument zmieniono po utworzeniu PDF. Potwierdź wersję.', 409);
}
