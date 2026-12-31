import { connectMailbox, MailGateway } from '../incomingMails/ImapMailboxGateway';
import { attachmentsFromBodyStructure, decodeTextPart, decodeTransfer, envelopeAddresses, formatAddresses, htmlToSearchText, normalizeMessageId } from '../incomingMails/mailHeaders';
import { Box, Draft, EMPTY_REPLY_TO, Location, MailPin, suggestCc } from './dispatchDraft';
import { addresses, DispatchError, quote, references } from './dispatchRules';

const incomplete = () => new DispatchError('Nie można pobrać kompletnej wiadomości źródłowej. Odśwież korespondencję.', 409);

function sourceError(box: Box, loc: Location, connection: boolean) {
    console.error('[MailDispatch.source]', box.code, loc.folder, loc.uid, connection ? 'IMAP_CONNECTION' : 'INCOMPLETE');
    return connection ? new DispatchError(`Nie udało się połączyć ze skrzynką ${box.address}. Spróbuj za chwilę.`, 503) : incomplete();
}

async function readSource<T>(box: Box, loc: Location, read: (gateway: MailGateway) => Promise<T>) {
    let gateway: MailGateway | undefined;
    try {
        gateway = await connectMailbox(box);
        if ((await gateway.openReadOnly(loc.folder)).uidValidity !== loc.uidValidity) throw incomplete();
        return await read(gateway);
    } catch (error) {
        const imap = error as { code?: string; authenticationFailed?: boolean } | null;
        const disconnected = ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'NoConnection', 'EConnectionClosed', 'AUTHENTICATIONFAILED'];
        throw sourceError(box, loc, !gateway || !!imap?.authenticationFailed || disconnected.includes(imap?.code ?? ''));
    } finally { await gateway?.logout(); }
}

async function source(box: Box, loc: Location, body: boolean) {
    return readSource(box, loc, async gateway => {
        const [meta] = await gateway.fetchMeta([loc.uid]);
        if (meta?.uid !== loc.uid || !meta.envelope || !meta.bodyStructure) throw incomplete();
        const summary = attachmentsFromBodyStructure(meta.bodyStructure);
        const pins: MailPin[] = summary.attachments.map(a => ({ ...a, ...loc, kind: 'MAIL' }));
        let text = '';
        if (body) {
            for (const p of summary.textParts) {
                const part = decodeTextPart(await gateway.downloadRaw(loc.uid, p.part, p.size || 1), p, p.size);
                if (!part.cleanDecode || part.truncated) throw incomplete();
                text += (text ? '\n' : '') + (p.type === 'text/plain' ? part.text : summary.textPart ? '' : htmlToSearchText(part.text));
            }
        }
        return { pins, text, envelope: meta.envelope, header: meta.referencesHeader };
    });
}

export const sourcePins = async (box: Box, loc: Location) => (await source(box, loc, false)).pins;
export function replyRecipients(address: string, env: Pick<import('imapflow').MessageEnvelopeObject, 'from' | 'to' | 'cc' | 'replyTo'>,
    kind: Draft['kind'], warnings: string[], ownAddresses: string[]) {
    const forward = kind === 'FORWARD';
    const normalize = (address: string) => address.trim().toLowerCase();
    // W7: kontynuacja własnej wysyłki tylko ze skrzynki nadawcy; z każdej innej skrzynki odpowiadamy nadawcy (jak klient poczty).
    const outgoing = normalize(env.from?.[0]?.address ?? '') === normalize(address);
    const own = new Set([address, ...(outgoing ? ownAddresses : [])].map(normalize));
    const targets = outgoing ? env.to : env.replyTo?.length ? env.replyTo : env.from;
    const to = forward ? [] : addresses((targets ?? [])
        .filter(a => !outgoing || !own.has(a.address?.trim().toLowerCase() ?? ''))
        .map(a => ({ name: a.name ?? '', address: a.address ?? '' })));
    const copied = envelopeAddresses(outgoing ? [] : env.to, env.cc).filter(a => !own.has(a.toLowerCase()));
    const cc = kind === 'REPLY_ALL' ? suggestCc(copied.map(address => ({ name: '', address })), to, warnings) : [];
    return { to, cc, outgoing };
}

const warsawDate = new Intl.DateTimeFormat('pl-PL', { dateStyle: 'long', timeZone: 'Europe/Warsaw' });
const warsawTime = new Intl.DateTimeFormat('pl-PL', { timeStyle: 'short', timeZone: 'Europe/Warsaw', hourCycle: 'h23' });

export async function fromSource(box: Box, loc: Location, kind: Draft['kind'], warnings: string[], ownAddresses: string[] = []) {
    const { pins, text, envelope: env, header } = await source(box, loc, true);
    const forward = kind === 'FORWARD';
    const id = normalizeMessageId(env.messageId);
    if (!forward && (!id || !/^<[^<>\s]+>$/.test(id))) throw sourceError(box, loc, false);
    const { to, cc, outgoing } = replyRecipients(box.address, env, kind, warnings, ownAddresses);
    if (!forward && !to.length) {
        if (!outgoing) throw sourceError(box, loc, false);
        warnings.push(EMPTY_REPLY_TO);
    }
    const original = (env.subject ?? '').replace(/[\r\n]/g, ' ').trimStart();
    const prefixed = forward ? /^(?:fwd|pd):/i : /^(?:re|odp):/i;
    const subject = (prefixed.test(original) ? original : (forward ? 'Fwd: ' : 'Re: ') + original).slice(0, 500);
    const date = env.date ? warsawDate.format(env.date) + ', ' + warsawTime.format(env.date) : '';
    const block = ['----- Przekazana wiadomość -----', 'Od: ' + formatAddresses(env.from), 'Data: ' + date,
        'Temat: ' + (env.subject ?? ''), 'Do: ' + formatAddresses(env.to), 'DW: ' + formatAddresses(env.cc)].join('\n');
    return {
        to, cc, subject, bodyText: '\n\n' + (forward ? block + '\n\n' + text : quote(text)),
        inReplyTo: forward ? null : id, referencesHeader: forward ? null : references(header, id!), attachments: forward ? pins : []
    };
}

export async function mailBytes(box: Box, pin: MailPin) {
    return readSource(box, pin, async gateway => {
        const [meta] = await gateway.fetchMeta([pin.uid]);
        if (meta?.uid !== pin.uid || !meta.bodyStructure) throw incomplete();
        const part = attachmentsFromBodyStructure(meta.bodyStructure).attachments.find(p => p.part === pin.part);
        if (!part || part.size !== pin.size || part.filename !== pin.filename || part.encoding !== pin.encoding || part.contentType !== pin.contentType) throw incomplete();
        const raw = await gateway.downloadRaw(pin.uid, pin.part, pin.size || 1);
        return decodeTransfer(raw, part, pin.size).bytes;
    });
}
