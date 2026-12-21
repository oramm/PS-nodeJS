import BaseController from '../../controllers/BaseController';
import MailboxController from '../../mailboxes/MailboxController';
import ProjectScopeGuard from '../../persons/projectAssignments/ProjectScopeGuard';
import ToolsGd from '../../tools/ToolsGd';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import { canDisplayInline } from '../incomingMails/canDisplayInline';
import { FileContent, fromName, makeProjectFooter } from './dispatchComposer';
import { Box, checkDrive, Dispatch, Draft, drivePin, DrivePin, key, Letter, Location, pdfWarning, Pin, selectPins, suggestCc, view } from './dispatchDraft';
import { addresses, CHOOSE_REPLY, conflict, DispatchError, dispatchMailboxIds, letterSubject, unavailable } from './dispatchRules';
import { fromSource, mailBytes, sourcePins } from './dispatchSource';
import MailDispatchRepository from './MailDispatchRepository';
import Validator from './MailDispatchValidator';

export type Actor = { user: UserData; scope?: ProjectScope };
export type Context = { box: Box; letter?: Letter; incoming?: Letter; locations: Location[] };
const letterSummary = (letter?: Letter) => letter ? { number: letter.number, description: letter.description } : null;
const sameLocation = (a: Location, b: Location) => a.sourceMailId === b.sourceMailId && a.mailboxId === b.mailboxId &&
    a.folder === b.folder && a.uidValidity === b.uidValidity && a.uid === b.uid;

export default class MailDispatchController extends BaseController<Dispatch, MailDispatchRepository> {
    constructor(repo = new MailDispatchRepository()) { super(repo); }
    private static instance?: MailDispatchController;
    static get shared() { return this.instance ??= new MailDispatchController(); }

    protected async boxes(actor: Actor) {
        const ids = await MailboxController.readableMailboxIds(actor.user);
        const pilot = dispatchMailboxIds();
        return this.repository.boxes(ids.filter(id => pilot.has(String(id))));
    }
    private async scoped(id: number, actor: Actor) {
        try { await ProjectScopeGuard.assertLetterInScope(id, actor.scope); }
        catch (e: any) { if (e.status === 403) throw unavailable(); throw e; }
    }

    protected async access(actor: Actor, d: Draft, boxes?: Box[]): Promise<Context> {
        const box = (boxes ?? await this.boxes(actor)).find(b => b.id === d.mailboxId && b.address === d.fromAddress);
        if (!box) throw unavailable();
        let letter: Letter | undefined;
        if (d.letterId) {
            await this.scoped(d.letterId, actor);
            letter = await this.repository.letter(d.letterId, box, actor);
            if (!letter?.isOur) throw unavailable();
        }
        let incoming: Letter | undefined;
        if (d.repliesToLetterId) {
            if (!letter) throw unavailable();
            try {
                await this.scoped(d.repliesToLetterId, actor);
                const source = await this.repository.letter(d.repliesToLetterId, box, actor);
                if (!source || source.isOur) throw unavailable();
                incoming = source;
            } catch (e) {
                // Po przejęciu zlecenia brak źródła nie może blokować rozstrzygnięcia ani kopii.
                if (!('state' in d) || d.state === 'DRAFT' || !(e instanceof DispatchError && e.status === 404)) throw e;
            }
        }
        const locations = d.sourceMailId ? await this.repository.locations(d.sourceMailId, box.id) : [];
        if (d.sourceMailId && !locations.length) {
            if (!('state' in d)) throw new DispatchError('Wiadomość zmieniła się. Odśwież widok.', 409);
            throw unavailable();
        }
        for (const pin of d.attachments) {
            if (pin.kind === 'MAIL') {
                if (!locations.some(l => sameLocation(l, pin))) throw unavailable();
            } else if (!('smtpStartedAt' in d && d.smtpStartedAt)) {
                if (!letter?.folder) throw unavailable();
                const file = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, pin.gdFileId));
                if (file.trashed || !file.parents?.includes(letter.folder)) throw unavailable();
            }
        }
        return { box, letter, incoming, locations };
    }

    protected async load(actor: Actor, id: unknown) {
        const [d] = await this.repository.find({ id: Validator.id(id) });
        if (!d) throw unavailable();
        const ctx = await this.access(actor, d);
        if (d.state === 'DRAFT') {
            const person = await this.repository.person(actor.user.enviId);
            if (!person) throw unavailable();
            const name = fromName(person);
            const footer = makeProjectFooter(person, ctx.box.address);
            if (d.fromName !== name || d.footer !== footer)
                Object.assign(d, { fromName: name, footer, messageId: null, rawSha256: null, rawSize: null, dateHeader: null });
        }
        return { d, ctx };
    }

    protected async warning(d: Draft, ctx: Context) {
        const id = ctx.letter?.document;
        if (!id || !d.attachments.some(p => p.kind === 'DRIVE' && p.mimeType === 'application/pdf')) return null;
        const doc = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, id));
        if (doc.trashed || !doc.modifiedTime || !doc.version) throw conflict();
        return pdfWarning(d.attachments, doc);
    }

    async get(actor: Actor, id: unknown) {
        const { d, ctx } = await this.load(actor, id);
        return {
            ...view(d, d.state === 'DRAFT' ? await this.warning(d, ctx) : null),
            repliesToLetterId: ctx.incoming ? d.repliesToLetterId : null,
            letter: letterSummary(ctx.letter), repliesToLetter: letterSummary(ctx.incoming),
        };
    }

    async list(actor: Actor, b: any) {
        const boxes = await this.boxes(actor);
        const letterId = b?.letterId == null ? undefined : Validator.id(b.letterId);
        const result = [];
        for (const d of await this.repository.find({ ids: boxes.map(box => box.id), letterId, summaryFor: actor })) {
            try { await this.access(actor, d, boxes); }
            catch (e) { if (e instanceof DispatchError && e.status === 404) continue; throw e; }
            const { id, kind, mailboxId, letterId: linked, subject, state, version, copyState, clarifyReason, sourceMailId } = d;
            result.push({ id, kind, mailboxId, letterId: linked, subject, state, version, copyState, clarifyReason, sourceMailId,
                ...(letterId && { sentAt: d.sentAt, to: d.to, cc: d.cc }) });
        }
        return result;
    }

    private async candidates(actor: Actor, ctx: Context) {
        const result = [];
        for (const l of await this.repository.candidates(ctx.box, ctx.letter?.related || null, ctx.locations[0]?.sourceMailId ?? null, actor)) {
            try { await this.scoped(l.id, actor); result.push(l); }
            catch (e) { if (!(e instanceof DispatchError && e.status === 404)) throw e; }
        }
        return result;
    }
    private async driveFiles(letter?: Letter) {
        if (!letter?.folder) return [];
        const files = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFilesMetaData(auth, letter.folder!));
        return files.map(drivePin).filter((p): p is DrivePin => !!p);
    }
    private async available(ctx: Context): Promise<Pin[]> {
        return [...await this.driveFiles(ctx.letter), ...(ctx.locations.length ? await sourcePins(ctx.box, ctx.locations[0]) : [])];
    }
    async files(actor: Actor, id: unknown) {
        const { d, ctx } = await this.load(actor, id);
        const repliesTo = await this.candidates(actor, ctx);
        return {
            version: d.version, files: (await this.available(ctx)).map(p => ({ ...p, key: key(p) })),
            repliesTo, singleReplyWarning: repliesTo.length > 1, hint: 'Pliki Google wymagają eksportu do PDF.'
        };
    }

    async createDraft(actor: Actor, b: unknown) {
        const input = Validator.create(b);
        const { letterId, sourceMailId, kind } = input;
        if (letterId) {
            const [existing] = await this.repository.find({ letterId });
            if (existing) return this.get(actor, existing.id);
            await this.scoped(letterId, actor);
        }
        const boxes = await this.boxes(actor);
        let box: Box | undefined;
        for (const candidate of boxes) {
            if (input.mailboxId && input.mailboxId !== candidate.id) continue;
            if (letterId && !(await this.repository.letter(letterId, candidate, actor))?.isOur) continue;
            box = candidate;
            break;
        }
        if (!box) throw unavailable();
        const person = await this.repository.person(actor.user.enviId);
        if (!person) throw unavailable();
        const d: Draft = {
            kind, letterId, sourceMailId, mailboxId: box.id, repliesToLetterId: null,
            fromAddress: box.address, fromName: fromName(person), footer: makeProjectFooter(person, box.address),
            subject: '', bodyText: '', to: [], cc: [], inReplyTo: null, referencesHeader: null, attachments: [], warnings: [], pdfOlderAck: null
        };
        const ctx = await this.access(actor, d, boxes);
        const letter = ctx.letter;
        if (letter) {
            const entities = await this.repository.recipients(letter.id);
            const group = (role: string) => addresses(entities.filter(e => e.role === role).map(e => e.email).join(','));
            d.to = group('MAIN');
            d.cc = suggestCc(group('CC'), d.to, d.warnings);
            d.subject = letterSubject(letter.number, letter.description || '');
            d.bodyText = 'Szanowni Państwo,\n\nw załączeniu przesyłam pismo nr ' + letter.number + '.\n\nZ poważaniem';
            const pdfs = (await this.driveFiles(letter)).filter(p => p.mimeType === 'application/pdf');
            const pdf = letter.signed ? pdfs.find(p => p.gdFileId === letter.signed) : pdfs.length === 1 ? pdfs[0] : undefined;
            if (pdf) d.attachments = [pdf];

            const matches = await this.candidates(actor, ctx);
            if (matches.length === 1) d.repliesToLetterId = matches[0].id;
            else if (letter.related) d.warnings.push(CHOOSE_REPLY);
        } else {
            const location = ctx.locations[0];
            // Skrzynka czytelna poza pilotażem też może być adresatem własnej kopii.
            const [own, sent] = kind === 'FORWARD' ? [[], []] : await Promise.all([
                MailboxController.readableMailboxIds(actor.user).then(ids => this.repository.mailboxAddresses(ids)),
                this.repository.sentMailboxAddresses(location.sourceMailId),
            ]);
            Object.assign(d, await fromSource(box, location, kind, d.warnings, own, sent));
        }
        Validator.storage(d);
        let id: number;
        try { id = await this.repository.insertDraft(d, actor.user.enviId); }
        catch (e: any) {
            if (!letterId || e.code !== 'ER_DUP_ENTRY') throw e;
            const [existing] = await this.repository.find({ letterId });
            if (!existing) throw conflict();
            id = existing.id;
        }
        return this.get(actor, id);
    }

    async save(actor: Actor, id: unknown, b: any) {
        const { d } = await this.load(actor, id);
        const next = { ...d, ...Validator.edit(d, b) };
        if (d.letterId !== next.letterId) {
            next.attachments = d.attachments.filter(p => p.kind === 'MAIL');
        }
        if (b.repliesToLetterId !== undefined) next.warnings = next.warnings.filter(w => w !== CHOOSE_REPLY);
        const ctx = await this.access(actor, next);
        next.attachments = selectPins(next.attachments, b.selection ? await this.available(ctx) : [], b.selection);
        const warning = await this.warning(next, ctx);
        if (b.pdfOlderAck && b.pdfOlderAck !== warning) throw conflict();
        next.pdfOlderAck = (b.pdfOlderAck === undefined ? d.pdfOlderAck : b.pdfOlderAck) === warning ? warning : null;
        Validator.storage(next);
        const content = (v: Draft) => JSON.stringify([v.subject, v.bodyText, v.to, v.cc, v.attachments]);
        try {
            if (await this.repository.updateDraft(next, actor.user.enviId, !d.messageId || content(d) !== content(next)) !== 1) throw conflict();
        } catch (e: any) { if (e.code === 'ER_DUP_ENTRY') throw conflict(); throw e; }
        return this.get(actor, d.id);
    }
    async remove(actor: Actor, id: unknown, version: unknown) {
        const { d } = await this.load(actor, id);
        Validator.version(d, version);
        if (d.attempt || await this.repository.removeDraft(d) !== 1) throw conflict();
        return { id: d.id, deleted: true };
    }

    protected async current(pin: DrivePin, ctx: Context) {
        const meta = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, pin.gdFileId));
        if (!ctx.letter?.folder || !meta.parents?.includes(ctx.letter.folder)) throw unavailable();
        checkDrive(pin, drivePin(meta));
    }
    protected async content(pin: Pin, ctx: Context, signal?: AbortSignal): Promise<FileContent> {
        if (pin.kind === 'MAIL') return { filename: pin.filename, contentType: pin.contentType, content: await mailBytes(ctx.box, pin) };
        await this.current(pin, ctx);
        const content = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileBytes(auth, pin.gdFileId, signal));
        checkDrive(pin, pin, content);
        return { filename: pin.name, contentType: pin.mimeType, content };
    }
    async preview(actor: Actor, id: unknown, index: string, version: unknown) {
        const { d, ctx } = await this.load(actor, id);
        Validator.version(d, version, false);
        const pin = d.attachments[Validator.index(index)];
        if (!pin) throw unavailable();
        const file = await this.content(pin, ctx);
        return { ...file, inline: canDisplayInline(file.contentType, file.content) };
    }
}
