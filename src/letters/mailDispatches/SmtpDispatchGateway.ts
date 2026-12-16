import nodemailer from 'nodemailer';
import { mailboxPassword } from '../../mailboxes/MailboxPasswordService';
import { SyncMailbox } from '../incomingMails/MailboxMessageRepository';
import { Message } from './dispatchComposer';
import { envelope } from './dispatchRules';
import { classifySmtpOutcome, Outcome } from './smtpOutcome';

export const finalEnvelope = (d: Message) => envelope(d.fromAddress, d.to, d.cc, process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST);
export default class SmtpDispatchGateway {
    static async send(box: SyncMailbox, d: Message, raw: Buffer): Promise<Outcome> {
        const target = finalEnvelope(d);
        const transport = nodemailer.createTransport({
            host: process.env.MAILBOX_SMTP_HOST || 'mail.envi.com.pl', port: 587, secure: false, requireTLS: true,
            connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 120000,
            auth: { user: box.address, pass: mailboxPassword(box.code, box.passwordVersion) },
            logger: false, debug: false,
        });
        const required = d.to.map(a => a.address);
        try {
            const info = await transport.sendMail({ envelope: target, raw });
            return classifySmtpOutcome({ response: info.response, accepted: info.accepted.map(String), rejected: info.rejected.map(String) }, required, target.to);
        } catch (e: any) {
            return classifySmtpOutcome(e ?? {}, required, target.to);
        } finally { transport.close(); }
    }
}
