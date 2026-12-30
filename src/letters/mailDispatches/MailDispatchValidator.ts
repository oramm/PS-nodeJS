import { addresses, DispatchError, conflict } from './dispatchRules';
import { Dispatch, Draft } from './dispatchDraft';

const invalid = () => new DispatchError('Nieprawidłowe dane zlecenia.');
export default class MailDispatchValidator {
    static id(value: unknown) {
        if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalid();
        return Number(value);
    }
    static links(b: any, current?: Draft) {
        const value = (key: 'caseId' | 'contractId' | 'regardingLetterId') =>
            b[key] === undefined ? current?.[key] ?? null : b[key] === null ? null : this.id(b[key]);
        return { caseId: value('caseId'), contractId: value('contractId'), regardingLetterId: value('regardingLetterId') };
    }
    static create(b: any) {
        if (b?.letterId != null && (b.regardingLetterId != null || b.kind === 'NEW')) throw invalid();
        if (b?.kind === 'NEW' && b.sourceMailId == null) return {
            kind: 'NEW' as const, letterId: null, sourceMailId: null, mailboxId: this.id(b.mailboxId)
        };
        if (b?.letterId && !b.sourceMailId) return {
            kind: 'LETTER' as const, letterId: this.id(b.letterId),
            mailboxId: b.mailboxId == null ? null : this.id(b.mailboxId), sourceMailId: null
        };
        if (!['REPLY', 'REPLY_ALL', 'FORWARD'].includes(b?.kind) || b.letterId != null) throw invalid();
        return { kind: b.kind as 'REPLY' | 'REPLY_ALL' | 'FORWARD', letterId: null, mailboxId: this.id(b.mailboxId), sourceMailId: this.id(b.sourceMailId) };
    }
    static storage(d: Draft) {
        if (Buffer.byteLength(d.bodyText) > 16_777_215 || Buffer.byteLength(JSON.stringify(d.attachments)) > 16_777_215 ||
            d.subject.length > 500 || d.to.length + d.cc.length > 150) throw invalid();
    }
    static active(d: Dispatch) {
        if (d.deletedAt) throw new DispatchError('Szkic przeniesiono do kosza', 409);
    }
    static version(d: Dispatch, version: unknown, draft = true) {
        this.active(d);
        if (draft && d.state !== 'DRAFT') throw new DispatchError('Edycja jest dostępna tylko dla szkicu. Odśwież widok.', 409);
        if (this.id(version) !== d.version) throw conflict();
    }
    static edit(d: Dispatch, b: any) {
        this.version(d, b?.version);
        return this.fields(d, b);
    }
    static confidentiality(b: unknown) {
        const value = (b as { confidential?: unknown })?.confidential;
        if (value !== undefined && typeof value !== 'boolean') throw invalid();
        return value;
    }
    static fields(d: Draft & { attempt?: number }, b: any) {
        if (Object.keys(b).some(k => !['confidential', 'version', 'to', 'cc', 'subject', 'bodyText', 'selection', 'pdfOlderAck', 'caseId', 'contractId', 'regardingLetterId', 'letterId', 'repliesToLetterId'].includes(k))) throw invalid();
        const subject = b.subject === undefined ? d.subject : b.subject;
        const bodyText = b.bodyText === undefined ? d.bodyText : b.bodyText;
        if (typeof subject !== 'string' || /[\r\n]/.test(subject) || typeof bodyText !== 'string') throw invalid();
        const to = addresses(b.to === undefined ? d.to : b.to);
        const cc = addresses(b.cc === undefined ? d.cc : b.cc, to);
        if (b.selection !== undefined && (!Array.isArray(b.selection) || b.selection.some((i: any) =>
            typeof i?.key !== 'string' || (i.refresh !== undefined && typeof i.refresh !== 'boolean')) ||
            new Set(b.selection.map((i: any) => i.key)).size !== b.selection.length)) throw invalid();
        const letterId = b.letterId === undefined ? d.letterId : b.letterId === null ? null : this.id(b.letterId);
        if (letterId !== d.letterId && (d.kind === 'LETTER' || (d.attempt ?? 0) > 0)) throw invalid();
        const repliesToLetterId = b.repliesToLetterId === undefined ? (letterId === d.letterId ? d.repliesToLetterId : null) :
            b.repliesToLetterId === null ? null : this.id(b.repliesToLetterId);
        if (repliesToLetterId && !letterId) throw invalid();
        const links = this.links(b, d);
        if (letterId && links.regardingLetterId) throw invalid();
        return { subject, bodyText, to, cc, letterId, repliesToLetterId, ...links };
    }
    static index(value: string) {
        if (!/^\d+$/.test(value)) throw invalid();
        return Number(value);
    }
    static resolve(b: any) {
        const version = this.id(b?.version);
        if (b.action === 'BACK_TO_DRAFT' || b.action === 'RESEND')
            return { version, event: b.action as 'BACK_TO_DRAFT' | 'RESEND', note: null, sentAt: null,
                confirmed: b.confirmPossibleDuplicate === true || (b.action === 'RESEND' && b.acceptDuplicateRisk === true) };
        if (b.action === 'CONFIRM_SENT' && typeof b.basis === 'string' && b.basis.trim() && b.basis.length <= 2000 &&
            typeof b.sentAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(b.sentAt)) {
            const sentAt = new Date(b.sentAt);
            if (sentAt.getTime() <= Date.now() && sentAt.toISOString().slice(0, 19) === b.sentAt.slice(0, 19))
                return { version, event: 'CONFIRM_SENT' as const, note: b.basis.trim(), sentAt };
        }
        throw new DispatchError('Wymagana podstawa i data wysyłki lub jawna zgoda na ryzyko duplikatu.');
    }

}
