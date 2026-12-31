import SbAccessRepository from '../../sbAccess/SbAccessRepository';
import { PROJECT_SCOPED_ROLES, roleReachesRoute } from '../../setup/Sessions/projectScopedPolicy';
import { AGENT_SYSTEM_EMAIL } from '../../setup/Sessions/agentSystemIdentity';
import ToolsDb from '../../tools/ToolsDb';
import { withLetterDependencies } from '../LetterDispatchGuard';
import BaseController from '../../controllers/BaseController';
import MailboxController from '../../mailboxes/MailboxController';
import ProjectScopeGuard from '../../persons/projectAssignments/ProjectScopeGuard';
import ToolsGd from '../../tools/ToolsGd';
import { ProjectScope, SystemRoleName, UserData } from '../../types/sessionTypes';
import { canDisplayInline } from '../incomingMails/canDisplayInline';
import { FileContent, fromName, greet, makeProjectFooter } from './dispatchComposer';
import { Box, checkDrive, Dispatch, Draft, drivePin, DrivePin, isLetterPdf, key, Letter, Location, pdfWarning, Pin, selectPins, suggestCc, view } from './dispatchDraft';
import { addresses, CHOOSE_REPLY, conflict, DispatchError, dispatchMailboxIds, letterSubject, unavailable } from './dispatchRules';
import { fromSource, mailBytes, sourcePins } from './dispatchSource';
import { addressBook } from './addressBook';
import { followSigned, LetterSignature, Replacement, signedReplacements, unsigned } from './signedLetter';
import MailDispatchRepository, { Conn } from './MailDispatchRepository';
import Validator from './MailDispatchValidator';

export type Actor = { user: UserData; scope?: ProjectScope };
type LinkLabels = Pick<NonNullable<Awaited<ReturnType<MailDispatchRepository['folders']>>>,
    'contractNumber' | 'contractName' | 'caseName' | 'caseNumber'>;
const SIGNED_ATTACHED = 'Pismo podpisano. PS dołączył podpisany PDF do szkicu.';
export type Context = { unavailable?: string[]; labels?: LinkLabels; effectiveContractId?: number; detached?: string[]; box: Box; letter?: Letter; regarding?: Letter; caseFolder?: string | null; contractFolder?: string | null; incoming?: Letter; locations: Location[] };
const folderOf = (ctx: Context, pin: DrivePin) => pin.source === 'CASE' ? ctx.caseFolder :
    pin.source === 'CONTRACT' ? ctx.contractFolder : (ctx.letter ?? ctx.regarding)?.folder;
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
    async senders(actor: Actor) {
        return (await this.boxes(actor)).map(({ id, address, projectId, project, contractId }) =>
            ({ id, address, projectId, project, contractId }));
    }
    /** Podpowiedzi adresów: dla osób, które mają z czego wysłać, i tylko z ich skrzynek. */
    async addresses(actor: Actor) {
        const boxes = await this.boxes(actor);
        if (!boxes.length) throw new DispatchError('Brak dostępu do wysyłki poczty.', 403);
        return addressBook(boxes.map(box => box.id));
    }
    private async scoped(id: number, actor: Actor, conn?: Conn) {
        try { await ProjectScopeGuard.assertLetterInScope(id, actor.scope, conn); }
        catch (e: any) { if (e.status === 403) throw unavailable(); throw e; }
    }

    protected async access(actor: Actor, d: Draft, boxes?: Box[], checkFiles = true, conn?: Conn, stored = true): Promise<Context> {
        const box = (boxes ?? await this.boxes(actor)).find(b => b.id === d.mailboxId && b.address === d.fromAddress);
        if (!box) throw unavailable();
        let letter: Letter | undefined;
        if (d.letterId) {
            await this.scoped(d.letterId, actor, conn);
            letter = await this.repository.letter(d.letterId, box, actor, conn);
            if (!letter?.isOur) throw unavailable();
        }
        let regarding: Letter | undefined;
        if (d.regardingLetterId) {
            if (letter) throw unavailable();
            await this.scoped(d.regardingLetterId, actor, conn);
            regarding = await this.repository.letter(d.regardingLetterId, box, actor, conn);
            if (!regarding) throw unavailable();
        }
        let incoming: Letter | undefined;
        if (d.repliesToLetterId) {
            if (!letter) throw unavailable();
            try {
                await this.scoped(d.repliesToLetterId, actor, conn);
                const source = await this.repository.letter(d.repliesToLetterId, box, actor, conn);
                if (!source || source.isOur) throw unavailable();
                incoming = source;
            } catch (e) {
                // Po przejęciu zlecenia brak źródła nie może blokować rozstrzygnięcia ani kopii.
                if (!('state' in d) || d.state === 'DRAFT' || !(e instanceof DispatchError && e.status === 404)) throw e;
            }
        }
        const locations = d.sourceMailId ? await this.repository.locations(d.sourceMailId, box.id, conn) : [];
        if (d.sourceMailId && !locations.length) {
            if (!('state' in d)) throw new DispatchError('Wiadomość zmieniła się. Odśwież widok.', 409);
            throw unavailable();
        }
        const ctx: Context = { box, letter, regarding, incoming, locations };
        if (d.caseId || d.contractId || (box.contractId && d.attachments.some(p => p.kind === 'DRIVE' && p.source === 'CONTRACT'))) {
            const read = () => this.repository.folders(box, actor, d.caseId, d.contractId, conn);
            let folders = await read();
            if (!folders && stored && 'state' in d) {
                const missing = await this.repository.missingLinks(d, conn);
                if (d.caseId && missing.missingCase) {
                    d.caseId = null;
                    ctx.detached = ['Usunięto sprawę. Sprawdź załączniki.'];
                }
                if (d.contractId && missing.missingContract) {
                    d.contractId = null;
                    ctx.detached = [...(ctx.detached ?? []), 'Usunięto kontrakt. Sprawdź załączniki.'];
                }
                if (d.caseId || d.contractId || box.contractId) folders = await read();
            }
            if (!folders && (d.caseId || d.contractId)) throw unavailable();
            if (folders) {
                const { contractNumber, contractName, caseNumber, caseName } = folders;
                ctx.labels = { contractNumber, contractName, caseNumber, caseName };
            }
            ctx.effectiveContractId = folders?.contractId;
            ctx.caseFolder = folders?.caseFolder;
            ctx.contractFolder = folders?.contractFolder;
        }
        for (const pin of d.attachments) {
            if (pin.kind === 'MAIL') {
                if (!locations.some(l => sameLocation(l, pin))) throw unavailable();
            } else if (checkFiles && !('smtpStartedAt' in d && d.smtpStartedAt)) {
                if (!await this.inFolder(pin, ctx)) {
                    if (!('state' in d) || d.state !== 'DRAFT') throw unavailable();
                    (ctx.unavailable ??= []).push(key(pin));
                }
            }
        }
        return ctx;
    }

    private async inFolder(pin: DrivePin, ctx: Context) {
        const folder = folderOf(ctx, pin);
        if (!folder) return false;
        try {
            const file = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, pin.gdFileId));
            return !file.trashed && !!file.parents?.includes(folder);
        } catch (error: any) {
            if ([403, 404].includes(Number(error.response?.status ?? error.code ?? error.status))) return false;
            throw error;
        }
    }

    protected async load(actor: Actor, id: unknown, mode: 'normal' | 'restore' | 'remove' | 'edit' = 'normal') {
        const [d] = await this.repository.find({ id: Validator.id(id) });
        if (!d) throw unavailable();
        const access = () => this.access(actor, d, undefined, !d.deletedAt && mode === 'normal');
        let ctx = await access();
        const signatures = d.letterId && d.state === 'DRAFT' && !d.deletedAt && mode !== 'remove' ? await this.repository.signatures(d.letterId, d.id) : [];
        const replaced = await this.useSigned(d, signatures);
        if (replaced.length) {
            const { detached = [] } = ctx;
            ctx = await access();
            ctx.detached = [...detached, SIGNED_ATTACHED];
        }
        if (mode === 'restore') {
            if (!d.deletedAt) throw conflict();
            ctx = await this.access(actor, d);
        } else Validator.active(d);
        if (d.state === 'DRAFT') {
            const person = await this.repository.person(actor.user.enviId, ctx.box.projectId, ctx.effectiveContractId ?? d.contractId ?? ctx.box.contractId);
            if (!person) throw unavailable();
            const name = fromName(person);
            const footer = greet(makeProjectFooter(person, ctx.box.address), d.bodyText);
            if (d.fromName !== name || d.footer !== footer)
                Object.assign(d, { fromName: name, footer, messageId: null, rawSha256: null, rawSize: null, dateHeader: null });
        }
        return { d, ctx, replaced, signatures };
    }

    /** Wymiana zapisuje się przy najbliższym zapisie szkicu albo wysyłce, więc działa też w karcie otwartej przed podpisem. */
    private async useSigned(d: Dispatch, signatures: LetterSignature[]) {
        const done: Replacement[] = [];
        for (const change of signedReplacements(d.attachments, signatures)) {
            const file = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, change.to)).catch((error: any) => {
                if ([403, 404].includes(Number(error.response?.status ?? error.code ?? error.status))) return null;
                throw error;
            });
            const pin = file && drivePin(file);
            if (!pin) continue;
            const signed: DrivePin = { ...pin, source: 'LETTER' };
            const next = change.from ? d.attachments.map(p => p.kind === 'DRIVE' && p.gdFileId === change.from ? signed : p) : [...d.attachments, signed];
            d.attachments = next.filter((p, i) => next.findIndex(other => key(other) === key(p)) === i);
            done.push(change);
        }
        if (done.length) Object.assign(d, { messageId: null, rawSha256: null, rawSize: null, dateHeader: null });
        return done;
    }

    protected async warning(d: Draft, ctx: Context) {
        const id = (ctx.letter ?? ctx.regarding)?.document;
        if (!id || !d.attachments.some(isLetterPdf)) return null;
        const doc = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, id));
        if (doc.trashed || !doc.modifiedTime || !doc.version) throw conflict();
        return pdfWarning(d.attachments, doc);
    }

    async get(actor: Actor, id: unknown) {
        const { d, ctx, signatures } = await this.load(actor, id);
        return this.dto(d, ctx, d.state === 'DRAFT' ? await this.warning(d, ctx) : null, signatures);
    }

    private dto(d: Dispatch, ctx: Context, warning: string | null, signatures: LetterSignature[]) {
        const attachments = d.attachments.map(pin => ctx.unavailable?.includes(key(pin)) ? { ...pin, unavailable: true } : pin);
        return {
            ...view({ ...d, attachments, warnings: [...d.warnings, ...(ctx.detached ?? [])] }, warning),
            unsigned: d.letterId && d.state === 'DRAFT' ? unsigned(d.attachments, signatures) : null,
            ...ctx.labels, effectiveContractId: ctx.effectiveContractId,
            repliesToLetterId: ctx.incoming ? d.repliesToLetterId : null,
            regardingLetter: letterSummary(ctx.regarding), letter: letterSummary(ctx.letter), repliesToLetter: letterSummary(ctx.incoming),
        };
    }

    async list(actor: Actor, b: any) {
        const boxes = await this.boxes(actor);
        const letterId = b?.letterId == null ? undefined : Validator.id(b.letterId);
        const result = [];
        for (const d of await this.repository.find({ ids: boxes.map(box => box.id), letterId, summaryFor: actor })) {
            let ctx: Context;
            try { ctx = await this.access(actor, d, boxes, false); }
            catch (e) { if (e instanceof DispatchError && e.status === 404) continue; throw e; }
            const { id, kind, mailboxId, letterId: linked, subject, state, version, copyState, clarifyReason, sourceMailId } = d;
            result.push({ id, kind, mailboxId, letterId: linked, subject, state, version, copyState, clarifyReason, sourceMailId,
                ...(state === 'DRAFT' && { ...ctx.labels, fromAddress: ctx.box.address,
                    letter: letterSummary(ctx.letter), regardingLetter: letterSummary(ctx.regarding), caseId: d.caseId, regardingLetterId: d.regardingLetterId,
                    createdBy: d.createdBy, updatedBy: d.updatedBy, isByAgent: d.isByAgent }),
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
    private async driveFiles(folder?: string | null, source: DrivePin['source'] = 'LETTER') {
        if (!folder) return [];
        const files = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFilesMetaData(auth, folder));
        return files.map(drivePin).filter((p): p is DrivePin => !!p).map(p => ({ ...p, source }));
    }
    private async available(ctx: Context, actor: Actor): Promise<Pin[]> {
        if (ctx.box.contractId && ctx.contractFolder === undefined) {
            ctx.contractFolder = (await this.repository.folders(ctx.box, actor, null, ctx.box.contractId))?.contractFolder;
        }
        return [...await this.driveFiles((ctx.letter ?? ctx.regarding)?.folder),
            ...await this.driveFiles(ctx.caseFolder, 'CASE'), ...await this.driveFiles(ctx.contractFolder, 'CONTRACT'), ...(ctx.locations.length ? await sourcePins(ctx.box, ctx.locations[0]) : [])];
    }
    async files(actor: Actor, id: unknown) {
        const { d, ctx } = await this.load(actor, id);
        const repliesTo = await this.candidates(actor, ctx);
        return {
            version: d.version, files: (await this.available(ctx, actor)).map(p => ({ ...p, key: key(p) })),
            repliesTo, singleReplyWarning: repliesTo.length > 1, hint: 'Pliki Google wymagają eksportu do PDF.'
        };
    }

    private async writeActor(actor: Actor, conn: Conn, route: string): Promise<Actor> {
        const account = await new SbAccessRepository().getPersonAccount(actor.user.enviId, conn);
        const role = account?.systemRoleName as SystemRoleName;
        if (!account?.isActive || !roleReachesRoute(role, 'POST', route)) throw unavailable();
        let scope = actor.scope;
        if (PROJECT_SCOPED_ROLES.includes(role)) {
            const rows = await ToolsDb.getQueryCallbackAsync(
                'SELECT ProjectOurId FROM PersonProjects WHERE PersonId=? LOCK IN SHARE MODE', conn, [actor.user.enviId]) as { ProjectOurId: string }[];
            const ids = rows.map(row => row.ProjectOurId);
            scope = { projectOurIds: scope ? scope.projectOurIds.filter(id => ids.includes(id)) : ids };
        }
        return { user: { ...actor.user, systemRoleName: role }, scope };
    }

    // Dopiero po operacjach na Dysku. Kontrole SQL i zapis używają tego samego połączenia.
    protected async writeAccess(actor: Actor, d: Draft, ctx: Context, conn: Conn, route: string, previous?: Dispatch) {
        actor = await this.writeActor(actor, conn, route);
        const ids = await MailboxController.readableMailboxIds(actor.user, { conn, id: d.mailboxId });
        if (!ids.includes(d.mailboxId) || !dispatchMailboxIds().has(String(d.mailboxId))) throw unavailable();
        const boxes = await this.repository.boxes([d.mailboxId], conn);
        if (previous) await this.access(actor, previous, boxes, false, conn);
        const now = await this.access(actor, d, boxes, false, conn, false);
        if (now.box.projectId !== ctx.box.projectId || now.box.contractId !== ctx.box.contractId ||
            now.letter?.folder !== ctx.letter?.folder || now.regarding?.folder !== ctx.regarding?.folder ||
            now.caseFolder !== ctx.caseFolder ||
            (d.attachments.some(p => p.kind === 'DRIVE' && p.source === 'CONTRACT') && now.contractFolder !== ctx.contractFolder)) throw conflict();
        return { current: actor, now };
    }

    private writeDraft<T>(actor: Actor, d: Draft, ctx: Context, write: (conn: Conn, current: Actor) => Promise<T>, previous?: Dispatch) {
        return withLetterDependencies([d.letterId, d.regardingLetterId, d.repliesToLetterId], async lockConn => {
            return ToolsDb.transaction<T>(async conn => {
                const { current, now } = await this.writeAccess(actor, d, ctx, conn, '/mailDispatch', previous);
                Object.assign(ctx, now);
                return write(conn, current);
            }, lockConn, 'start');
        });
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
        const person = await this.repository.person(actor.user.enviId, box.projectId, box.contractId);
        if (!person) throw unavailable();
        const d: Draft = {
            kind, letterId, sourceMailId, ...Validator.links(b), mailboxId: box.id,
            isByAgent: Number(!!actor.user.isPersonAgent || actor.user.systemEmail === AGENT_SYSTEM_EMAIL), repliesToLetterId: null,
            fromAddress: box.address, fromName: fromName(person), footer: makeProjectFooter(person, box.address),
            subject: '', bodyText: '', to: [], cc: [], inReplyTo: null, referencesHeader: null, attachments: [], warnings: [], pdfOlderAck: null
        };
        if (kind === 'NEW') {
            const { kind: _kind, mailboxId: _box, sourceMailId: _source, ...fields } = b as Record<string, unknown>;
            Object.assign(d, Validator.fields(d, fields));
        }
        const ctx = await this.access(actor, d, boxes);
        const letter = ctx.letter;
        if (letter) {
            const entities = await this.repository.recipients(letter.id);
            const group = (role: string) => addresses(entities.filter(e => e.role === role).map(e => e.email).join(','));
            d.to = group('MAIN');
            d.cc = suggestCc(group('CC'), d.to, d.warnings);
            d.subject = letterSubject(letter.number, letter.description || '');
            d.bodyText = 'Szanowni Państwo,\n\nw załączeniu przesyłam pismo nr ' + letter.number + '.\n\nZ poważaniem';
            const pdfs = (await this.driveFiles(letter.folder)).filter(p => p.mimeType === 'application/pdf');
            const pdf = letter.signed ? pdfs.find(p => p.gdFileId === letter.signed) : pdfs.length === 1 ? pdfs[0] : undefined;
            if (pdf) d.attachments = [pdf];

            const matches = await this.candidates(actor, ctx);
            if (matches.length === 1) d.repliesToLetterId = matches[0].id;
            else if (letter.related) d.warnings.push(CHOOSE_REPLY);
        } else if (kind === 'NEW') {
            const { selection } = b as any;
            if (selection) d.attachments = await this.selected(d, ctx, actor, selection);
        } else {
            const location = ctx.locations[0];
            // Skrzynka czytelna poza pilotażem też może być adresatem własnej kopii.
            const own = kind === 'FORWARD' ? []
                : await this.repository.mailboxAddresses(await MailboxController.readableMailboxIds(actor.user));
            Object.assign(d, await fromSource(box, location, kind, d.warnings, own));
        }
        d.footer = greet(d.footer, d.bodyText);
        Validator.storage(d);
        let id: number;
        try { id = await this.writeDraft(actor, d, ctx, (conn, current) => {
            actor = current;
            return this.repository.insertDraft(d, actor.user.enviId, conn);
        }); }
        catch (e: any) {
            if (!letterId || e.code !== 'ER_DUP_ENTRY') throw e;
            const [existing] = await this.repository.find({ letterId });
            if (!existing) throw conflict();
            id = existing.id;
        }
        return this.get(actor, id);
    }

    private async selected(d: Draft, ctx: Context, actor: Actor, selection?: Parameters<typeof selectPins>[2]) {
        const needsCatalog = selection?.some(item => item.refresh || !d.attachments.some(pin => key(pin) === item.key));
        const pins = selectPins(d.attachments, needsCatalog ? await this.available(ctx, actor) : [], selection);
        for (const pin of pins) if (pin.kind === 'DRIVE') await this.current(pin, ctx);
        return pins;
    }

    async save(actor: Actor, id: unknown, b: any) {
        const { d, ctx: before, replaced, signatures } = await this.load(actor, id, 'edit');
        const next = { ...d, ...Validator.edit(d, b) };
        const ctx = await this.access(actor, next, undefined, false, undefined, false);
        if (replaced.length) ctx.detached = [...(ctx.detached ?? []), SIGNED_ATTACHED];
        next.attachments = d.attachments.filter(p => {
            if (p.kind === 'MAIL') return true;
            if (p.source === 'CASE') return !d.caseId || d.caseId === next.caseId;
            if (p.source === 'CONTRACT') return !before.contractFolder || before.contractFolder === ctx.contractFolder;
            return d.letterId === next.letterId && (d.regardingLetterId ?? null) === next.regardingLetterId;
        });
        if (b.repliesToLetterId !== undefined) next.warnings = next.warnings.filter(w => w !== CHOOSE_REPLY);
        if (b.selection) next.attachments = await this.selected(next, ctx, actor, followSigned(b.selection, replaced));
        else {
            for (const pin of next.attachments) {
                if (pin.kind === 'DRIVE' && !await this.inFolder(pin, ctx)) (ctx.unavailable ??= []).push(key(pin));
            }
        }
        const warning = await this.warning(next, ctx);
        if (b.pdfOlderAck && b.pdfOlderAck !== warning) throw conflict();
        next.pdfOlderAck = (b.pdfOlderAck === undefined ? d.pdfOlderAck : b.pdfOlderAck) === warning ? warning : null;
        next.footer = greet(next.footer, next.bodyText);
        Validator.storage(next);
        const content = (v: Draft) => JSON.stringify([v.subject, v.bodyText, v.to, v.cc, v.attachments]);
        try {
            const changed = !d.messageId || content(d) !== content(next);
            const saved = await this.writeDraft(actor, next, ctx, async conn => {
                if (await this.repository.updateDraft(next, actor.user.enviId, changed, conn) !== 1) return null;
                const [row] = await this.repository.find({ id: d.id }, conn);
                if (row?.state !== 'DRAFT' || row.version !== d.version + 1) throw conflict();
                return row;
            }, d);
            if (!saved) {
                await this.load(actor, d.id, 'remove');
                throw conflict();
            }
            // Szkic dopiero powiązany z pismem nie ma jeszcze wczytanych podpisów.
            return this.dto(saved, ctx, warning, saved.letterId === d.letterId ? signatures
                : saved.letterId ? await this.repository.signatures(saved.letterId, saved.id) : []);
        } catch (e: any) { if (e.code === 'ER_DUP_ENTRY') throw conflict(); throw e; }
    }
    async remove(actor: Actor, id: unknown, version: unknown) {
        const { d } = await this.load(actor, id, 'remove');
        Validator.version(d, version);
        await ToolsDb.transaction(async conn => {
            if (await this.repository.removeDraft(d, actor.user.enviId, conn) !== 1) throw conflict();
            await this.repository.purgeExpired(conn);
        });
        return { id: d.id, deleted: true };
    }

    async restore(actor: Actor, id: unknown, version: unknown) {
        const { d, ctx } = await this.load(actor, id, 'restore');
        if (d.version !== Validator.id(version) || d.state !== 'DRAFT') throw conflict();
        try {
            if (await this.writeDraft(actor, d, ctx, (conn, current) => {
                actor = current;
                return this.repository.restoreDraft(d, conn);
            }) !== 1) throw conflict();
        } catch (e: any) {
            if (e.code === 'ER_DUP_ENTRY' || e.code === 'ER_NO_REFERENCED_ROW_2') throw conflict();
            throw e;
        }
        return this.get(actor, d.id);
    }

    protected async current(pin: DrivePin, ctx: Context) {
        const folder = folderOf(ctx, pin);
        if (!folder) throw unavailable();
        const meta = await MailDispatchController.withAuth((_, auth) => ToolsGd.getFileOrFolderMetaDataById(auth, pin.gdFileId));
        if (meta.trashed || !meta.parents?.includes(folder)) throw unavailable();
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
        if (ctx.unavailable?.includes(key(pin))) throw unavailable();
        const file = await this.content(pin, ctx);
        return { ...file, inline: canDisplayInline(file.contentType, file.content) };
    }
}
