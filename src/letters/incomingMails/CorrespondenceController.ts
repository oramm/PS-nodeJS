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
import { matchSentLetter, SentMatch, warsawDay } from './matchSentLetter';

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
    transaction: <T>(work: (conn: mysql.PoolConnection) => Promise<T>) => Promise<T>;
    scope: Pick<typeof ProjectScopeGuard, 'assertCaseInScope' | 'assertLetterInScope'>;
};

export type AttachmentStream = {
    content: Readable;
    filename: string;
    contentType: string;
    inline: boolean;
    close: () => Promise<void>;
};

const MAGIC: Record<string, (b: Buffer) => boolean> = {
    'application/pdf': (b) => b.subarray(0, 4).toString('latin1') === '%PDF',
    'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    'image/jpeg': (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
    'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
    'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** Pokazywać w przeglądarce wolno tylko PDF i obrazy, i tylko gdy pierwsze bajty zgadzają się z deklarowanym typem. */
export function canDisplayInline(contentType: string, firstBytes: Buffer): boolean {
    return !!MAGIC[contentType.toLowerCase()]?.(firstBytes);
}

const addresses = (text: string | null | undefined) => (String(text ?? '').match(/[^\s<>,;"']+@[^\s<>,;"']+/g) ?? []).map((a) => a.toLowerCase());

const parseAttachments = (json: string | null): AttachmentMeta[] => {
    if (!json) return [];
    try {
        return (JSON.parse(json) as any[]).filter((a) => a?.part) as AttachmentMeta[];
    } catch {
        return [];
    }
};

const isPdf = (a: AttachmentMeta) => a.contentType === 'application/pdf' || /\.pdf$/i.test(a.filename);

function caseLabel(row: any): string {
    const base = `${row.folderNumber} ${row.typeName}`;
    if (row.isUnique) return base;
    const num = (n: number | null) => (!n ? '00' : n < 10 ? `0${n}` : String(n));
    const display = row.parentNumber !== null && row.parentNumber !== undefined ? `S${num(row.parentNumber)}.${num(row.subCaseNumber ?? row.number)}` : `S${num(row.number)}`;
    return `${base} | ${display} ${row.name ?? ''}`.trim();
}

const defaultDeps = (): CorrespondenceDeps => ({
    repo: new CorrespondenceRepository(),
    readableMailboxIds: (user) => MailboxController.readableMailboxIds(user),
    connect: connectMailbox,
    transaction: (work) => ToolsDb.transaction(work),
    scope: ProjectScopeGuard,
});

/** Odczyt poczty projektów i przypisania maili do pism i spraw (POCZTA_PROJEKTU-2). IMAP tylko do odczytu. */
export default class CorrespondenceController {
    constructor(private readonly deps: CorrespondenceDeps = defaultDeps()) {}

    private static instance?: CorrespondenceController;
    static get shared(): CorrespondenceController {
        return (this.instance ??= new CorrespondenceController());
    }

    // ---- synchronizacja

    /** Skrzynki, które wolno zsynchronizować: agent tokenem wszystkie, osoba tylko czytelne. */
    private async syncScope(user: UserData | undefined, requested?: number[]): Promise<number[] | undefined> {
        if (user?.systemEmail === AGENT_SYSTEM_EMAIL && !user.isPersonAgent) return requested;
        const readable = new Set(await this.deps.readableMailboxIds(user));
        return (requested ?? [...readable]).filter((id) => readable.has(id));
    }

    async sync(user: UserData | undefined, body: unknown) {
        const { mailboxIds } = CorrespondenceValidator.syncRequest(body);
        return MailSyncController.run({ mailboxIds: await this.syncScope(user, mailboxIds), budgetMs: SCREEN_SYNC_BUDGET_MS });
    }
    static sync(user: UserData | undefined, body: unknown) {
        return this.shared.sync(user, body);
    }

    // ---- lista i wątek

    async list(user: UserData | undefined, scope: ProjectScope | undefined, body: unknown) {
        const groups = CorrespondenceValidator.listRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        const wantsReview = groups.some((g) => g.toReview);
        const rows = await this.deps.repo.listThreads(groups, readable, LIST_LIMIT);
        const preferred = groups.length === 1 ? groups[0] : undefined;
        let dtos = await this.toDtos(rows, readable, scope, { preferred, withMatch: groups.some((g) => g.folder === 'SENT') });
        // "Tylko do sprawdzenia": propozycje pism (HIGH i LOW) wśród Wysłanych.
        if (wantsReview) dtos = dtos.filter((d) => d._sentMatch && ['HIGH', 'LOW'].includes(d._sentMatch.level));
        return dtos;
    }
    static list(user: UserData | undefined, scope: ProjectScope | undefined, body: unknown) {
        return this.shared.list(user, scope, body);
    }

    async thread(user: UserData | undefined, scope: ProjectScope | undefined, id: number) {
        const readable = await this.deps.readableMailboxIds(user);
        // Obca albo nieistniejąca wiadomość to 404, nie 403: nie zdradzamy, że istnieje.
        if (!(await this.deps.repo.visibleMessage(id, readable))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        const rows = await this.deps.repo.threadMessages(id, readable);
        const locations = await this.deps.repo.locations(rows.map((r) => r.id), readable);
        const messages = (await this.toDtos(rows, readable, scope, { withMatch: true, locations })).map((dto, i) => ({
            ...dto,
            body: rows[i].body ?? '',
            html: rows[i].html ?? null,
            attachments: parseAttachments(rows[i].attachments).map(({ part, filename, contentType, size, inline }) => ({ part, filename, contentType, size, inline })),
            locations: locations
                .filter((l) => l.incomingMailId === rows[i].id)
                .map((l) => ({ mailboxId: l.mailboxId, folder: l.folder, direction: l.direction, deletedAt: l.deletedAt ? new Date(l.deletedAt).toISOString() : null })),
        }));
        return { messages };
    }
    static thread(user: UserData | undefined, scope: ProjectScope | undefined, id: number) {
        return this.shared.thread(user, scope, id);
    }

    private async toDtos(
        rows: MessageRow[],
        readable: number[],
        scope: ProjectScope | undefined,
        opts: { preferred?: ListCriteria; withMatch: boolean; locations?: LocationRow[] },
    ) {
        const { repo } = this.deps;
        const ids = rows.map((r) => r.id);
        const locations = opts.locations ?? (await repo.locations(ids, readable));
        const mailboxes = new Map((await repo.mailboxes([...new Set(locations.map((l) => l.mailboxId))])).map((m) => [m.mailboxId, m]));
        const states = new Map((await repo.syncStates([...mailboxes.keys()])).map((s) => [s.mailboxId, s]));
        const letters = await repo.letters(ids, scope);
        const letterCases = await repo.caseIdsOfLetters(letters.map((l) => l.id));
        const caseIdOf = (row: MessageRow) => row.caseId ?? letterCases.find((lc) => letters.some((l) => l.id === lc.letterId && l.incomingMailId === row.id))?.caseId ?? null;
        const cases = new Map((await repo.cases([...new Set(rows.map(caseIdOf).filter((c): c is number => !!c))], scope)).map((c) => [c.id, c]));

        const matches = opts.withMatch ? await this.sentMatches(rows, locations, mailboxes) : new Map<number, SentMatch>();

        return rows.map((row) => {
            const own = locations.filter((l) => l.incomingMailId === row.id);
            const wanted = opts.preferred?.folder ? (opts.preferred.folder === 'SENT' ? 'OUT' : 'IN') : undefined;
            const primary = own.find((l) => !l.deletedAt && (!wanted || l.direction === wanted) && (!opts.preferred?.mailboxId || l.mailboxId === opts.preferred.mailboxId)) ?? own[0];
            const mailbox: MailboxRow | undefined = primary && mailboxes.get(primary.mailboxId);
            const state = primary && states.get(primary.mailboxId);
            const caseRow = cases.get(caseIdOf(row) ?? -1);
            const match = matches.get(row.id);
            return {
                id: row.id,
                subject: row.subject,
                from: row.from,
                to: row.to,
                cc: row.cc,
                date: new Date(row.date).toISOString(),
                messagesInThread: row.messagesInThread,
                hasAttachments: parseAttachments(row.attachments).some((a) => !a.inline),
                _mailbox: mailbox && {
                    id: mailbox.mailboxId,
                    address: mailbox.address,
                    projectId: mailbox.projectId ?? mailbox.projectDbId,
                    projectOurId: mailbox.projectOurId,
                    contractId: mailbox.contractId,
                    lastRunAt: state?.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
                    lastError: state?.lastError ?? null,
                },
                _letters: letters.filter((l) => l.incomingMailId === row.id).map((l) => ({ id: l.id, number: l.number })),
                _case: caseRow ? { id: caseRow.id, name: caseRow.name, _typeFolderNumber_TypeName_Number_Name: caseLabel(caseRow) } : null,
                _sentMatch: match && { level: match.level, letterId: match.letterId, letterNumber: match.letterNumber, reasons: match.reasons },
            };
        });
    }

    /** Propozycje dla wiadomości z położeniem w Wysłanych: kandydaci pobierani raz na projekt skrzynki. */
    private async sentMatches(rows: MessageRow[], locations: LocationRow[], mailboxes: Map<number, MailboxRow>) {
        const result = new Map<number, SentMatch>();
        const outRows = rows.filter((r) => locations.some((l) => l.incomingMailId === r.id && l.direction === 'OUT' && !l.deletedAt));
        const byProject = new Map<number, { rows: MessageRow[]; minDay: string }>();
        for (const row of outRows) {
            const loc = locations.find((l) => l.incomingMailId === row.id && l.direction === 'OUT' && !l.deletedAt)!;
            const projectDbId = mailboxes.get(loc.mailboxId)?.projectDbId;
            if (!projectDbId) continue;
            const day = warsawDay(new Date(row.date));
            const entry = byProject.get(projectDbId) ?? { rows: [], minDay: day };
            entry.rows.push(row);
            if (day < entry.minDay) entry.minDay = day;
            byProject.set(projectDbId, entry);
        }
        for (const [projectDbId, entry] of byProject) {
            const candidates = await this.deps.repo.sentCandidates(projectDbId, entry.minDay);
            for (const row of entry.rows) result.set(row.id, this.matchOne(row, candidates));
        }
        return result;
    }

    private matchOne(row: MessageRow, candidates: SentCandidateRow[]): SentMatch {
        const attachments = parseAttachments(row.attachments);
        const day = warsawDay(new Date(row.date));
        const earliest = new Date(`${day}T00:00:00Z`);
        earliest.setUTCDate(earliest.getUTCDate() - 60);
        return matchSentLetter(
            { id: row.id, day, subject: row.subject, attachmentNames: attachments.map((a) => a.filename), recipients: [...addresses(row.to), ...addresses(row.cc)], hasPdf: attachments.some(isPdf) },
            candidates.filter((c) => c.creationDay >= earliest.toISOString().slice(0, 10)),
        );
    }

    // ---- załączniki

    async openAttachment(user: UserData | undefined, id: number, rawPart: unknown): Promise<AttachmentStream> {
        const part = CorrespondenceValidator.attachmentPart(rawPart);
        const { repo } = this.deps;
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await repo.visibleMessage(id, readable))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        const meta = parseAttachments(await repo.attachmentsJson(id)).find((a) => a.part === part);
        if (!meta) throw new CorrespondenceError('Nie ma takiego załącznika w tej wiadomości.', 400);
        const target = await repo.attachmentTarget(id, readable);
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
            return { content, filename: meta.filename, contentType: declared, inline: canDisplayInline(declared, head), close };
        } catch (error) {
            await close();
            throw error;
        }
    }
    static openAttachment(user: UserData | undefined, id: number, part: unknown) {
        return this.shared.openAttachment(user, id, part);
    }

    // ---- przypisania

    async setCase(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { caseId } = CorrespondenceValidator.caseRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await this.deps.repo.visibleMessage(id, readable))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        if (caseId !== null) await this.deps.scope.assertCaseInScope(caseId, scope);
        await this.deps.repo.setCase(id, caseId);
        return { id, caseId };
    }
    static setCase(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.setCase(user, scope, id, body);
    }

    async setLetter(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { letterId, unlink } = CorrespondenceValidator.letterRequest(body);
        const { repo } = this.deps;
        const readable = await this.deps.readableMailboxIds(user);
        if (!(await repo.visibleMessage(id, readable))) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
        await this.deps.scope.assertLetterInScope(letterId, scope);
        if (unlink) {
            // Odpiąć wolno tylko pismo powiązane z TĄ wiadomością.
            if (!(await repo.unlinkLetter(letterId, id))) throw new CorrespondenceError('To pismo nie jest powiązane z tą wiadomością.', 409);
        } else if (!(await repo.linkLetter(letterId, id))) {
            throw new CorrespondenceError('To pismo ma już powiązany inny mail.', 409);
        }
        return { id, letterId, linked: !unlink };
    }
    static setLetter(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.setLetter(user, scope, id, body);
    }

    /**
     * Jedno kliknięcie z propozycji: w jednej transakcji, pod blokadą wiersza pisma, ponownie liczy dopasowanie
     * i zapisuje status "Wysłany", datę nadania (data maila w Europe/Warsaw) oraz powiązanie z mailem. Idempotentne.
     */
    async confirmSent(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        const { letterId } = CorrespondenceValidator.confirmRequest(body);
        const readable = await this.deps.readableMailboxIds(user);
        await this.deps.scope.assertLetterInScope(letterId, scope);
        return this.deps.transaction(async (conn) => {
            const { repo } = this.deps;
            const letter = await repo.lockLetter(conn, letterId);
            if (!letter || !letter.IsOur) throw new CorrespondenceError('Nie znaleziono naszego pisma.', 404);
            const location = await repo.visibleOutLocation(conn, id, readable);
            if (!location) throw new CorrespondenceError('Ta wiadomość nie leży w Wysłanych czytelnej skrzynki projektu.', 409);
            if (/anul|cancel/i.test(letter.Status)) throw new CorrespondenceError('Pismo jest anulowane.', 409);
            if (letter.IncomingMailId === id && letter.Status === 'Wysłany') return { id, letterId, status: 'Wysłany', alreadyConfirmed: true };
            if (!location.projectDbId || letter.ProjectId !== location.projectDbId) throw new CorrespondenceError('Pismo należy do innego projektu niż skrzynka.', 409);
            const mail = await repo.mailForMatch(id, conn);
            if (!mail) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
            const day = warsawDay(new Date(mail.date));
            const candidates = await repo.sentCandidates(location.projectDbId, day, conn);
            const match = this.matchOne({ ...mail, messageId: '', from: '', inReplyTo: null, caseId: null, cc: mail.cc } as MessageRow, candidates);
            if (match.letterId !== letterId || !['HIGH', 'LOW'].includes(match.level))
                throw new CorrespondenceError(`Dopasowanie pisma do maila nie jest już jednoznaczne (${match.reasons.join(' ')}). Odśwież widok.`, 409);
            await repo.markLetterSent(conn, letterId, id, day, user!.enviId);
            return { id, letterId, status: 'Wysłany', registrationDate: day, alreadyConfirmed: false };
        });
    }
    static confirmSent(user: UserData | undefined, scope: ProjectScope | undefined, id: number, body: unknown) {
        return this.shared.confirmSent(user, scope, id, body);
    }

    // ---- trasy pism przyjmujące incomingMailId

    /**
     * Pismo można powiązać z mailem, który ma położenia na serwerze, tylko gdy wołający czyta któreś z nich.
     * Mail bez położeń (stare koperty skilla) nie podlega kontroli. Brak zmiany powiązania też.
     */
    async assertMailLinkAllowed(user: UserData | undefined, mailId: unknown, currentMailId?: number | null): Promise<void> {
        if (mailId === undefined || mailId === null || mailId === '') return;
        const id = CorrespondenceValidator.positiveInt(mailId, 'incomingMailId');
        if (currentMailId === id) return;
        const { repo } = this.deps;
        if (!(await repo.mailHasLocations(id))) return;
        if (user?.systemEmail === AGENT_SYSTEM_EMAIL && !user.isPersonAgent) return;
        if (!(await repo.mailReadable(id, await this.deps.readableMailboxIds(user)))) throw new CorrespondenceError('Brak uprawnień do tej wiadomości.', 403);
    }
    static assertMailLinkAllowed(user: UserData | undefined, mailId: unknown, currentMailId?: number | null) {
        return this.shared.assertMailLinkAllowed(user, mailId, currentMailId);
    }

    /** Jak wyżej dla edycji istniejącego pisma: porównuje z powiązaniem zapisanym w bazie. */
    async assertLetterMailLinkAllowed(user: UserData | undefined, letterId: number, mailId: unknown): Promise<void> {
        if (mailId === undefined || mailId === null || mailId === '') return;
        return this.assertMailLinkAllowed(user, mailId, await this.deps.repo.letterIncomingMailId(letterId));
    }
    static assertLetterMailLinkAllowed(user: UserData | undefined, letterId: number, mailId: unknown) {
        return this.shared.assertLetterMailLinkAllowed(user, letterId, mailId);
    }

    /** Czy wołający czyta choć jedno położenie maila (POST /incomingMail przy duplikacie): false = bez koperty. */
    async canReadMail(user: UserData | undefined, mailId: number): Promise<boolean> {
        const { repo } = this.deps;
        if (!(await repo.mailHasLocations(mailId))) return true;
        if (user?.systemEmail === AGENT_SYSTEM_EMAIL && !user.isPersonAgent) return true;
        return repo.mailReadable(mailId, await this.deps.readableMailboxIds(user));
    }
    static canReadMail(user: UserData | undefined, mailId: number) {
        return this.shared.canReadMail(user, mailId);
    }
}
