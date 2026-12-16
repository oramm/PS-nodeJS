import { ImapFlow } from 'imapflow';
import { connectClient, ImapMailboxGateway } from '../../letters/incomingMails/ImapMailboxGateway';
import MailSyncController from '../../letters/incomingMails/MailSyncController';
import { extractHeader, parseReferences } from '../../letters/incomingMails/mailHeaders';
import { sha256 } from '../../letters/mailDispatches/dispatchComposer';
import { Dispatch } from '../../letters/mailDispatches/dispatchDraft';
import { boxId, check, mib, Result } from '../mail-dispatch-integration';
import { Context, rows } from './fixtures';

export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function memory<T>(row: Result, work: () => Promise<T>) {
    const rss = () => Math.ceil(process.memoryUsage.rss() / mib);
    let peak = rss();
    row.startMiB = peak;
    const timer = setInterval(() => { peak = Math.max(peak, rss()); }, 20);
    try { return await work(); }
    finally {
        clearInterval(timer);
        row.rssMiB = Math.max(peak, rss());
        row.processHighWaterMiB = Math.ceil(process.resourceUsage().maxRSS / 1024);
    }
}

export async function sync(ctx: Context, both = false, busy = false) {
    const mailboxIds = both ? [boxId, ctx.recipient.id] : [boxId];
    const report = await MailSyncController.run({ mailboxIds, budgetMs: 120000 });
    check(report.mailboxes.length === mailboxIds.length && report.mailboxes.every(m => m.busy === busy && !m.error) &&
        (busy || !report.remaining), 'Błąd lub niepełna synchronizacja');
}

export async function syncProof(ctx: Context, d: Dispatch, parent?: Dispatch) {
    await sync(ctx, true);
    const messages = await rows('SELECT Id,SyncStatus,ThreadKey FROM IncomingMails WHERE Subject=? OR MessageId=?', [d.subject, d.messageId]);
    check(messages.length === 1 && messages[0].Id === d.incomingMailId && messages[0].SyncStatus === 'COMPLETE' &&
        messages[0].ThreadKey === (parent ?? d).messageId, 'Tożsamość, stan COMPLETE lub ThreadKey');
    const locations = await rows(
        'SELECT m.Id, m.MailboxId,m.Direction,m.Uid,m.UidValidity,d.SentUid,d.SentUidValidity,d.SentFolder=m.Folder sameFolder ' +
        'FROM MailboxMessages m JOIN MailDispatches d ON d.IncomingMailId=m.IncomingMailId WHERE d.Id=? AND m.DeletedAt IS NULL ORDER BY m.Id', [d.id]);
    const sent = locations.find(r => r.MailboxId === boxId && r.Direction === 'OUT');
    const inbox = locations.find(r => r.MailboxId === ctx.recipient.id && r.Direction === 'IN');
    check(locations.length === 2 && inbox && sent && sent.sameFolder && sent.Uid === sent.SentUid &&
        sent.UidValidity === sent.SentUidValidity, 'Brak zgodnych położeń OUT i IN');
    return { rows: messages.length, complete: true, mail: messages[0].Id, out: sent.Id, in: inbox.Id,
        outUid: sent.Uid, outValidity: sent.UidValidity, inUid: inbox.Uid, inValidity: inbox.UidValidity };
}

async function opened<T>(box: Context['recipient'], sent: boolean, read: (client: ImapFlow, validity: string) => Promise<T>) {
    const client = await connectClient(box);
    const reader = new ImapMailboxGateway(client);
    try {
        const { uidValidity } = await reader.openReadOnly(sent ? await reader.sentFolderPath() : 'INBOX');
        return await read(client, uidValidity);
    } finally { await reader.logout(); }
}

export async function seen(ctx: Context) {
    return opened(ctx.box, false, async (client, validity) => {
        const all = await client.search({ all: true }, { uid: true });
        const read = await client.search({ seen: true }, { uid: true });
        check(all && read && all.length, 'INBOX nadawcy musi mieć wiadomość do sprawdzenia flag');
        return { validity, all, read };
    });
}

async function inspect(box: Context['recipient'], sent: boolean, d: Dispatch, expected: number, parent?: Dispatch) {
    return opened(box, sent, async (client, validity) => {
        const until = Date.now() + (expected ? 60000 : 2500);
        let hits: number[];
        do {
            // Także gdy I5 nie dostał Message-ID. Tematy są unikatowe w ramach przebiegu.
            const found = await client.search(d.messageId ? { or: [
                { header: { 'Message-ID': d.messageId } }, { header: { Subject: d.subject } },
            ] } : { header: { Subject: d.subject } }, { uid: true });
            check(found !== false, 'Brak odpowiedzi IMAP SEARCH');
            hits = found;
            if (hits.length || Date.now() >= until) break;
            await delay(1000);
        } while (true);
        if (hits.length !== 1) return { count: hits.length, validity };
        const uid = hits[0];
        const message = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        check(message && message.uid === uid && message.source, 'Brak pełnego FETCH');
        const end = message.source.indexOf('\r\n\r\n');
        const headers = message.source.subarray(0, end);
        check(end > 0 && extractHeader(headers, 'Message-ID') === d.messageId, 'Niezgodny Message-ID');
        if (parent) check(extractHeader(headers, 'In-Reply-To') === parent.messageId &&
            parseReferences(extractHeader(headers, 'References')).join(' ') === parent.messageId, 'Nagłówki odpowiedzi');
        return { count: hits.length, validity, uid, hash: sha256(message.source) };
    });
}

export async function measure(row: Result, ctx: Context, d: Dispatch, expected: number, parent?: Dispatch) {
    const inbox = await inspect(ctx.recipient, false, d, expected, parent);
    const sent = await inspect(ctx.box, true, d, expected, parent);
    Object.assign(row, { inbox: inbox.count, sent: sent.count, inboxUid: inbox.uid, inboxValidity: inbox.validity,
        sentUid: sent.uid, sentValidity: sent.validity, inboxSha256: inbox.hash, sentSha256: sent.hash,
        sha256: d.rawSha256, rawSize: d.rawSize, state: d.state, copy: d.copyState });
    check(inbox.count === expected && sent.count === expected, 'Niezgodna liczba wiadomości');
    if (!expected) return;
    check(d.state === 'SENT' && d.copyState === 'OK' && sent.hash && sent.hash === d.rawSha256, 'Stan lub SHA-256 kopii');
    const [db] = await rows('SELECT SentUid,SentUidValidity,(SELECT COUNT(*) FROM MailDispatchRaw WHERE MessageId=d.MessageId) chunks FROM MailDispatches d WHERE Id=?', [d.id]);
    check(db.SentUid === sent.uid && String(db.SentUidValidity) === sent.validity && !Number(db.chunks), 'UID, UIDVALIDITY lub nieusunięte raw');
}
