import { ImapFlow } from 'imapflow';
import { connectClient, ImapMailboxGateway } from '../incomingMails/ImapMailboxGateway';
import { extractHeader } from '../incomingMails/mailHeaders';
import { SyncMailbox } from '../incomingMails/MailboxMessageRepository';
import { sha256 } from './dispatchComposer';

export class CopyMismatch extends Error { }

/** Jedyna brama zapisu IMAP. APPEND bez odpowiedzi rozstrzyga następna próba przez SEARCH. */
export default class ImapSentAppender {
    readonly reader: ImapMailboxGateway;
    constructor(private client: ImapFlow) { this.reader = new ImapMailboxGateway(client); }
    static async connect(box: SyncMailbox) { return new ImapSentAppender(await connectClient(box)); }

    private async findByMessageId(messageId: string, hash: string) {
        const hits = await this.client.search({ header: { 'Message-ID': messageId } }, { uid: true });
        if (hits === false) throw new Error('Brak wyniku SEARCH');
        if (hits.length > 1) throw new CopyMismatch();
        if (!hits.length) return null;
        const [uid] = hits;
        const found = await this.client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        if (!found || found.uid !== uid || !found.source) throw new Error('Brak wyniku FETCH');
        const end = found.source.indexOf('\r\n\r\n');
        if (end < 0 || extractHeader(found.source.subarray(0, end), 'Message-ID') !== messageId ||
            sha256(found.source) !== hash) throw new CopyMismatch();
        return uid;
    }
    async ensure(folder: string, messageId: string, hash: string, raw: Buffer, signal?: AbortSignal) {
        if (sha256(raw) !== hash) throw new CopyMismatch();
        const existing = await this.findByMessageId(messageId, hash);
        if (existing) return existing;
        signal?.throwIfAborted();
        await this.client.append(folder, raw, ['\\Seen']);
        const uid = await this.findByMessageId(messageId, hash);
        if (!uid) throw new Error('Kopia jeszcze niewidoczna');
        return uid;
    }
}
