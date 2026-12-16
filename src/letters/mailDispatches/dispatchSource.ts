import { connectMailbox } from '../incomingMails/ImapMailboxGateway';
import { attachmentsFromBodyStructure, decodeTextPart, decodeTransfer, envelopeAddresses, formatAddresses, htmlToSearchText, normalizeMessageId } from '../incomingMails/mailHeaders';
import { Box, Draft, Location, MailPin, suggestCc } from './dispatchDraft';
import { addresses, DispatchError, quote, references } from './dispatchRules';

const incomplete = () => new DispatchError('Nie można pobrać kompletnej wiadomości źródłowej. Odśwież korespondencję.', 409);

async function source(box: Box, loc: Location, body: boolean) {
    const gateway = await connectMailbox(box).catch(() => { throw incomplete(); });
    try {
        if ((await gateway.openReadOnly(loc.folder)).uidValidity !== loc.uidValidity) throw incomplete();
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
    } catch { throw incomplete(); }
    finally { await gateway.logout(); }
}

export const sourcePins = async (box: Box, loc: Location) => (await source(box, loc, false)).pins;
export async function fromSource(box: Box, loc: Location, kind: Draft['kind'], warnings: string[]) {
    const { pins, text, envelope: env, header } = await source(box, loc, true);
    const forward = kind === 'FORWARD';
    const id = normalizeMessageId(env.messageId);
    if (!forward && (!id || !/^<[^<>\s]+>$/.test(id))) throw incomplete();
    const to = forward ? [] : addresses((env.replyTo?.length ? env.replyTo : env.from ?? [])
        .map(a => ({ name: a.name ?? '', address: a.address ?? '' })));
    if (!forward && !to.length) throw incomplete();
    const copied = envelopeAddresses(env.to, env.cc).filter(a => a !== box.address.toLowerCase());
    const cc = kind === 'REPLY_ALL' ? suggestCc(copied.map(address => ({ name: '', address })), to, warnings) : [];
    const subject = ((forward ? 'Fwd: ' : 'Re: ') + (env.subject ?? '')).replace(/[\r\n]/g, ' ').slice(0, 500);
    const block = ['----- Przekazana wiadomość -----', 'Od: ' + formatAddresses(env.from), 'Data: ' + (env.date?.toISOString() ?? ''),
        'Temat: ' + (env.subject ?? ''), 'Do: ' + formatAddresses(env.to), 'DW: ' + formatAddresses(env.cc)].join('\n');
    return {
        to, cc, subject, bodyText: '\n\n' + (forward ? block + '\n\n' + text : quote(text)),
        inReplyTo: forward ? null : id, referencesHeader: forward ? null : references(header, id!), attachments: forward ? pins : []
    };
}

export async function mailBytes(box: Box, pin: MailPin) {
    const gateway = await connectMailbox(box).catch(() => { throw incomplete(); });
    try {
        if ((await gateway.openReadOnly(pin.folder)).uidValidity !== pin.uidValidity) throw incomplete();
        const [meta] = await gateway.fetchMeta([pin.uid]);
        if (meta?.uid !== pin.uid || !meta.bodyStructure) throw incomplete();
        const part = attachmentsFromBodyStructure(meta.bodyStructure).attachments.find(p => p.part === pin.part);
        if (!part || part.size !== pin.size || part.filename !== pin.filename || part.encoding !== pin.encoding || part.contentType !== pin.contentType) throw incomplete();
        const raw = await gateway.downloadRaw(pin.uid, pin.part, pin.size || 1);
        return decodeTransfer(raw, part, pin.size).bytes;
    } catch { throw incomplete(); }
    finally { await gateway.logout(); }
}
