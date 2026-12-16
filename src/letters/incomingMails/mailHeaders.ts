import { isUtf8 } from 'buffer';
import { createHash } from 'crypto';
import iconv from 'iconv-lite';

/**
 * Funkcje czyste do synchronizacji poczty projektów (POCZTA_PROJEKTU-2): tożsamość wiadomości,
 * wątek, zalączniki z BODYSTRUCTURE, tekst do wyszukiwania. Bez I/O.
 */

const MAX_MESSAGE_ID = 255;

const sha = (algorithm: 'sha1' | 'sha256', data: string | Buffer) =>
    createHash(algorithm).update(data).digest('hex');

/**
 * Jedna postać Message-ID dla synchronizacji i dla POST /incomingMail (skill): bez spacji,
 * w nawiasach `<>`. Zbyt długi (kolumna ma 255 znaków, a pusty sql_mode ucinałby po cichu)
 * zamienia się na skrót. Pusty -> null.
 */
export function normalizeMessageId(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const inner = raw.replace(/\s+/g, '').replace(/^<+/, '').replace(/>+$/, '');
    if (!inner) return null;
    const id = `<${inner}>`;
    return id.length > MAX_MESSAGE_ID ? `<${sha('sha1', id)}@ps.long-message-id>` : id;
}

/** Wszystkie `<id>` z nagłówka References (zawijany, wielokrotny), w kolejności, bez powtórzeń. */
export function parseReferences(header: string | string[] | undefined | null): string[] {
    const text = Array.isArray(header) ? header.join(' ') : header ?? '';
    const found = [...text.matchAll(/<[^<>\s]+>/g)].map((m) => normalizeMessageId(m[0])!);
    return [...new Set(found)];
}

export type SyntheticIdInput = {
    date?: Date | string | null;
    from?: string;
    subject?: string;
    size?: number | null;
    /** Miejsce na serwerze - wiadomość bez Message-ID nigdy nie scala się z cudzą. */
    mailboxId: number;
    folder: string;
    uidValidity: string;
    uid: number;
};

/** Deterministyczny klucz dla maila bez Message-ID: ten sam mail daje ten sam klucz przy każdym przebiegu. */
export function syntheticMessageId(input: SyntheticIdInput): string {
    const date = input.date ? new Date(input.date).toISOString() : '';
    const seed = [date, input.from ?? '', input.subject ?? '', input.size ?? '', input.mailboxId, input.folder, input.uidValidity, input.uid].join('|');
    return `<${sha('sha1', seed)}@ps.no-message-id>`;
}

/** Klucz pochodny przy kolizji Message-ID z inną wiadomością (patrz MailSyncController). */
export function collisionMessageId(messageId: string, mailboxId: number, folder: string, uidValidity: string, uid: number): string {
    return `<${sha('sha1', `${messageId}|${mailboxId}|${folder}|${uidValidity}|${uid}`)}@ps.collision>`;
}

/**
 * Odcisk treści: odróżnia dwie różne wiadomości z tym samym Message-ID. Bez rozmiaru całej wiadomości
 * (kopia w Odebranych i w Wysłanych różni się dopisanymi nagłówkami `Received`), za to ze wszystkich części
 * tekstowych i listy załączników (nazwa i rozmiar). Dla każdej części liczą się typ, etykieta zestawu znaków
 * i bajty po dekodowaniu transferu. Dekoder znaków może zgubić bajty lub zastąpić je tym samym znakiem.
 */
export function contentHash(input: {
    messageId: string;
    from?: string;
    date: Date;
    subject?: string;
    parts: Array<{ type: string; charset?: string; bytes: Buffer }>;
    attachments: Array<{ filename: string; size: number }>;
}): string {
    const files = input.attachments.map((a) => `${a.filename}:${a.size}`).join('/');
    const parts = input.parts.map((p) => [p.type, (p.charset ?? '').trim().toLowerCase(), sha('sha256', p.bytes)]);
    return sha('sha256', JSON.stringify([input.messageId, input.from ?? '', input.date.toISOString(), input.subject ?? '', parts, files]));
}

/**
 * Klucz wątku: gdy odpowiedź wskazuje wiadomość już znaną, dziedziczy jej wątek (`parentThreadKey`);
 * inaczej pierwszy element References, potem In-Reply-To, na końcu sam Message-ID.
 */
export function computeThreadKey(input: {
    messageId: string;
    inReplyTo?: string | null;
    references: string[];
    parentThreadKey?: string | null;
}): string {
    return input.parentThreadKey ?? input.references[0] ?? input.inReplyTo ?? input.messageId;
}

export type AttachmentMeta = {
    part: string;
    filename: string;
    contentType: string;
    size: number;
    inline: boolean;
    cid?: string;
    encoding?: string;
};

/** Część tekstowa ze struktury: `size` i `encoding` dotyczą bajtów w kodowaniu transferu (przed dekodowaniem). */
export type TextPart = { part: string; type: 'text/plain' | 'text/html'; size: number; encoding?: string; charset?: string };

export type BodyStructureSummary = {
    attachments: AttachmentMeta[];
    textPart?: { part: string; charset?: string; size: number };
    htmlPart?: { part: string; charset?: string; size: number };
    /** Wszystkie części tekstowe treści w kolejności struktury (także druga i kolejna tego samego typu): odcisk treści. */
    textParts: TextPart[];
};

type Node = {
    part?: string;
    type?: string;
    parameters?: Record<string, string>;
    id?: string;
    size?: number;
    encoding?: string;
    disposition?: string;
    dispositionParameters?: Record<string, string>;
    childNodes?: Node[];
};

/** Załączniki (część z nazwą albo disposition attachment/inline z cid) oraz części tekstowe treści. */
export function attachmentsFromBodyStructure(root: Node | undefined): BodyStructureSummary {
    const summary: BodyStructureSummary = { attachments: [], textParts: [] };
    const walk = (node: Node) => {
        const type = (node.type ?? '').toLowerCase();
        // Załączony mail (.eml) to załącznik: jego treść nie może zostać treścią wiadomości nadrzędnej.
        if (node.childNodes?.length && type !== 'message/rfc822') {
            node.childNodes.forEach((child) => walk(child));
            return;
        }
        const part = node.part ?? '1';
        const disposition = (node.disposition ?? '').toLowerCase();
        const filename = node.dispositionParameters?.filename ?? node.dispositionParameters?.['filename*'] ?? node.parameters?.name ?? node.parameters?.['name*'] ?? '';
        const cid = node.id ? node.id.replace(/^<|>$/g, '') : undefined;
        const isTextBody = (type === 'text/plain' || type === 'text/html') && disposition !== 'attachment' && !filename;
        if (isTextBody) {
            const slot = type === 'text/plain' ? 'textPart' : 'htmlPart';
            summary.textParts.push({ part, type: type as TextPart['type'], size: node.size ?? 0, encoding: node.encoding?.toLowerCase(), charset: node.parameters?.charset?.toLowerCase() });
            if (!summary[slot]) summary[slot] = { part, charset: node.parameters?.charset?.toLowerCase(), size: node.size ?? 0 };
            return;
        }
        if (disposition === 'attachment' || filename || (disposition === 'inline' && cid) || type === 'message/rfc822' || cid) {
            summary.attachments.push({
                part,
                filename: filename || (type === 'message/rfc822' ? 'wiadomosc.eml' : `zalacznik-${part}`),
                contentType: type || 'application/octet-stream',
                size: node.size ?? 0,
                ...(node.encoding ? { encoding: node.encoding.toLowerCase() } : {}),
                inline: disposition === 'inline' || (!disposition && !!cid),
                ...(cid ? { cid } : {}),
            });
        }
    };
    if (root) walk(root);
    return summary;
}

// Załączniki binarne nie wymagają konwersji bajtów na tekst i z powrotem.
export function decodeTransfer(raw: Buffer, p: Pick<TextPart, 'part' | 'size' | 'encoding'>, maxBytes: number) {
    const truncated = p.size > maxBytes;
    const expected = Math.min(p.size, maxBytes);
    if (raw.length !== expected) throw new Error(`Niepełne pobranie części ${p.part}: ${raw.length} z ${expected} B.`);
    let bytes = raw;
    if (p.encoding === 'base64') {
        // Buffer.from pomija obce znaki i niepełną końcówkę. Pełny transfer musi dać się odtworzyć
        // z bajtów (z dopełnieniem lub bez). Limit pobrania może przeciąć dowolną czwórkę.
        const encoded = raw.toString('latin1').replace(/[ \t\r\n\f\v]/g, '');
        bytes = Buffer.from(encoded, 'base64');
        const canonical = bytes.toString('base64');
        const valid = truncated ? /^[A-Za-z0-9+/]*={0,2}$/.test(encoded) : encoded === canonical || encoded === canonical.replace(/=+$/, '');
        if (!valid) throw new Error(`Nieprawidłowy base64 części ${p.part}.`);
    } else if (p.encoding === 'quoted-printable')
        bytes = Buffer.from(raw.toString('latin1').replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return { bytes, truncated };
}

/**
 * Dekoduje część pobraną jako surowe bajty (transfer i zestaw znaków; `format=flowed` bez zmian, więc odcisk widzi
 * każdy znak). Pobranie jest pełne tylko, gdy liczba bajtów zgadza się z rozmiarem ze struktury (do limitu `maxBytes`):
 * inaczej błąd, a wiadomość zostaje samą kopertą (PARTIAL) bez odcisku.
 */
export function decodeTextPart(raw: Buffer, p: Pick<TextPart, 'part' | 'size' | 'encoding' | 'charset'>, maxBytes: number): { bytes: Buffer; text: string; truncated: boolean; cleanDecode: boolean } {
    const { bytes, truncated } = decodeTransfer(raw, p, maxBytes);
    // Przy nieznanej etykiecie latin1 odwzorowuje każdy bajt na jeden znak wyłącznie do wyświetlenia.
    const charset = p.charset?.trim() || 'utf-8';
    if (!iconv.encodingExists(charset)) return { bytes, text: bytes.toString('latin1'), truncated, cleanDecode: false };
    const text = iconv.decode(bytes, charset);
    return { bytes, text, truncated, cleanDecode: decodedCleanly(bytes, charset, text) };
}

function decodedCleanly(bytes: Buffer, charset: string, text: string): boolean {
    // UTF: dekoder usuwa BOM, a poprawnie zapisany U+FFFD nie jest błędem.
    const name = charset.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (name === 'utf8' || name === 'unicode11utf8') return isUtf8(bytes);
    if (/^(utf16(le|be)?|ucs2)$/.test(name)) return bytes.length % 2 === 0 && !/[\uD800-\uDFFF]/u.test(text);
    // Dla niektórych stron kodowych iconv potrafi zakodować znak zastępczy z powrotem na błędny bajt.
    return !text.includes('\uFFFD') && iconv.encode(text, charset).equals(bytes);
}

const MAX_ATTACHMENTS_JSON = 200_000;

/** JSON zalączników: nigdy ucięty w środku - zbyt długą listę skraca się o całe pozycje, z `truncated:true`. */
export function attachmentsJson(attachments: AttachmentMeta[]): string | null {
    if (!attachments.length) return null;
    const full = JSON.stringify(attachments);
    if (full.length <= MAX_ATTACHMENTS_JSON) return full;
    let kept = attachments.slice();
    while (kept.length > 1 && JSON.stringify([...kept, { truncated: true }]).length > MAX_ATTACHMENTS_JSON) kept = kept.slice(0, Math.floor(kept.length * 0.8));
    return JSON.stringify([...kept, { truncated: true }]);
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** shortcut: regex, nie parser HTML; do wyszukiwania wystarczy. Zamienić na parser, gdy tekst ma trafiać na ekran. */
export function htmlToSearchText(html: string): string {
    return html
        .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code: string) => {
            if (code[0] === '#') {
                const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
                return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
            }
            return ENTITIES[code.toLowerCase()] ?? match;
        })
        .replace(/[ \t\f\v ]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** `Imię <adres>, adres2` jako jeden tekst do kolumn From/To/Cc. */
export function formatAddresses(list?: Array<{ name?: string; address?: string }>): string {
    return (list ?? [])
        .map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address ?? a.name ?? ''))
        .filter(Boolean)
        .join(', ');
}

/** Same adresy e-mail z koperty IMAP (małe litery, bez nazw wyświetlanych) - do dopasowania pism. */
export function envelopeAddresses(...lists: Array<Array<{ address?: string }> | undefined>): string[] {
    const all = lists.flatMap((list) => list ?? []).map((a) => (a.address ?? '').trim().toLowerCase()).filter((a) => a.includes('@'));
    return [...new Set(all)];
}

/** Przycina do długości kolumny (pusty sql_mode ucina po cichu) - tu jawnie. */
export const clip = (value: string | null | undefined, max: number): string => (value ?? '').slice(0, max);

/** Wartość nagłówka z surowych nagłówków (rozwija zawinięte linie); pierwsze wystąpienie. */
export function extractHeader(headers: Buffer | string | undefined | null, name: string): string | null {
    if (!headers) return null;
    const text = headers.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
    const match = text.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'));
    return match ? match[1].trim() : null;
}
