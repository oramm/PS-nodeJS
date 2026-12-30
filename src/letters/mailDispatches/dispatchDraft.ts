import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'util';
import type { drive_v3 } from 'googleapis';
import type { SyncMailbox } from '../incomingMails/MailboxMessageRepository';
import { AttachmentMeta } from '../incomingMails/mailHeaders';
import { Message, sha256 } from './dispatchComposer';
import { Address, addresses, CHOOSE_REPLY, DispatchError, internal, isLetterFile, replyPrompt, Snapshot } from './dispatchRules';

export type Box = SyncMailbox & { project: string; projectId: number; contractId: number | null };
export type Letter = {
    id: number; number: string; isOur: number; description: string; folder: string | null;
    document: string | null; signed: string | null; related: string | null; status: string;
    lastUpdated: Date; incomingMailId: number | null; responseNumber: string | null;
    responseDueDate: Date | null; creationDate: Date | null; registrationDate: Date | null;
};

// LastUpdated ma dokładność do sekundy. Porównujemy też pola pisma odczytane przy przejęciu.
export function sameReplySource(before: Letter | undefined, now: Letter | undefined, claimedAt: Date | null) {
    return !!before && !!now && !now.isOur && isDeepStrictEqual(before, now)
        && !(claimedAt && now.lastUpdated > claimedAt);
}
export type Location = { confidential?: number; direction?: 'IN' | 'OUT'; sourceMailId: number; mailboxId: number; uidValidity: string; folder: string; uid: number };
export type DrivePin = { kind: 'DRIVE'; source?: 'LETTER' | 'CASE' | 'CONTRACT'; gdFileId: string; name: string; mimeType: string; size: number; md5Checksum: string; version: string; modifiedTime: string };
export type MailPin = Location & AttachmentMeta & { kind: 'MAIL' };
export type UploadPin = { kind: 'UPLOAD'; uploadId: string; filename: string; contentType: string; size: number; sha256: string };
export type Pin = DrivePin | MailPin | UploadPin;
export type Links = { mailboxId: number; letterId: number | null; repliesToLetterId: number | null; sourceMailId: number | null };
export type Draft = Message & Links & {
    confidential?: boolean; privacyChangedBy?: number | null; privacyChangedAt?: Date | null;
    caseId?: number | null; contractId?: number | null; regardingLetterId?: number | null; isByAgent?: number;
    kind: 'NEW' | 'LETTER' | 'REPLY' | 'REPLY_ALL' | 'FORWARD'; attachments: Pin[]; warnings: string[]; pdfOlderAck: string | null;
};
export type Dispatch = Draft & Snapshot & {
    updatedAt?: Date | null; createdAt?: Date | null;
    deletedAt?: Date | null; deletedBy?: number | null; createdBy?: number; updatedBy?: number;
    id: number; version: number; messageId: string | null; dateHeader: Date | null; rawSize: number | null; rawSha256: string | null;
    claimedBy: number | null; claimedAt: Date | null;
    sentAt: Date | null; incomingMailId: number | null; smtpResponse: string | null;
    acceptedRecipients: string[]; rejectedRecipients: string[]; lastError: string | null; resolutionNote: string | null;
};
export const changed = () => new DispatchError('Załącznik uległ zmianie. Wybierz „Użyj nowej wersji”.', 409);
export const key = (pin: Pin) => pin.kind === 'UPLOAD' ? 'UPLOAD:' + pin.uploadId : pin.kind === 'DRIVE' ? 'DRIVE:' + pin.gdFileId : 'MAIL:' + pin.part;
export function drivePin(file: drive_v3.Schema$File): DrivePin | null {
    if (!file.id || !file.name || !file.mimeType || file.trashed || file.mimeType.startsWith('application/vnd.google-apps.') ||
        !file.md5Checksum || !file.version || !file.modifiedTime || file.size == null) return null;
    return {
        kind: 'DRIVE', gdFileId: file.id, name: file.name, mimeType: file.mimeType, size: Number(file.size),
        md5Checksum: file.md5Checksum, version: String(file.version), modifiedTime: file.modifiedTime
    };
}
export function checkDrive(pin: DrivePin, current: DrivePin | undefined | null, bytes?: Buffer) {
    if (!current || current.version !== pin.version || current.md5Checksum !== pin.md5Checksum ||
        (bytes && createHash('md5').update(bytes).digest('hex') !== pin.md5Checksum)) throw changed();
}
export function isLetterPdf(p: Pin): p is DrivePin {
    return p.kind === 'DRIVE' && isLetterFile(p) && p.mimeType === 'application/pdf';
}
export function pdfWarning(pins: Pin[], doc?: drive_v3.Schema$File) {
    if (!doc?.id || !doc.version || !doc.modifiedTime) return null;
    const older = pins.filter(isLetterPdf).filter(p =>
        Date.parse(p.modifiedTime) < Date.parse(doc.modifiedTime!));
    return older.length ? sha256(Buffer.from(JSON.stringify([doc.id, doc.version, older.map(p => [p.gdFileId, p.version])]))) : null;
}

/** Bez pola selection autozapis zachowuje wszystkie przypięcia. Nowy wybór wymaga wersji widzianej w wykazie plików. */
export function selectPins(old: Pin[], available: Pin[], selection?: { key: string; version?: string; refresh?: boolean }[]) {
    if (!selection) return old;
    return selection.map(item => {
        const previous = old.find(p => key(p) === item.key);
        if (previous && !item.refresh) return previous;
        const pin = available.find(p => key(p) === item.key);
        if (!pin || (pin.kind === 'DRIVE' && pin.version !== item.version)) throw changed();
        return pin;
    });
}
export function suggestCc(cc: Address[], to: Address[], warnings: string[]) {
    if (cc.some(internal)) warnings.push('Pominięto wewnętrzne adresy ENVI w DW.');
    return addresses(cc.filter(a => !internal(a)), to);
}
// Id i numer źródła zwracamy tylko w sprawdzonych polach bieżącego powiązania.
// Historia może dotyczyć innego, już odpiętego pisma.
export function decisionNote(note?: string | null) {
    return note?.replace(/^Pismo źródłowe nr [\s\S]*? \(Id \d+\)\.(?:\r?\n|$)/gm, '') || null;
}

export const EMPTY_REPLY_TO = 'W polu Do nie było obcych adresów. Uzupełnij je przed wysyłką.';

export function view(d: Dispatch, warning: string | null) {
    const warnings = d.warnings
        .filter(w => w !== EMPTY_REPLY_TO || (d.state === 'DRAFT' && !d.to.length))
        .map(w => w === CHOOSE_REPLY ? replyPrompt : w);
    if (d.state === 'DRAFT' && d.letterId && !d.attachments.some(isLetterFile))
        warnings.push('Wybierz PDF pisma. Jeśli go brakuje, wyeksportuj dokument do PDF.');
    if (d.state === 'SENT' && d.rejectedRecipients.length)
        warnings.push('Serwer nie przyjął wszystkich adresatów. Sprawdź odrzucone adresy.');
    if ([...d.to, ...d.cc].some(internal)) warnings.push('Wśród adresatów jest adres ENVI.');
    if (warning && warning !== d.pdfOlderAck) warnings.push('Dokument zmieniono po utworzeniu PDF. Potwierdź wersję.');
    return {
        ...d, resolutionNote: decisionNote(d.resolutionNote), warnings, needsReplyChoice: d.warnings.includes(CHOOSE_REPLY), pdfOlderToken: warning,
        estimatedSize: d.attachments.reduce((n, p) => n + Math.ceil(p.size / 3) * 4, Buffer.byteLength(d.bodyText + d.footer) * 2)
    };
}
