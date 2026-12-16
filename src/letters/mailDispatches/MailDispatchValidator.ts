import { addresses, DispatchError, conflict } from './dispatchRules';
import { Dispatch } from './dispatchDraft';

const invalid = () => new DispatchError('Nieprawidłowe dane zlecenia.');
export default class MailDispatchValidator {
    static id(value: unknown) {
        if (!['string','number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalid();
        return Number(value);
    }
    static create(b: any) {
        if (b?.letterId && !b.sourceMailId) return { kind: 'LETTER' as const, letterId: this.id(b.letterId),
            mailboxId: b.mailboxId == null ? null : this.id(b.mailboxId), sourceMailId: null };
        if (!['REPLY','REPLY_ALL','FORWARD'].includes(b?.kind) || b.letterId != null) throw invalid();
        return { kind: b.kind as 'REPLY' | 'REPLY_ALL' | 'FORWARD', letterId: null, mailboxId: this.id(b.mailboxId), sourceMailId: this.id(b.sourceMailId) };
    }
    static version(d: Dispatch, version: unknown, draft = true) {
        if (this.id(version) !== d.version || (draft && d.state !== 'DRAFT')) throw conflict();
    }
    static edit(d: Dispatch, b: any) {
        this.version(d, b?.version);
        if (Object.keys(b).some(k => !['version','to','cc','subject','bodyText','selection','pdfOlderAck','letterId','repliesToLetterId'].includes(k))) throw invalid();
        const subject = b.subject === undefined ? d.subject : b.subject;
        const bodyText = b.bodyText === undefined ? d.bodyText : b.bodyText;
        if (typeof subject !== 'string' || subject.length > 500 || /[\r\n]/.test(subject) ||
            typeof bodyText !== 'string' || Buffer.byteLength(bodyText) > 16777215) throw invalid();
        const to = addresses(b.to === undefined ? d.to : b.to);
        const cc = addresses(b.cc === undefined ? d.cc : b.cc, to);
        if (to.length + cc.length > 150) throw invalid();
        if (b.selection !== undefined && (!Array.isArray(b.selection) || b.selection.some((i: any) =>
            typeof i?.key !== 'string' || (i.refresh !== undefined && typeof i.refresh !== 'boolean')) ||
            new Set(b.selection.map((i: any) => i.key)).size !== b.selection.length)) throw invalid();
        const letterId = b.letterId === undefined ? d.letterId : b.letterId === null ? null : this.id(b.letterId);
        if (letterId !== d.letterId && (d.kind === 'LETTER' || d.attempt > 0)) throw invalid();
        const repliesToLetterId = b.repliesToLetterId === undefined ? d.repliesToLetterId :
            b.repliesToLetterId === null ? null : this.id(b.repliesToLetterId);
        if (repliesToLetterId && !letterId) throw invalid();
        return { subject, bodyText, to, cc, letterId, repliesToLetterId };
    }
    static index(value: string) {
        if (!/^\d+$/.test(value)) throw invalid();
        return Number(value);
    }
}
