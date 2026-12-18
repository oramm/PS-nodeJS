import MailComposer from 'nodemailer/lib/mail-composer';
import { createHash } from 'crypto';
import { Address, checkSize } from './dispatchRules';

export type Sender = { name: string; phone: string | null };
const phone = (raw: string | null) => {
    const digits = (raw ?? '').replace(/\D/g, '');
    return digits.length === 9 ? digits.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3') : (raw ?? '').trim();
};
export const fromName = (sender: Sender) => sender.name + ' | ENVI Konsulting';
/** Jak podpis zespołu w Outlooku; e-mail to skrzynka projektu, żeby odpowiedzi trafiały do niej. */
export const makeProjectFooter = (sender: Sender, address: string) => [
    sender.name,
    phone(sender.phone) && 'kom.      ' + phone(sender.phone),
    'e-mail    ' + address,
    'www       www.envi.com.pl   www.FIDman.eu   www.e-Aquamatic.pl',
    'ENVI KONSULTING Marek Gazda, Lucyna Stecuła s.c., ul. Jana Brzechwy 3, 49-305 Brzeg',
].filter(Boolean).join('\n');

export const sha256 = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
export type Message = {
    fromName: string; fromAddress: string; to: Address[]; cc: Address[]; subject: string; bodyText: string;
    footer: string; inReplyTo: string | null; referencesHeader: string | null;
};
export type FileContent = { filename: string; contentType: string; content: Buffer };

export async function compose(d: Message, messageId: string, date: Date, files: FileContent[]) {
    const text = (d.bodyText + '\r\n\r\n' + d.footer).replace(/\r\n?|\n/g, '\r\n');
    const html = '<div>' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n/g, '<br>') + '</div>';
    const mime = new MailComposer({
        from: { name: d.fromName, address: d.fromAddress }, replyTo: d.fromAddress, to: d.to, cc: d.cc,
        messageId, date, subject: d.subject, text, html, attachments: files,
        inReplyTo: d.inReplyTo ?? undefined, references: d.referencesHeader ?? undefined,
        disableFileAccess: true, disableUrlAccess: true,
    }).compile();
    mime.newline = 'windows';
    const raw = await mime.build();
    checkSize(raw.length);
    return raw;
}
