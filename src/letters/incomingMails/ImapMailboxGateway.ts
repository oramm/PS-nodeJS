import { ImapFlow, FetchMessageObject, MessageEnvelopeObject, MessageStructureObject } from 'imapflow';
import { Readable } from 'stream';
import { mailboxPassword } from '../../mailboxes/MailboxPasswordService';
import { extractHeader } from './mailHeaders';
import { SyncMailbox } from './MailboxMessageRepository';

/**
 * Cienka obudowa imapflow tylko do ODCZYTU poczty projektów. Celowo nie ma tu żadnej metody zapisu
 * (append, flagi, move, delete): folder otwiera się wyłącznie przez EXAMINE (`readOnly: true`),
 * a każdy fetch, search i download adresuje wiadomości po UID (`uid: true`).
 */
export type RawMeta = {
    uid: number;
    size: number | null;
    internalDate: Date | null;
    envelope?: MessageEnvelopeObject;
    bodyStructure?: MessageStructureObject;
    referencesHeader: string | null;
};

export type OpenedFolder = { uidValidity: string; uidNext: number };

export type DownloadedPart = { content: Readable; contentType: string; expectedSize: number };

export interface MailGateway {
    sentFolderPath(): Promise<string>;
    openReadOnly(path: string): Promise<OpenedFolder>;
    /** UID-y >= `from` w otwartym folderze, rosnąco. */
    searchUidsFrom(from: number): Promise<number[]>;
    searchAllUids(): Promise<number[]>;
    /** Które z podanych UID-ów nadal są w otwartym folderze (UID SEARCH UID ...). */
    searchExisting(uids: number[]): Promise<number[]>;
    fetchMeta(uids: number[]): Promise<RawMeta[]>;
    /** Część tekstowa już w UTF-8; `truncated` = treść dłuższa niż `maxBytes`. */
    downloadText(uid: number, part: string, maxBytes: number): Promise<{ text: string; truncated: boolean }>;
    downloadStream(uid: number, part: string): Promise<DownloadedPart>;
    logout(): Promise<void>;
}

export type MailGatewayFactory = (mailbox: SyncMailbox) => Promise<MailGateway>;

/** shortcut: env MAILBOX_IMAP_* z awaryjnym powrotem do BIURO_IMAP_*; rozdzielić, gdy serwery się rozejdą. */
function imapOptions(mailbox: SyncMailbox) {
    const port = Number(process.env.MAILBOX_IMAP_PORT || process.env.BIURO_IMAP_PORT) || 993;
    const secureEnv = process.env.MAILBOX_IMAP_SECURE ?? process.env.BIURO_IMAP_SECURE;
    return {
        host: process.env.MAILBOX_IMAP_HOST?.trim() || process.env.BIURO_IMAP_HOST?.trim() || 'mail.envi.com.pl',
        port,
        secure: secureEnv === undefined ? port === 993 : secureEnv !== 'false',
        auth: { user: mailbox.address, pass: mailboxPassword(mailbox.code, mailbox.passwordVersion) },
        logger: false as const,
    };
}

const UID = { uid: true } as const;

function decode(buffer: Buffer, charset?: string): string {
    try {
        return new TextDecoder(charset || 'utf-8').decode(buffer);
    } catch {
        return new TextDecoder('utf-8').decode(buffer);
    }
}

export class ImapMailboxGateway implements MailGateway {
    constructor(private readonly client: ImapFlow) {}

    async sentFolderPath(): Promise<string> {
        const folders = await this.client.list();
        return folders.find((f) => f.specialUse === '\\Sent')?.path ?? 'Sent';
    }

    async openReadOnly(path: string): Promise<OpenedFolder> {
        const box = await this.client.mailboxOpen(path, { readOnly: true });
        return { uidValidity: String(box.uidValidity), uidNext: box.uidNext };
    }

    async searchUidsFrom(from: number): Promise<number[]> {
        const found = await this.client.search({ uid: `${from}:*` }, UID);
        // `n:*` zwraca ostatnią wiadomość także wtedy, gdy n jest większe od najwyższego UID.
        return this.uids(found).filter((uid) => uid >= from);
    }

    async searchAllUids(): Promise<number[]> {
        return this.uids(await this.client.search({ all: true }, UID));
    }

    async searchExisting(uids: number[]): Promise<number[]> {
        if (!uids.length) return [];
        return this.uids(await this.client.search({ uid: uids.join(',') }, UID));
    }

    /** `false` z imapflow to błąd wyszukiwania, nie pusty folder: pusty wynik wolno uznać tylko za pustą tablicę. */
    private uids(found: number[] | false): number[] {
        if (found === false) throw new Error('Serwer poczty nie zwrócił wyniku wyszukiwania.');
        return [...found].sort((a, b) => a - b);
    }

    async fetchMeta(uids: number[]): Promise<RawMeta[]> {
        if (!uids.length) return [];
        const messages: FetchMessageObject[] = await this.client.fetchAll(
            uids.join(','),
            { uid: true, envelope: true, bodyStructure: true, size: true, internalDate: true, headers: ['references'] },
            UID,
        );
        return messages
            .map((m) => ({
                uid: m.uid,
                size: m.size ?? null,
                internalDate: m.internalDate ? new Date(m.internalDate) : null,
                envelope: m.envelope,
                bodyStructure: m.bodyStructure,
                referencesHeader: extractHeader(m.headers, 'references'),
            }))
            .sort((a, b) => a.uid - b.uid);
    }

    /**
     * imapflow sam przekodowuje części tekstowe do UTF-8 i wtedy ustawia `meta.charset = 'utf-8'`, więc kodowanie
     * z BODYSTRUCTURE nie może być użyte drugi raz. `meta.expectedSize` to rozmiar całej wiadomości, nie części:
     * o ucięciu decyduje liczba bajtów (pobieramy o jeden bajt więcej niż limit).
     */
    async downloadText(uid: number, part: string, maxBytes: number) {
        const { content, meta } = await this.client.download(String(uid), part, { uid: true, maxBytes: maxBytes + 1 });
        const chunks: Buffer[] = [];
        for await (const chunk of content) chunks.push(chunk as Buffer);
        const buffer = Buffer.concat(chunks);
        const truncated = buffer.length > maxBytes;
        return { text: decode(truncated ? buffer.subarray(0, maxBytes) : buffer, meta.charset), truncated };
    }

    async downloadStream(uid: number, part: string): Promise<DownloadedPart> {
        const { content, meta } = await this.client.download(String(uid), part, { uid: true });
        return { content, contentType: meta.contentType, expectedSize: meta.expectedSize };
    }

    async logout(): Promise<void> {
        await this.client.logout().catch(() => undefined);
    }
}

export const connectMailbox: MailGatewayFactory = async (mailbox) => {
    const client = new ImapFlow(imapOptions(mailbox));
    // Błąd gniazda po zamknięciu połączenia nie może zabić procesu.
    client.on('error', () => undefined);
    await client.connect();
    return new ImapMailboxGateway(client);
};
