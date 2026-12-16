import MailComposer from 'nodemailer/lib/mail-composer';
import { createHash } from 'crypto';
import { Address, checkSize } from './dispatchRules';

const PROJECT_FOOTER = `{person}
ENVI Konsulting - {project}
Prosimy o kierowanie korespondencji na adres {address}.
ul. Brzechwy 3, 49-305 Brzeg | NIP 747-191-75-75 | REGON 386527768 | envi.com.pl
Wiadomość jest poufna i przeznaczona wyłącznie dla jej adresatów.`;

export const makeProjectFooter = (person: string, project: string, address: string) =>
    PROJECT_FOOTER.replace(/\{(person|project|address)\}/g, (_, key: 'person' | 'project' | 'address') => ({ person, project, address })[key]);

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
