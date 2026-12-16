import { ImapFlow } from 'imapflow';
import { MailItem, messageKey, uidValidityChanged, uncovered } from './mailCompare';

export type MailLogin = { address: string; password: string };
/** Stan numeracji UID folderów w chwili kopiowania (nazwa folderu -> UIDVALIDITY). */
export type UidValidityMap = Record<string, string>;
export type CopyResult = { ok: boolean; copied: number; uidValidity: UidValidityMap; detail?: string };
/** incomplete = kontroli nie da się rozstrzygnąć (niepełny odczyt albo brak połączenia): to nie jest niezgodność i nie wolno jej ponawiać aż do sukcesu. */
export type VerifyResult = { ok: boolean; detail?: string; incomplete?: boolean };

/** Operacje na poczcie, których używa zmiana adresu (do podmiany w testach). */
export interface MailOps {
    /**
     * known = foldery znane z wcześniejszych odczytów (muszą nadal istnieć w źródle); folderFound jest wołane od razu po odczycie
     * folderu źródła, przed kopiowaniem jego wiadomości, żeby wiedza o folderze przetrwała przerwanie.
     */
    copyMissing(from: MailLogin, to: MailLogin, progress?: () => Promise<void>, known?: UidValidityMap,
        folderFound?: (path: string, uidValidity: string) => Promise<void>): Promise<CopyResult>;
    verifyCopied(from: MailLogin, to: MailLogin, uidValidity: UidValidityMap): Promise<VerifyResult>;
    canLogin(login: MailLogin): Promise<boolean>;
}

const client = (login: MailLogin) => new ImapFlow({
    host: process.env.MAILBOX_IMAP_HOST?.trim() || 'mail.envi.com.pl',
    port: Number(process.env.MAILBOX_IMAP_PORT) || 993,
    secure: process.env.MAILBOX_IMAP_SECURE !== 'false',
    auth: { user: login.address, pass: login.password },
    logger: false,
});

/** Własne komunikaty: tekst wyjątku IMAP nie trafia do historii ani logów (może zawierać dane logowania). */
const connectionProblem = 'Nie udało się połączyć z serwerem poczty (IMAP) albo logowanie zostało odrzucone.';

async function withClients<T>(logins: MailLogin[], work: (clients: ImapFlow[]) => Promise<T>): Promise<T> {
    const clients = logins.map(client);
    try {
        for (const c of clients) await c.connect();
        return await work(clients);
    } finally {
        for (const c of clients) await c.logout().catch(() => undefined);
    }
}

/** Niepełny odczyt (brak treści, UID albo mniej wiadomości niż zgłasza folder) zatrzymuje operację; wiadomości nie wolno pominąć. */
export class IncompleteReadError extends Error {}

/** Lista folderów; każda skrzynka ma INBOX, więc lista bez niego to niepełny odczyt, a nie pusta skrzynka. */
export async function folderPaths(c: Pick<ImapFlow, 'list'>): Promise<string[]> {
    const paths = (await c.list()).filter(f => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent')).map(f => f.path);
    if (!paths.some(path => path.toUpperCase() === 'INBOX')) throw new IncompleteReadError('Serwer nie zwrócił listy folderów (brak INBOX).');
    return paths;
}

/** Minimalny kształt klienta IMAP potrzebny do odczytu folderu (podmieniany w testach). */
export interface FolderReader {
    mailbox: false | { exists: number; uidValidity: bigint | string | number };
    getMailboxLock(path: string, options: { readOnly: boolean }): Promise<{ release(): void }>;
    fetch(range: string, query: { uid: true; source: true }, options: { uid: true }): AsyncIterable<{ uid?: number; source?: Buffer }>;
}

/** Klucze wszystkich wiadomości folderu (czyta całą treść, po UID) i UIDVALIDITY. Pusty folder = []. */
export async function scanFolder(c: FolderReader, path: string): Promise<{ items: MailItem[]; uidValidity: string }> {
    const lock = await c.getMailboxLock(path, { readOnly: true });
    try {
        if (!c.mailbox) throw new IncompleteReadError('Folder nie został otwarty.');
        const uidValidity = String(c.mailbox.uidValidity ?? '');
        if (!uidValidity) throw new IncompleteReadError('Brak numeracji UID folderu.');
        const expected = c.mailbox.exists;
        if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0)
            throw new IncompleteReadError('Serwer nie podał liczby wiadomości folderu.');
        const items: MailItem[] = [];
        const seen = new Set<number>();
        if (expected > 0)
            for await (const m of c.fetch('1:*', { uid: true, source: true }, { uid: true })) {
                if (!m.uid || !m.source) throw new IncompleteReadError('Serwer nie zwrócił numeru albo treści wiadomości.');
                if (seen.has(m.uid)) throw new IncompleteReadError('Serwer zwrócił ten sam numer wiadomości dwa razy.');
                seen.add(m.uid);
                items.push({ uid: m.uid, key: messageKey(m.source) });
            }
        // Poczta, która doszła w trakcie odczytu, może zwiększyć liczbę; mniej niż zgłosił folder = odczyt niepełny.
        if (items.length < expected) throw new IncompleteReadError(`Odczytano ${items.length} z ${expected} wiadomości folderu.`);
        return { items, uidValidity };
    } finally { lock.release(); }
}

export const mailOps: MailOps = {
    /** Logowanie z kilkoma próbami: świeżo założone konto bywa przez chwilę niedostępne dla IMAP. */
    async canLogin(login) {
        for (let attempt = 0; attempt < 4; attempt++) {
            if (attempt) await new Promise(resolve => setTimeout(resolve, 1500));
            const c = client(login);
            try { await c.connect(); return true; } catch { /* kolejna próba */ }
            finally { await c.logout().catch(() => undefined); }
        }
        return false;
    },

    /**
     * Kopiuje do `to` wiadomości z `from`, których tam jeszcze nie ma (klucz Message-ID + SHA-256 treści, z krotnością),
     * po UID, z flagami i datą przyjęcia. Niczego nie kasuje; powtórzenie nie dubluje.
     */
    async copyMissing(from, to, progress, known = {}, folderFound) {
        const uidValidity: UidValidityMap = {};
        let copied = 0;
        try {
            await withClients([from, to], async ([src, dst]) => {
                const existing = new Set(await folderPaths(dst));
                const sourcePaths = await folderPaths(src);
                const vanished = Object.keys(known).filter(path => !sourcePaths.includes(path));
                if (vanished.length) throw new IncompleteReadError(`Znany folder nie występuje na starym koncie: ${vanished.join(', ')}.`);
                for (const path of sourcePaths) {
                    if (!existing.has(path)) { await dst.mailboxCreate(path); existing.add(path); }
                    const source = await scanFolder(src as unknown as FolderReader, path);
                    uidValidity[path] = source.uidValidity;
                    if (folderFound) await folderFound(path, source.uidValidity);
                    const target = await scanFolder(dst as unknown as FolderReader, path);
                    for (const item of uncovered(source.items, target.items)) {
                        const lock = await src.getMailboxLock(path, { readOnly: true });
                        const chunks: Buffer[] = [];
                        let meta: { flags?: Set<string>; internalDate?: Date | string } | false = false;
                        try {
                            meta = await src.fetchOne(String(item.uid), { flags: true, internalDate: true }, { uid: true });
                            const { content } = await src.download(String(item.uid), undefined, { uid: true });
                            for await (const chunk of content) chunks.push(chunk as Buffer);
                        } finally { lock.release(); }
                        const body = Buffer.concat(chunks);
                        // Treść pobrana drugi raz musi dać ten sam klucz, inaczej źródło zmieniło się w trakcie.
                        if (messageKey(body) !== item.key) throw new Error('source-changed');
                        await dst.append(path, body, [...(meta ? meta.flags ?? [] : [])].filter(f => f !== '\\Recent'),
                            meta && meta.internalDate ? new Date(meta.internalDate) : undefined);
                        copied++;
                        if (progress) await progress();
                    }
                }
            });
        } catch (error) {
            const detail = error instanceof IncompleteReadError ? `Niepełny odczyt poczty: ${error.message}`
                : error instanceof Error && error.message === 'source-changed'
                    ? 'Wiadomość na starym koncie zmieniła się w trakcie kopiowania.' : connectionProblem;
            return { ok: false, copied, uidValidity, detail };
        }
        return { ok: true, copied, uidValidity };
    },

    /**
     * Kontrola przed usunięciem źródła: UIDVALIDITY folderów bez zmian od kopii, a każda wiadomość starego konta ma
     * w nowym odpowiednik (klucz, z krotnością). Sama liczba i suma rozmiarów nie wystarczają.
     */
    async verifyCopied(from, to, uidValidity) {
        try {
            return await withClients([from, to], async ([src, dst]) => {
                const now: UidValidityMap = {};
                const missing: string[] = [];
                const targetPaths = new Set(await folderPaths(dst));
                const sourcePaths = await folderPaths(src);
                // Znany folder, którego nie ma przy kontroli, to nie zwykła niezgodność: nie ponawiamy do skutku.
                const vanished = Object.keys(uidValidity).filter(path => !sourcePaths.includes(path));
                if (vanished.length) throw new IncompleteReadError(`Znany folder nie występuje na starym koncie: ${vanished.join(', ')}.`);
                for (const path of sourcePaths) {
                    const source = await scanFolder(src as unknown as FolderReader, path);
                    now[path] = source.uidValidity;
                    if (!targetPaths.has(path)) { if (source.items.length) missing.push(`${path} (brak folderu)`); continue; }
                    const lacking = uncovered(source.items, (await scanFolder(dst as unknown as FolderReader, path)).items);
                    if (lacking.length) missing.push(`${path} (brakuje ${lacking.length})`);
                }
                const changed = uidValidityChanged(uidValidity, now);
                if (changed.length) return { ok: false, detail: `Zmieniła się numeracja wiadomości w folderach: ${changed.join(', ')}.` };
                return missing.length
                    ? { ok: false, detail: `W nowym koncie brakuje wiadomości ze starego: ${missing.join(', ')}.` }
                    : { ok: true };
            });
        } catch (error) {
            return { ok: false, incomplete: true, detail: error instanceof IncompleteReadError ? `Niepełny odczyt poczty: ${error.message}` : connectionProblem };
        }
    },
};
