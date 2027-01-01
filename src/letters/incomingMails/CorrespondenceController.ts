import { canReadConfidential } from '../../mailboxes/mailboxAccessPolicy';
import SbAccessRepository from '../../sbAccess/SbAccessRepository';
import { caseLabel } from './caseLabel';
import { canDisplayInline } from './canDisplayInline';
export { canDisplayInline } from './canDisplayInline';
import { withMutableLetter } from '../LetterDispatchGuard';
import { dispatchMailboxIds } from '../mailDispatches/dispatchRules';
import mysql from 'mysql2/promise';
import { Readable } from 'stream';
import MailboxController from '../../mailboxes/MailboxController';
import ProjectScopeGuard from '../../persons/projectAssignments/ProjectScopeGuard';
import { AGENT_SYSTEM_EMAIL } from '../../setup/Sessions/agentSystemIdentity';
import ToolsDb from '../../tools/ToolsDb';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import CorrespondenceRepository, { ListCriteria, LocationRow, MailboxRow, MessageRow, SentCandidateRow } from './CorrespondenceRepository';
import CorrespondenceValidator from './CorrespondenceValidator';
import { connectMailbox, MailGateway, MailGatewayFactory } from './ImapMailboxGateway';
import { AttachmentMeta } from './mailHeaders';
import MailSyncController from './MailSyncController';
import { myProjects } from './myProjects';
import { matchSentLetter, pickOutLocation, pickRecipientCopy, SentMatch, warsawDay } from './matchSentLetter';

/** Budżet synchronizacji z ekranu: limit żądania Heroku to 30 s. */
const SCREEN_SYNC_BUDGET_MS = 20_000;
const LIST_LIMIT = 200;

/** Błąd z własnym statusem HTTP: globalny handler oddaje go jako `{errorMessage}` bez raportu awarii. */
export class CorrespondenceError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

export type CorrespondenceDeps = {
    repo: Pick<CorrespondenceRepository, keyof CorrespondenceRepository>;
    readableMailboxIds: (user?: UserData) => Promise<number[]>;
    connect: MailGatewayFactory;
    transaction: <T>(work: (conn: mysql.PoolConnection) => Promise<T>, lock?: mysql.PoolConnection) => Promise<T>;
    scope: Pick<typeof ProjectScopeGuard, 'assertCaseInScope'>;
};

export type AttachmentStream = {
    content: Readable;
    filename: string;
    contentType: string;
    inline: boolean;
    close: () => Promise<void>;
};

/** Adresy odbiorców z koperty IMAP danej kopii (MailboxMessages.RecipientAddresses), nigdy z tekstu Do/DW z nazwami wyświetlanymi. */
const recipients = (stored: string | null | undefined) => String(stored ?? '').split(' ').filter((a) => a.includes('@'));

const parseAttachments = (json: string | null): AttachmentMeta[] => {
    if (!json) return [];
    try {
        return (JSON.parse(json) as any[]).filter((a) => a?.part) as AttachmentMeta[];
    } catch {
        return [];
    }
};

const isPdf = (a: AttachmentMeta) => a.contentType === 'application/pdf' || /\.pdf$/i.test(a.filename);

/** Czas ostatniej próby i ostatniej zakończonej synchronizacji; "Zsynchronizowano" ekran pokazuje tylko z drugiego. */
const syncTimes = (state?: { lastAttemptAt: Date | null; lastSuccessAt: Date | null }) => ({
    lastAttemptAt: state?.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
    lastSuccessAt: state?.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : null,
});

/** Agent systemowy (token agenta, nie agent osoby): synchronizacja i stare trasy skilla bez reguły skrzynek osoby. */
const isSystemAgent = (user: UserData | undefined) => user?.systemEmail === AGENT_SYSTEM_EMAIL && !user.isPersonAgent;

const defaultDeps = (): CorrespondenceDeps => ({
    repo: new CorrespondenceRepository(),
    readableMailboxIds: (user) => MailboxController.readableMailboxIds(user),
    connect: connectMailbox,
    transaction: (work, lock) => ToolsDb.transaction(work, lock, 'start'),
    scope: ProjectScopeGuard,
});

/** Odczyt poczty projektów i przypisania maili do pism i spraw (POCZTA_PROJEKTU-2). IMAP tylko do odczytu. */
/** Całą transakcję można powtórzyć, bo baza już ją cofnęła. */
async function retryLocked<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try { return await work(); } catch (error: any) {
            if (attempt >= 3 || !['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error?.code)) throw error;
        }
    }
}

export default class CorrespondenceController {
    constructor(private readonly deps: CorrespondenceDeps = defaultDeps()) {}

    /** Wyłącznie dla jednej operacji, po sprawdzeniu dostępu w kontekście FIDmana. */
    static forReadableMailbox(id: number, reader: UserData) {
        return new CorrespondenceController({ ...defaultDeps(), readableMailboxIds: async user => user === reader ? [id] : [] });
    }

    private static instance?: CorrespondenceController;
    static get shared(): CorrespondenceController {
        return (this.instance ??= new CorrespondenceController());
    }

    // ---- synchronizacja

    private async mailboxScope(user: UserData | undefined, body: unknown) {
        const { mine, scope, mailboxIds } = CorrespondenceValidator.syncRequest(body);
        return { mailboxIds, scope: mine && user ? { ...scope, projectOurIds: await myProjects(user.enviId) } : scope };
    }

    /** Skrzynki, które wolno zsynchronizować: agent tokenem wskazane (albo wszystkie), osoba tylko czytelne w zawężeniu ekranu. */
    private async syncScope(user: UserData | undefined, body: unknown): Promise<number[] | undefined> {
        const { mailboxIds, scope } = await this.mailboxScope(user, body);
        if (isSystemAgent(user)) return mailboxIds;
        const inScope = (await this.deps.repo.syncableInScope(await this.deps.readableMailboxIds(user), scope)).map((m) => m.mailboxId);
        return mailboxIds ? inScope.filter((id) => mailboxIds.includes(id)) : inScope;
    }

    async sync(user: UserData | undefined, body: unknown) {
        const result = await MailSyncController.run({ mailboxIds: await this.syncScope(user, body), budgetMs: SCREEN_SYNC_BUDGET_MS });
        const pilot = dispatchMailboxIds();
        return { ...result, mailboxes: result.mailboxes.map(b => ({ ...b, canDispatch: pilot.has(String(b.id)) })) };
    }

    /**
     * Stan synchronizacji skrzynek widocznych na ekranie (w zawężeniu skrzynki, projektu albo kontraktu), niezależnie
     * od wyników listy: skrzynka bez wiadomości albo z nieudanym logowaniem też jest na liście. Nic nie synchronizuje.
     */
    async status(user: UserData | undefined, body: unknown) {
        const { scope } = await this.mailboxScope(user, body);
        const boxes = await this.deps.repo.syncableInScope(await this.deps.readableMailboxIds(user), scope);
        const states = new Map((await this.deps.repo.syncStates(boxes.map((b) => b.mailboxId))).map((s) => [s.mailboxId, s]));
        const pilot = dispatchMailboxIds();
        return {
            mailboxes: boxes.map((b) => {
                const state = states.get(b.mailboxId);
                return { id: b.mailboxId, address: b.address, projectOurId: b.projectOurId, canDispatch: pilot.has(String(b.mailboxId)),
                    autoSync: b.autoSync, ...syncTimes(state), error: state?.error ?? null };
            }),
        };
    }
    static status(user: UserData | undefined, body: unknown) {
        return this.shared.status(user, body);
    }
    static sync(user: UserData | undefined, body: unknown) {
        return this.shared.sync(user, body);
    }

    // ---- lista i wątek

    async list(user: UserData | undefined, scope: ProjectScope | undefined, body: unknown) {
        const groups = CorrespondenceValidator.listRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        const wantsReview = groups.some((g) => g.toReview);
        const rows = await this.deps.repo.listThreads(groups, readable, scope, LIST_LIMIT, user);
        const preferred = groups.length === 1 ? groups[0] : undefined;
        let dtos = await this.toDtos(user, rows, readable, scope, { preferred, mailboxId: preferred?.mailboxId, withMatch: groups.some((g) => g.folder === 'SENT') });
        // Bez wskazanej skrzynki i przy kilku kopiach w Wysłanych propozycji nie ma (pickOutLocation).
        // "Tylko do sprawdzenia": propozycje pism (HIGH i LOW) wśród Wysłanych.
        if (wantsReview) dtos = dtos.filter((d) => d._sentMatch && ['HIGH', 'LOW'].includes(d._sentMatch.level));
        return dtos;
    }
    static list(user: UserData | undefined, scope: ProjectScope | undefined, body: unknown) {
        return this.shared.list(user, scope, body);
    }

    async setConfidential(user: UserData, id: number, value: unknown) {
        if (typeof value !== 'boolean') throw new CorrespondenceError('Wybierz stan poufności.', 400);
        if (!canReadConfidential(user.systemRoleName)) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        const readable = await this.deps.readableMailboxIds(user);
        await retryLocked(() => this.deps.transaction(async conn => {
            const account = await new SbAccessRepository().getPersonAccount(user.enviId, conn);
            if (!account?.isActive || !canReadConfidential(account.systemRoleName)
                || !await this.deps.repo.setConfidential(conn, id, readable, user.enviId, value))
                throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        }));
        return { confidential: value };
    }

    async setHidden(user: UserData, id: number, hidden: boolean) {
        const readable = await this.deps.readableMailboxIds(user);
        const repo = this.deps.repo;
        if (!await repo.setHidden(id, readable, user.enviId, hidden, user)) {
            if (!await repo.visibleMessage(id, readable, 'active', user)) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
            throw new CorrespondenceError('Nie można zmienić widoczności. Sprawdź stan wiadomości i jej powiązania.', 409);
        }
        return { id, hidden };
    }

    /** Bez zmiany wiersza (ktoś był szybszy) to też sukces: stan jest już taki, jakiego chciała osoba. */
    async setReviewed(user: UserData, id: number, reviewed: boolean) {
        const readable = await this.deps.readableMailboxIds(user);
        if (!await this.deps.repo.setReviewed(id, readable, user.enviId, reviewed, user)
            && !await this.deps.repo.visibleMessage(id, readable, 'active', user)) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        return { id, reviewed };
    }

    /** `viewedMailbox`: skrzynka wybrana na ekranie - z jej kopii w Wysłanych liczona jest propozycja pisma. */
    async thread(user: UserData | undefined, scope: ProjectScope | undefined, id: number, viewedMailbox?: unknown) {
        const mailboxId = CorrespondenceValidator.optionalMailboxId(viewedMailbox);
        const readable = await this.deps.readableMailboxIds(user);
        // Obca albo nieistniejąca wiadomość to 404, nie 403: nie zdradzamy, że istnieje.
        if (!(await this.deps.repo.visibleMessage(id, readable, 'history', user))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        const rows = await this.deps.repo.threadMessages(id, readable, user);
        const locations = await this.deps.repo.locations(rows.map((r) => r.id), readable, user);
        const pilot = dispatchMailboxIds();
        const allowed = readable.filter(id => pilot.has(String(id)));
        const boxes = allowed.length ? await this.deps.repo.syncableInScope(allowed, {}) : [];
        const replyFrom = (row: MessageRow) => {
            if (!boxes.length) return null;
            const sender = row.from ?? '';
            // Synchronizacja obcina From do 255 znaków (MailSyncController, clip). Obciętemu nie ufamy (W8):
            // fragment nazwy wyświetlanej może wyglądać jak adres innej skrzynki.
            const from = sender.length >= 255 ? '' : (sender.match(/<([^<>]+)>\s*$/)?.[1] ?? sender).trim().toLowerCase();
            const active = (b: typeof boxes[number], direction?: string) => locations.some(l =>
                l.incomingMailId === row.id && l.mailboxId === b.mailboxId && !l.deletedAt && (!direction || l.direction === direction));
            const candidates = boxes.filter(b => active(b));
            // Gdy adresu nadawcy nie da się odczytać, skrzynka z aktywną kopią w Wysłanych jest najlepszym wskazaniem nadawcy.
            const rank = (b: typeof boxes[number]) => b.address.trim().toLowerCase() === from ? 0
                : active(b, 'OUT') ? 1 : b.mailboxId === mailboxId ? 2 : 3;
            const [box] = candidates.sort((a, b) => rank(a) - rank(b) || a.mailboxId - b.mailboxId);
            return box ? { mailboxId: box.mailboxId, address: box.address } : null;
        };
        const messages = (await this.toDtos(user, rows, readable, scope, { withMatch: true, locations, mailboxId })).map((dto, i) => ({
            ...dto,
            replyFrom: replyFrom(rows[i]),
            canHide: !!rows[i].canHide, hidden: !!rows[i].hidden,
            body: rows[i].body ?? '',
            html: rows[i].html ?? null,
            attachments: parseAttachments(rows[i].attachments).map(({ part, filename, contentType, size, inline }) => ({ part, filename, contentType, size, inline })),
            locations: locations
                .filter((l) => l.incomingMailId === rows[i].id)
                .map((l) => ({ mailboxId: l.mailboxId, folder: l.folder, direction: l.direction, deletedAt: l.deletedAt ? new Date(l.deletedAt).toISOString() : null })),
        }));
        return { messages };
    }
    static thread(user: UserData | undefined, scope: ProjectScope | undefined, id: number, viewedMailbox?: unknown) {
        return this.shared.thread(user, scope, id, viewedMailbox);
    }

    private async toDtos(
        user: UserData | undefined,
        rows: MessageRow[],
        readable: number[],
        scope: ProjectScope | undefined,
        opts: { preferred?: ListCriteria; mailboxId?: number; withMatch: boolean; locations?: LocationRow[] },
    ) {
        const { repo } = this.deps;
        const ids = rows.map((r) => r.id);
        const locations = opts.locations ?? (await repo.locations(ids, readable, user));
        const mailboxes = new Map((await repo.mailboxes([...new Set(locations.map((l) => l.mailboxId))])).map((m) => [m.mailboxId, m]));
        const states = new Map((await repo.syncStates([...mailboxes.keys()])).map((s) => [s.mailboxId, s]));
        const letters = await repo.letters(ids, scope, user);
        const letterCases = await repo.caseIdsOfLetters(letters.map((l) => l.id));
        const letterCaseOf = (row: MessageRow) => letterCases.find((lc) => letters.some((l) => l.id === lc.letterId && l.incomingMailId === row.id && l.role !== 'THREAD'))?.caseId ?? null;
        const caseIdOf = (row: MessageRow) => row.caseId ?? letterCaseOf(row);
        const cases = new Map((await repo.cases([...new Set(rows.map(caseIdOf).filter((c): c is number => !!c))], scope)).map((c) => [c.id, c]));

        const matches = opts.withMatch ? await this.sentMatches(user, rows, locations, mailboxes, scope, opts.mailboxId) : new Map<number, SentMatch & { copy: LocationRow }>();

        return rows.map((row) => {
            const own = locations.filter((l) => l.incomingMailId === row.id);
            const wanted = opts.preferred?.folder ? (opts.preferred.folder === 'SENT' ? 'OUT' : 'IN') : undefined;
            const primary = own.find((l) => !l.deletedAt && (!wanted || l.direction === wanted) && (!opts.mailboxId || l.mailboxId === opts.mailboxId)) ?? own[0];
            const mailbox: MailboxRow | undefined = primary && mailboxes.get(primary.mailboxId);
            const state = primary && states.get(primary.mailboxId);
            const caseRow = cases.get(caseIdOf(row) ?? -1);
            const match = matches.get(row.id);
            const copy = pickRecipientCopy(own, opts.mailboxId);
            return {
                id: row.id,
                confidential: !!row.confidential,
                subject: row.subject,
                from: row.from,
                to: copy?.toText ?? '',
                cc: copy?.ccText ?? null,
                date: new Date(row.date).toISOString(),
                messagesInThread: row.messagesInThread,
                hasAttachments: parseAttachments(row.attachments).some((a) => !a.inline),
                _mailbox: mailbox && {
                    id: mailbox.mailboxId,
                    address: mailbox.address,
                    projectId: mailbox.projectId ?? mailbox.projectDbId,
                    projectOurId: mailbox.projectOurId,
                    contractId: mailbox.contractId,
                    ...syncTimes(state),
                    lastError: state?.error ?? null,
                },
                _letters: letters.filter((l) => l.incomingMailId === row.id && l.role === 'CARRIES').map((l) => ({ id: l.id, number: l.number, envelopeLocked: !!l.envelopeLocked })),
                // Pisma, których mail dotyczy: wprost (ABOUT) albo przez tę samą rozmowę (THREAD).
                _aboutLetters: letters.filter((l) => l.incomingMailId === row.id && l.role !== 'CARRIES').map(({ id, number, role }) => ({ id, number, role })),
                // fromLetter: sprawa wynika z pisma - odpiąć ją można tylko w piśmie, nie w mailu.
                _case: caseRow ? { id: caseRow.id, name: caseRow.name, _typeFolderNumber_TypeName_Number_Name: caseLabel(caseRow), fromLetter: !row.caseId } : null,
                // Adresaci i numer kopii OUT, na której stoi propozycja - potwierdzenie odsyła ten numer (r5 B3).
                _sentMatch: match && {
                    level: match.level, letterId: match.letterId, letterNumber: match.letterNumber, reasons: match.reasons,
                    locationId: match.copy.locationId, mailboxId: match.copy.mailboxId, to: match.copy.toText ?? '', cc: match.copy.ccText ?? null,
                },
            };
        });
    }

    /**
     * Propozycje dla wiadomości z kopią w Wysłanych. Projekt, kandydaci i adresaci pochodzą z jednej kopii
     * (`pickOutLocation`: skrzynka oglądana albo jedyna kopia). Kandydaci pobierani raz na projekt skrzynki.
     */
    private async sentMatches(user: UserData | undefined, rows: MessageRow[], locations: LocationRow[], mailboxes: Map<number, MailboxRow>, scope: ProjectScope | undefined, mailboxId?: number) {
        const result = new Map<number, SentMatch & { copy: LocationRow }>();
        const byProject = new Map<number, { rows: { row: MessageRow; loc: LocationRow }[]; minDay: string }>();
        for (const row of rows) {
            // Kopia wysyłki z PS nie jest propozycją: formalna ustawiła status sama, robocza (D1) nie może go ustawić.
            if (Number(row.psCopy)) continue;
            const loc = pickOutLocation(locations.filter((l) => l.incomingMailId === row.id), mailboxId);
            const projectDbId = loc && mailboxes.get(loc.mailboxId)?.projectDbId;
            if (!loc || !projectDbId) continue;
            const day = warsawDay(new Date(row.date));
            const entry = byProject.get(projectDbId) ?? { rows: [], minDay: day };
            entry.rows.push({ row, loc });
            if (day < entry.minDay) entry.minDay = day;
            byProject.set(projectDbId, entry);
        }
        for (const [projectDbId, entry] of byProject) {
            // Kandydaci tylko z pism, które wołający widzi: propozycja nie może zdradzić numeru cudzego pisma.
            const candidates = await this.deps.repo.sentCandidates(projectDbId, entry.minDay, scope, user);
            for (const { row, loc } of entry.rows) result.set(row.id, { ...this.matchOne(row, loc.recipientAddresses, candidates), copy: loc });
        }
        return result;
    }

    private matchOne(row: Pick<MessageRow, 'id' | 'date' | 'subject' | 'attachments'>, recipientAddresses: string | null, candidates: SentCandidateRow[]): SentMatch {
        const attachments = parseAttachments(row.attachments);
        const day = warsawDay(new Date(row.date));
        const earliest = new Date(`${day}T00:00:00Z`);
        earliest.setUTCDate(earliest.getUTCDate() - 60);
        return matchSentLetter(
            { id: row.id, day, subject: row.subject, attachmentNames: attachments.map((a) => a.filename), recipients: recipients(recipientAddresses), hasPdf: attachments.some(isPdf) },
            candidates.filter((c) => c.creationDay >= earliest.toISOString().slice(0, 10)),
        );
    }

    // ---- załączniki

    /** `preview`: podgląd w przeglądarce - plik, którego bajty nie zgadzają się z PDF albo obrazem, jest odrzucany (415), nie wysyłany. */
    async openAttachment(user: UserData | undefined, id: number, rawPart: unknown, preview = false): Promise<AttachmentStream> {
        const part = CorrespondenceValidator.attachmentPart(rawPart);
        const { repo } = this.deps;
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await repo.visibleMessage(id, readable, 'history', user))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        const meta = parseAttachments(await repo.attachmentsJson(id, user)).find((a) => a.part === part);
        if (!meta) throw new CorrespondenceError('Nie ma takiego załącznika w tej wiadomości.', 400);
        const target = await repo.attachmentTarget(id, readable, user);
        if (!target) throw new CorrespondenceError('Wiadomości nie ma już na serwerze poczty, załącznik jest niedostępny.', 409);

        let gateway: MailGateway | undefined;
        const close = async () => {
            const g = gateway;
            gateway = undefined; // jednokrotne wylogowanie
            await g?.logout();
        };
        try {
            gateway = await this.deps.connect({ id: target.mailboxId, code: target.code, address: target.address, passwordVersion: target.passwordVersion });
            const opened = await gateway.openReadOnly(target.folder);
            if (opened.uidValidity !== target.uidValidity) throw new CorrespondenceError('Skrzynka zmieniła numerację wiadomości - odśwież listę.', 409);
            const download = await gateway.downloadStream(target.uid, part);
            const iterator = download.content[Symbol.asyncIterator]();
            const first = await iterator.next();
            const head = first.done ? Buffer.alloc(0) : (first.value as Buffer);
            const declared = (meta.contentType || download.contentType).toLowerCase();
            const content = Readable.from(
                (async function* () {
                    if (!first.done) yield first.value;
                    for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
                })(),
            );
            const inline = canDisplayInline(declared, head);
            if (preview && !inline) throw new CorrespondenceError('Tego pliku nie można bezpiecznie pokazać w przeglądarce - pobierz go.', 415);
            return { content, filename: meta.filename, contentType: declared, inline, close };
        } catch (error) {
            await close();
            throw error;
        }
    }
    static openAttachment(user: UserData | undefined, id: number, part: unknown, preview = false) {
        return this.shared.openAttachment(user, id, part, preview);
    }

    // ---- przypisania

    async setCase(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { caseId } = CorrespondenceValidator.caseRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await this.deps.repo.visibleMessage(id, readable, 'history', user))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        if (caseId !== null) await this.deps.scope.assertCaseInScope(caseId, scope);
        await this.deps.repo.setCase(id, caseId);
        return { id, caseId };
    }
    static setCase(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.setCase(user, scope, id, body);
    }

    private async requireLetter(id: number, user: UserData | undefined, scope: ProjectScope | undefined, conn?: mysql.PoolConnection) {
        if (!await this.deps.repo.visibleLetter(id, user, scope, conn))
            throw new CorrespondenceError('Nie znaleziono pisma.', 404);
    }

    async setLetter(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { letterId, unlink, role } = CorrespondenceValidator.letterRequest(body);
        const { repo } = this.deps;
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await repo.visibleMessage(id, readable, 'history', user))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        await this.requireLetter(letterId, user, scope);
        return withMutableLetter(letterId, (lock, state) => retryLocked(() => this.deps.transaction(async conn => {
            await this.requireLetter(letterId, user, scope, conn);
            const mails = await repo.mailsOfLetter(letterId, conn);
            const carries = !unlink && role === 'CARRIES';
            // Pierwszy mail niosący pismo jest dowodem wysłania. Gdy wysyłał PS, nie wskazuje go ani nie zdejmuje człowiek.
            if ((state === 'SENT' || state === 'ATTEMPTED') && (carries ? !mails.length : mails[0] === id))
                throw new CorrespondenceError('Kopertą pisma zarządza wysyłka PS.', 409);
            if (carries) {
                // Także przy kolejnym mailu: po odpięciu pierwszego zostałby kopertą.
                if (await repo.forbiddenEnvelope(id, letterId, conn))
                    throw new CorrespondenceError('Kopia wysyłki z PS nie może być ręcznie przypisana do pisma wychodzącego.', 409);
            } else if (unlink || mails.includes(id)) {
                // Odpiąć wolno tylko pismo powiązane z TĄ wiadomością.
                if (!(await repo.unlinkLetter(letterId, id, conn))) throw new CorrespondenceError('To pismo nie jest powiązane z tą wiadomością.', 409);
            }
            if (!unlink) await repo.linkLetter(letterId, id, role, user!.enviId, conn);
            return { id, letterId, linked: !unlink };
        }, lock)));
    }
    static setLetter(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.setLetter(user, scope, id, body);
    }

    /**
     * Jedno kliknięcie z propozycji: w jednej transakcji, pod blokadą wiersza pisma, ponownie liczy dopasowanie
     * i zapisuje status "Wysłany", datę nadania (data maila w Europe/Warsaw) oraz powiązanie z mailem. Idempotentne.
     */
    async confirmSent(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { letterId, mailboxId, locationId } = CorrespondenceValidator.confirmRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        await this.requireLetter(letterId, user, scope);
        return withMutableLetter(letterId, async lock => {
            return this.deps.transaction(async (conn) => {
                const { repo } = this.deps;
                await this.requireLetter(letterId, user, scope, conn);
                const letter = await repo.lockLetter(conn, letterId);
                if (!letter || !letter.IsOur) throw new CorrespondenceError('Nie znaleziono naszego pisma.', 404);
                // Najpierw kopia w Wysłanych tą samą funkcją i na tym samym zbiorze co propozycja (wszystkie czytelne kopie OUT),
                // dopiero potem projekt pisma: także odpowiedź "już potwierdzone" jej wymaga, a adresaci pochodzą z tej kopii.
                const location = pickOutLocation(await repo.visibleOutLocations(conn, id, readable, user), mailboxId);
                if (!location)
                    throw new CorrespondenceError('Nie da się jednoznacznie wskazać kopii tej wiadomości w Wysłanych (kilka kopii albo różni adresaci) - otwórz ją w skrzynce, z której wyszła.', 409);
                if (location.locationId !== locationId)
                    throw new CorrespondenceError('Propozycja dotyczyła innej kopii tej wiadomości w Wysłanych niż ta, którą wskazuje serwer. Odśwież widok.', 409);
                if (!letter.ProjectId || location.projectDbId !== letter.ProjectId)
                    throw new CorrespondenceError('Ta wiadomość leży w Wysłanych skrzynki innego projektu niż projekt pisma.', 409);
                if (/anul|cancel/i.test(letter.Status)) throw new CorrespondenceError('Pismo jest anulowane.', 409);
                const mail = await repo.mailForMatch(id, conn, user);
                if (!mail) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
                if (Number(mail.psCopy))
                    throw new CorrespondenceError('Ta wiadomość wyszła z PS. Status pisma zmienia tylko wysyłka pisma z PS, nie mail roboczy.', 409);
                if (letter.Status === 'Wysłany' && (await repo.mailsOfLetter(letterId, conn)).includes(id)) return { id, letterId, status: 'Wysłany', alreadyConfirmed: true };
                const day = warsawDay(new Date(mail.date));
                const candidates = await repo.sentCandidates(letter.ProjectId!, day, scope, user, conn);
                const match = this.matchOne(mail, location.recipientAddresses, candidates);
                if (match.letterId !== letterId || !['HIGH', 'LOW'].includes(match.level))
                    throw new CorrespondenceError(`Dopasowanie pisma do maila nie jest już jednoznaczne (${match.reasons.join(' ')}). Odśwież widok.`, 409);
                await repo.markSent(conn, letterId, id, day, user!.enviId);
                return { id, letterId, status: 'Wysłany', registrationDate: day, alreadyConfirmed: false };
            }, lock);
        }, false, true);
    }
    static confirmSent(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.confirmSent(user, scope, id, body);
    }

    // ---- trasy pism przyjmujące incomingMailId

    /**
     * Pismo można powiązać z mailem ze skrzynki projektu (`mailProtected`) tylko, gdy wołający czyta któreś jego położenie.
     * Stara koperta skilla (bez położeń i nie z synchronizacji) nie podlega kontroli. Brak zmiany powiązania też.
     */
    async assertMailLinkAllowed(user: UserData | undefined, mailId: unknown, currentMailIds?: number[], letterId?: number, outgoing = true): Promise<void> {
        if (mailId === undefined || mailId === null || mailId === '') return;
        const id = CorrespondenceValidator.positiveInt(mailId, 'incomingMailId');
        if (currentMailIds?.includes(id)) return;
        const { repo } = this.deps;
        if (!isSystemAgent(user) && !canReadConfidential(user?.systemRoleName)) {
            if (!await repo.mailReadable(id, await this.deps.readableMailboxIds(user), user))
                throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        } else if (await repo.mailProtected(id) && !isSystemAgent(user) && !(await repo.mailReadable(id, await this.deps.readableMailboxIds(user), user)))
            throw new CorrespondenceError('Brak uprawnień do tej wiadomości.', 403);
        if (outgoing && await repo.forbiddenEnvelope(id, letterId))
            throw new CorrespondenceError('Kopia wysyłki z PS nie może być ręcznie przypisana do pisma wychodzącego.', 409);
    }
    static assertMailLinkAllowed(user: UserData | undefined, mailId: unknown, currentMailIds?: number[], outgoing = true) {
        return this.shared.assertMailLinkAllowed(user, mailId, currentMailIds, undefined, outgoing);
    }

    /** Jak wyżej dla edycji istniejącego pisma: porównuje z powiązaniami zapisanymi w bazie. */
    async assertLetterMailLinkAllowed(user: UserData | undefined, letterId: number, mailId: unknown): Promise<void> {
        if (mailId === undefined || mailId === null || mailId === '') return;
        const mails = await this.deps.repo.mailsOfLetter(letterId);
        await this.assertMailLinkAllowed(user, mailId, mails, letterId);
        // Edycja pisma nie podmienia maila po cichu: nie wiadomo, czy ma to być kolejny mail, czy poprawka błędnego.
        if (mails.length && !mails.includes(Number(mailId)))
            throw new CorrespondenceError('Pismo ma już inny mail. Błędny najpierw odepnij, a kolejny przypisz do pisma w widoku wiadomości.', 409);
    }
    static assertLetterMailLinkAllowed(user: UserData | undefined, letterId: number, mailId: unknown) {
        return this.shared.assertLetterMailLinkAllowed(user, letterId, mailId);
    }

    /**
     * POST /incomingMail przy duplikacie: adresaci (Do) i oznaczenie skrzynki tylko z kopii czytelnej dla wołającego,
     * wybranej tą samą regułą co ekran (`pickRecipientCopy`) - koperta w IncomingMails jest wspólna dla wszystkich skrzynek.
     * `'legacy'` = stara koperta skilla (bez położeń i bez synchronizacji), oddawana bez zmian; null = brak czytelnej kopii,
     * wołający dostaje samo `id`.
     */
    async envelopeFor(user: UserData | undefined, mailId: number): Promise<{ to: string; account: string } | 'legacy' | null> {
        const { repo } = this.deps;
        if (!(await repo.mailProtected(mailId))) return 'legacy';
        const copy = pickRecipientCopy(await repo.mailCopies(mailId, isSystemAgent(user) ? null : await this.deps.readableMailboxIds(user), user));
        return copy ? { to: copy.toText ?? '', account: copy.code } : null;
    }
    static envelopeFor(user: UserData | undefined, mailId: number) {
        return this.shared.envelopeFor(user, mailId);
    }
}
