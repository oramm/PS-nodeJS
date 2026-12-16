import { createHash } from 'crypto';

/** Wiadomość konta: trwały numer w folderze i klucz porównania treści. */
export interface MailItem { uid: number; key: string }

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

const header = (headers: string, name: string) =>
    new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(headers)?.[1]?.trim().replace(/\s+/g, ' ').toLowerCase() ?? '';

/**
 * Klucz wiadomości: Message-ID + SHA-256 treści (bajty po pierwszej pustej linii, bo przekierowanie zmienia tylko nagłówki)
 * + znormalizowany Subject + nagłówek Date. Różnica w którymkolwiek elemencie = inna wiadomość (kopiujemy obie; nadmiarowa kopia
 * jest dopuszczalna, utrata nie). Bez Message-ID: SHA-256 całej wiadomości.
 */
export function messageKey(source: Buffer): string {
    const crlf = source.indexOf('\r\n\r\n');
    const lf = source.indexOf('\n\n');
    const useCrlf = crlf !== -1 && (lf === -1 || crlf <= lf);
    const split = useCrlf ? crlf : lf;
    const bodyStart = split === -1 ? source.length : split + (useCrlf ? 4 : 2);
    const headers = source.subarray(0, split === -1 ? source.length : split).toString('latin1').replace(/\r?\n[ \t]+/g, ' ');
    const id = /^message-id:[ \t]*(<[^>\r\n]*>)/im.exec(headers)?.[1];
    return id
        ? `${id}|${sha256(source.subarray(bodyStart))}|${header(headers, 'subject')}|${header(headers, 'date')}`
        : `sha256:${sha256(source)}`;
}

/**
 * Wiadomości źródła bez odpowiednika w celu, z krotnością: tyle kopii klucza, ile ich zabrakło.
 * Służy i do planu kopiowania, i do kontroli przed usunięciem źródła (pusty wynik = wszystko jest w celu).
 */
export function uncovered(source: MailItem[], target: MailItem[]): MailItem[] {
    const have = new Map<string, number>();
    for (const item of target) have.set(item.key, (have.get(item.key) ?? 0) + 1);
    return source.filter(item => {
        const left = have.get(item.key) ?? 0;
        if (left > 0) { have.set(item.key, left - 1); return false; }
        return true;
    });
}

/** Foldery, w których numeracja UID zmieniła się od zapisanego stanu (albo folder zniknął): kopia nie jest już wiarygodna. */
export function uidValidityChanged(before: Record<string, string>, after: Record<string, string>): string[] {
    return Object.keys(before).filter(folder => before[folder] !== after[folder]);
}

/** Zapisany wcześniej stan numeracji UID (JSON z historii) -> mapa; nieczytelny zapis = brak wiedzy. */
export function parseUidValidity(json: string | null | undefined): Record<string, string> {
    try {
        const value = json ? JSON.parse(json) : {};
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
}

/** Wykaz folderów jest scalany, nie zastępowany: folder znany z wcześniejszej kopii nie znika z kontroli, a zapisana numeracja wygrywa. */
export const mergeUidValidity = (known: Record<string, string>, now: Record<string, string>): Record<string, string> => ({ ...now, ...known });
