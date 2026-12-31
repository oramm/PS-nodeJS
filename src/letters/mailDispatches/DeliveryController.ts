import { randomUUID } from 'crypto';
import ProjectAssignmentRepository from '../../persons/projectAssignments/ProjectAssignmentRepository';
import SbAccessRepository from '../../sbAccess/SbAccessRepository';
import Setup from '../../setup/Setup';
import { PROJECT_SCOPED_ROLES, roleReachesRoute } from '../../setup/Sessions/projectScopedPolicy';
import ToolsDb from '../../tools/ToolsDb';
import { SystemRoleName } from '../../types/sessionTypes';
import { withMutableLetter } from '../LetterDispatchGuard';
import LetterDispatchRepository from '../LetterDispatchRepository';
import MailboxMessageRepository, { lockName } from '../incomingMails/MailboxMessageRepository';
import MailSyncController from '../incomingMails/MailSyncController';
import { warsawDay } from '../incomingMails/matchSentLetter';
import { compose, sha256 } from './dispatchComposer';
import { Box, decisionNote, Dispatch, sameReplySource } from './dispatchDraft';
import { checkSize, conflict, DispatchError, effects, Event, pendingCopyBlocksReturn, ready, stalled, STALLED_MINUTES, transition, unavailable } from './dispatchRules';
import ImapSentAppender, { CopyMismatch } from './ImapSentAppender';
import MailDispatchController, { Actor, Context } from './MailDispatchController';
import { Conn } from './MailDispatchRepository';
import Validator from './MailDispatchValidator';
import { unsigned, UNSIGNED_MESSAGE, unsignedNote, wasUnsigned } from './signedLetter';
import SmtpDispatchGateway, { finalEnvelope } from './SmtpDispatchGateway';
import { Outcome } from './smtpOutcome';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const report = (d: Dispatch, result: string) => console.error('[MailDispatch]', d.id, d.messageId, result, d.rejectedRecipients?.length ?? 0);
const unknown: Outcome = { result: 'UNKNOWN', accepted: [], rejected: [], response: '' };
const evidence = (outcome: Outcome) => ({
    SmtpResponse: outcome.response, AcceptedRecipients: JSON.stringify(outcome.accepted), RejectedRecipients: JSON.stringify(outcome.rejected),
});
const acceptedButUnsaved = 'Serwer przyjął wiadomość, ale zapis wyniku w PS nie powiódł się. Sprawdź historię próby.';
const sourceWarning = 'Pismo źródłowe zmieniło się lub jest poza zakresem skrzynki. PS nie oznaczył odpowiedzi jako wysłanej.';
const sourceNote = (id: number, number?: string) => `Pismo źródłowe nr ${number || 'nieznany'} (Id ${id}).`;

// Limit biegnie od wejścia do obsługi, również przy osobnym ponowieniu APPEND.
const JOB_MS = 10 * 60_000;
const MAX_WAIT_MS = 60 * 60_000;
type Job = { signal: AbortSignal; stage: 'PREPARE' | 'SMTP' | 'COPY' | 'RETRY_WAIT' };
let tail = Promise.resolve();
function enqueue(work: (job: Job) => Promise<void>, onTimeout: (stage: Job['stage']) => Promise<void>) {
    const controller = new AbortController();
    const job: Job = { signal: controller.signal, stage: 'PREPARE' };
    const result = tail.then(async () => {
        let timer: NodeJS.Timeout;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(controller.signal.reason);
            }, JOB_MS);
        });
        try { await Promise.race([work(job), timeout]); }
        finally { clearTimeout(timer!); }
    });
    // Nawet zapis błędu do bazy nie może zatrzymać kolejnego zadania.
    tail = result.catch(() => undefined);
    return result.catch(error => {
        if (!job.signal.aborted) throw error;
        return onTimeout(job.stage);
    });
}

export default class DeliveryController extends MailDispatchController {
    private readonly letters = new LetterDispatchRepository();

    private async locked(c: Conn, d: Dispatch) {
        const [current] = await this.repository.find({ id: d.id }, c, true);
        if (!current) throw conflict();
        return current;
    }
    private async sendAccess(actor: Actor, d: Dispatch, ctx: Context, c: Conn) {
        const { now } = await this.writeAccess(actor, d, ctx, c, '/mailDispatches/' + d.id + '/send');
        const { letter, incoming } = now;
        if (d.letterId) {
            if (letter?.incomingMailId) throw new DispatchError('Pismo ma już powiązaną wiadomość. Sprawdź kopertę przed wysyłką.', 409);
            if (!letter?.isOur || letter.status !== Setup.OurLetterStatus.APPROVED || letter.folder !== ctx.letter?.folder ||
                letter.document !== ctx.letter?.document || (d.repliesToLetterId && (!letter.number || letter.number.length > 40))) throw new DispatchError('Wymagane zatwierdzone pismo i aktualne pliki.', 409);
        }
        if (d.repliesToLetterId && (!incoming || incoming.isOur)) throw conflict();
        return now;
    }

    private async claim(d: Dispatch, actor: Actor, ctx: Context, consent: string | null, signal?: AbortSignal) {
        return withMutableLetter(d.letterId, lock => ToolsDb.transaction<{ claimed: Dispatch; incoming: Context['incoming'] }>(async c => {
            const { incoming } = await this.sendAccess(actor, d, ctx, c);
            const current = await this.locked(c, d);
            // Po ewentualnym czekaniu na blokadę. Od CLAIM wysyłka jest niezależna od połączenia HTTP.
            signal?.throwIfAborted();
            Validator.active(current);
            const next = transition(current, 'CLAIM', d.attempt);
            if (!next || d.version !== current.version) throw conflict();
            const now = new Date();
            const claimed = {
                ...d, ...next, version: d.version + 1, claimedBy: actor.user.enviId, claimedAt: now,
                messageId: d.messageId ?? '<ps-' + randomUUID() + '@envi.com.pl>', dateHeader: d.dateHeader ?? now, smtpStartedAt: null
            };
            // Po zmianie zakresu skrzynki numer może już nie być dostępny przy rozstrzygnięciu.
            const note = [d.repliesToLetterId && sourceNote(d.repliesToLetterId, incoming?.number), consent].filter(Boolean).join('\n') || null;
            const affected = await this.repository.change(c, d, next, {
                ClaimedBy: claimed.claimedBy, ClaimedAt: now, SmtpStartedAt: null, MessageId: claimed.messageId, DateHeader: claimed.dateHeader,
                FromName: d.fromName, Footer: d.footer, RawSha256: d.rawSha256, RawSize: d.rawSize,
                SmtpResponse: null, AcceptedRecipients: null, RejectedRecipients: null, LastError: null, ResolvedBy: null,
                ResolutionNote: note,
                // Podpisany PDF mógł zastąpić plik dopiero przy tym odczycie.
                Attachments: JSON.stringify(d.attachments),
            });
            if (affected !== 1) throw conflict();
            await this.repository.beginAttempt(c, claimed, !!d.messageId, consent);
            return { claimed, incoming };
        }, lock, 'start'));
    }

    async send(actor: Actor, id: unknown, body: any, signal?: AbortSignal) {
        const { d, ctx, signatures } = await this.load(actor, id);
        Validator.version(d, body?.version);
        if (ctx.unavailable?.length) throw unavailable();
        finalEnvelope(d);
        ready(d, await this.warning(d, ctx));
        const missing = d.letterId ? unsigned(d.attachments, signatures) : null;
        if (missing && body.unsignedConfirmed !== missing) throw new DispatchError(UNSIGNED_MESSAGE[missing], 409);
        for (const p of d.attachments) if (p.kind === 'DRIVE') await this.current(p, ctx);
        const { claimed, incoming } = await this.claim(d, actor, ctx, missing && unsignedNote(missing, actor.user.userName), signal);
        // Po wyjściu z żądania HTTP także odczyt skrzynek ponownie sprawdza aktualny dostęp.
        const background = actor.fidman ? { ...actor, fidman: { ...actor.fidman, readable: undefined } } : actor;
        setImmediate(() => void this.deliver(claimed, background, { ...ctx, incoming }).catch(() => report(claimed, 'BACKGROUND_ERROR')));
        return { state: claimed.state, attempt: claimed.attempt, version: claimed.version };
    }

    private async prepare(d: Dispatch, ctx: Context, signal: AbortSignal) {
        if (d.rawSha256) {
            const saved = await this.repository.raw(d.messageId!);
            if (sha256(saved) !== d.rawSha256) throw conflict();
            checkSize(saved.length);
            return saved;
        }
        const files = [];
        for (const p of d.attachments) {
            signal.throwIfAborted();
            files.push(await this.content(p, ctx, signal, d.id));
        }
        signal.throwIfAborted();
        const raw = await compose(d, d.messageId!, d.dateHeader!, files);
        signal.throwIfAborted();
        d.rawSha256 = sha256(raw);
        d.rawSize = raw.length;
        await ToolsDb.transaction(async c => {
            if (await this.repository.storeRaw(c, d, raw, d.rawSha256!) !== 1) throw conflict();
            await this.repository.attempt(d, { RawSha256: d.rawSha256 }, c);
        });
        return raw;
    }

    deliver(d: Dispatch, actor: Actor, ctx: Context) {
        // Przegląd zawieszonych działa też w osobnym procesie. Odnawiamy tylko czekającą próbę.
        const expires = Date.now() + MAX_WAIT_MS;
        const timer = setInterval(() => {
            if (Date.now() >= expires) return clearInterval(timer);
            void this.repository.refreshClaim(d).catch(() => report(d, 'CLAIM_REFRESH_ERROR'));
        }, STALLED_MINUTES * 60_000 / 3);
        return enqueue(async job => {
            clearInterval(timer);
            if (Date.now() >= expires) {
                await this.finish(d, ctx, 'PRE_FAILURE', { LastError: 'Przekroczono 60 minut oczekiwania na wysyłkę.' });
                return;
            }
            if (await this.repository.refreshClaim(d) !== 1) return;
            job.signal.throwIfAborted();
            await this.deliverNow(d, actor, ctx, job);
        }, async stage => {
            report(d, 'TIMEOUT_' + stage);
            if (stage === 'PREPARE')
                await this.finish(d, ctx, 'PRE_FAILURE', { LastError: 'Przekroczono limit 10 minut na przygotowanie wiadomości.' });
            if (stage === 'COPY') await this.repository.copyFailure(d, false);
        });
    }

    private async deliverNow(d: Dispatch, actor: Actor, ctx: Context, job: Job) {
        const { signal } = job;
        const atClaim = ctx;
        let raw: Buffer;
        try {
            raw = await this.prepare(d, ctx, signal);
            signal.throwIfAborted();
            ctx = await this.access(actor, d);
            ready(d, await this.warning(d, ctx));
            for (const p of d.attachments) if (p.kind === 'DRIVE') await this.current(p, ctx);
            finalEnvelope(d);
        } catch (e) {
            if (signal.aborted) return;
            const error = e instanceof DispatchError ? e.message : 'Nie udało się przygotować wiadomości.';
            await this.finish(d, atClaim, 'PRE_FAILURE', { LastError: error });
            return;
        }

        // Po utracie odpowiedzi COMMIT nie wysyłamy. Przegląd zawieszonych sprawdzi SmtpStartedAt.
        signal.throwIfAborted();
        let checked = false, owns: boolean;
        try {
            owns = await ToolsDb.transaction<boolean>(async c => {
                signal.throwIfAborted();
                ctx = await this.sendAccess(actor, d, ctx, c);
                checked = true;
                signal.throwIfAborted();
                if (await this.repository.startSmtp(c, d) !== 1) return false;
                await this.repository.attempt(d, { SmtpStartedAt: new Date(), RawSha256: d.rawSha256 }, c);
                signal.throwIfAborted();
                return true;
            });
        } catch (error) {
            if (checked) throw error;
            if (!signal.aborted) await this.finish(d, atClaim, 'PRE_FAILURE', {
                LastError: 'Nie udało się potwierdzić dostępu do wysyłki lub powiązań. Sprawdź szkic i uprawnienia.',
            });
            return;
        }
        if (!owns || signal.aborted) return;
        job.stage = 'SMTP';
        const outcome = await SmtpDispatchGateway.send(ctx.box, d, raw).catch(() => unknown);
        const sentAt = new Date();
        const fields = evidence(outcome);
        const copy = effects(outcome.result).copy;
        // Zachowaj dowód niezależnie od transakcji pisma. Późny wynik nie zmienia decyzji człowieka.
        const history = { ...fields, Outcome: outcome.result, FinishedAt: sentAt };
        const saved = await this.repository.attempt(d, history).then(() => true, () => {
            report(d, 'HISTORY_ERROR');
            return false;
        });
        if (signal.aborted) return;
        const proof = { ...fields, CopyState: 'PENDING', LastError: acceptedButUnsaved };
        if (copy) await this.repository.evidence(d, proof).catch(() => report(d, 'EVIDENCE_ERROR'));
        for (const delay of [0, 1000, 5000, 20000]) {
            if (delay) await wait(delay);
            if (signal.aborted) return;
            try {
                await this.finish(d, atClaim, outcome.result, { ...fields, LastError: null }, sentAt, undefined, false, saved ? undefined : history);
                break;
            } catch {
                if (delay === 20000) {
                    report(d, 'RESULT_ERROR');
                    if (copy) await this.repository.evidence(d, proof).catch(() => report(d, 'EVIDENCE_ERROR'));
                }
            }
        }
        if (copy && !signal.aborted) {
            job.stage = 'COPY';
            await this.copyRetries(d, actor, raw, job);
        }
    }

    private async finish(d: Dispatch, { box, incoming }: Context, event: Event, fields: object, at = new Date(),
        manual?: { person: number; note: string | null; confirmed?: boolean }, recovery = false, missingHistory?: object) {
        await ToolsDb.transaction(async c => {
            const letter = d.letterId ? await this.repository.letter(d.letterId, box, null, c) : undefined;
            const current = await this.locked(c, d);
            if (recovery && stalled(current, Date.now()) !== event) return;
            if (recovery) {
                fields = { LastError: current.lastError ?? `Próba przekroczyła ${STALLED_MINUTES} minut.` };
                if (event === 'UNKNOWN') {
                    const proof = await this.repository.outcome(c, current);
                    if (proof?.Outcome === 'PARTIAL') event = 'PARTIAL';
                    if (proof?.Outcome === 'ACCEPTED' || proof?.Outcome === 'PARTIAL') {
                        fields = {
                            LastError: acceptedButUnsaved, SmtpResponse: proof.SmtpResponse,
                            AcceptedRecipients: proof.AcceptedRecipients, RejectedRecipients: proof.RejectedRecipients,
                            ...(current.copyState === 'NONE' ? { CopyState: 'PENDING' } : {})
                        };
                    }
                }
            }
            const proof = manual && current.clarifyReason === 'UNKNOWN' ? await this.repository.outcome(c, current) : undefined;
            const snapshot = proof?.Outcome === 'PARTIAL' ? { ...current, clarifyReason: 'PARTIAL' as const } : current;
            const next = transition(snapshot, event, d.attempt, manual?.confirmed);
            if (manual && pendingCopyBlocksReturn(snapshot, event))
                throw new DispatchError('Do szkicu możesz wrócić, gdy PS zapisze kopię w Wysłanych lub zgłosi błąd kończący próby zapisu.', 409);
            const duplicateRisk = snapshot.state === 'TO_CLARIFY' && snapshot.clarifyReason !== 'REJECTED'
                && (event === 'BACK_TO_DRAFT' || event === 'RESEND');
            if (manual && duplicateRisk && !manual.confirmed)
                throw new DispatchError('Wiadomość mogła już dotrzeć do adresatów. Potwierdź ryzyko ponownej wysyłki.', 409);
            if (manual && (!next || current.version !== d.version || (event === 'RESEND' && current.copyState !== 'NONE'))) throw conflict();
            if (!next) return;
            if (proof?.Outcome === 'ACCEPTED' && event === 'RESEND') throw conflict();
            const effect = effects(event);
            const editor = manual?.person ?? current.claimedBy;
            const sourceId = current.repliesToLetterId;
            const source = sourceId && incoming ? await this.repository.letter(sourceId, box, null, c) : undefined;
            // Szkic znów wymaga dostępnego źródła. Odłącz tylko niedostępne powiązanie.
            const stale = sourceId && (next.state === 'DRAFT' ? !source || source.isOur
                : !sameReplySource(incoming, source, current.claimedAt));
            const original = current.resolutionNote ?? (sourceId && (stale || event === 'BACK_TO_DRAFT')
                ? sourceNote(sourceId, incoming?.number) : null);
            const note = [original, manual?.note, duplicateRisk && 'Potwierdzono ryzyko ponownej wysyłki.', stale && sourceWarning].filter(Boolean).join('\n') || null;
            const patch = {
                ...fields,
                // Zachowaj dostępne powiązanie w historii SENT. Nie zamykaj zmienionego źródła przy późniejszej decyzji.
                ...(stale && (!source || source.isOur || next.state === 'TO_CLARIFY') ? { RepliesToLetterId: null } : {}),
                ...(proof?.Outcome === 'PARTIAL' && event === 'CONFIRM_SENT' ? {
                    SmtpResponse: proof.SmtpResponse, AcceptedRecipients: proof.AcceptedRecipients, RejectedRecipients: proof.RejectedRecipients,
                } : {}),
                // Kopia dotyczy poprzedniej próby. Po jej potwierdzeniu bajtów MIME nie ma już w PS.
                ...(snapshot.clarifyReason === 'PARTIAL' && next.state === 'DRAFT' ? {
                    MessageId: null, DateHeader: null, RawSha256: null, RawSize: null, IncomingMailId: null,
                    CopyState: 'NONE', CopyAttempts: 0, CopyError: null, SentFolder: null, SentUidValidity: null, SentUid: null,
                    SmtpResponse: null, AcceptedRecipients: null, RejectedRecipients: null,
                } : {}),
                ...(next.state === 'DRAFT' ? { SmtpStartedAt: null, ClaimedAt: null } : {}),
                ...(effect.closeLetter ? { SentAt: at } : {}),
                ...(effect.copy && current.copyState === 'NONE' ? { CopyState: 'PENDING' } : {}),
                ...(manual ? { ResolvedBy: manual.person } : {}),
                ...(manual || stale ? { ResolutionNote: note } : {}),
            };
            if (await this.repository.change(c, current, next, patch) !== 1) throw conflict();
            if (missingHistory) await this.repository.attempt(d, missingHistory, c);
            if (manual || stale) await this.repository.attempt(d, {
                ResolutionNote: note,
                ...(manual ? { ResolvedBy: editor, Resolution: event, ResolvedAt: new Date() } : {}),
            }, c);
            if (event === 'PRE_FAILURE') await this.repository.attempt(d, { Outcome: event, FinishedAt: new Date() }, c);
            if (!effect.closeLetter || !d.letterId) return;
            if (!letter?.isOur || !editor) throw conflict();
            const comment = `Zlecenie ${d.id}, ${d.messageId}, ${box.address}, adresatów ${d.to.length + d.cc.length}` +
                (wasUnsigned(current.resolutionNote) ? `. ${wasUnsigned(current.resolutionNote)}` : '');
            await this.letters.markSent(c, d.letterId, current.incomingMailId, warsawDay(at), editor, comment);
            if (sourceId && !stale) await this.letters.markReplied(c, sourceId, letter.number);
        });
    }

    async resolve(actor: Actor, id: unknown, body: unknown) {
        const { d, ctx } = await this.load(actor, id);
        const r = Validator.resolve(body);
        Validator.version(d, r.version, false);
        if (d.state !== 'TO_CLARIFY') throw conflict();
        await this.finish(d, ctx, r.event, { LastError: null }, r.sentAt ?? new Date(), { person: actor.user.enviId, note: r.note, confirmed: r.confirmed });
        if (r.event === 'CONFIRM_SENT' && d.copyState === 'NONE')
            setImmediate(() => void this.copyRetries(d, actor).catch(() => report(d, 'COPY_ERROR')));
        return this.withHistory(actor, d.id);
    }

    private async recover(d: Dispatch, ctx: Context) {
        const event = stalled(d, Date.now());
        if (!event) return false;
        await this.finish(d, ctx, event, {}, new Date(), undefined, true);
        return true;
    }
    async details(actor: Actor, id: unknown) {
        const { d, ctx } = await this.load(actor, id);
        await this.recover(d, ctx);
        return this.withHistory(actor, d.id);
    }

    private async withHistory(actor: Actor, id: number) {
        const dto = await this.get(actor, id);
        const attempts = await this.repository.history(id);
        return { ...dto, attempts: attempts.map(a => ({ ...a, resolutionNote: decisionNote(a.resolutionNote) })) };
    }

    async retryCopy(actor: Actor, id: unknown) {
        const { d } = await this.load(actor, id);
        if (d.copyState !== 'PENDING') throw conflict();
        setImmediate(() => void this.copyRetries(d, actor).catch(() => report(d, 'COPY_ERROR')));
        return { copyState: d.copyState };
    }

    copyRetries(d: Dispatch, actor: Actor, raw?: Buffer, job?: Job) {
        // Z buforem wywołuje nas deliverNow, które już zajmuje miejsce w kolejce.
        if (job) return this.copyNow(d, actor, job, raw);
        return enqueue(task => this.copyNow(d, actor, task, raw), async stage => {
            if (stage === 'COPY') await this.repository.copyFailure(d, false);
        });
    }

    private async copyNow(d: Dispatch, actor: Actor, job: Job, raw?: Buffer) {
        const { signal } = job;
        for (const delay of [0, 5000, 30000]) {
            if (delay) await wait(delay);
            if (signal.aborted) return;
            job.stage = 'COPY';
            try {
                const [current] = await this.repository.find({ id: d.id });
                if (!current || current.attempt !== d.attempt || current.copyState !== 'PENDING') return;
                const { box } = await this.access(actor, current);
                if (!signal.aborted) await this.copyOnce(current, box, signal, raw);
                return;
            } catch (e) {
                if (signal.aborted) return;
                // Limit w trakcie zapisu błędu lub przerwy nie jest kolejną próbą.
                job.stage = 'RETRY_WAIT';
                await this.repository.copyFailure(d, e instanceof CopyMismatch).catch(() => report(d, 'COPY_ERROR'));
                if (e instanceof CopyMismatch) return;
            }
        }
    }

    private async copyOnce(d: Dispatch, box: Box, signal: AbortSignal, raw?: Buffer) {
        const appender = await ImapSentAppender.connect(box);
        try {
            const folder = await appender.reader.sentFolderPath();
            const lock = await new MailboxMessageRepository().tryLock(lockName(box.id, folder));
            if (!lock) throw conflict();
            try {
                const [current] = await this.repository.find({ id: d.id }, lock.conn);
                if (current?.attempt !== d.attempt || current.copyState !== 'PENDING') return;
                const { uidValidity } = await appender.reader.openReadOnly(folder);
                const bytes = raw ?? await this.repository.raw(d.messageId!, lock.conn);
                signal.throwIfAborted();
                const uid = await appender.ensure(folder, d.messageId!, d.rawSha256!, bytes, signal);
                signal.throwIfAborted();
                const ctx = { gateway: appender.reader, mailbox: box, folder, uidValidity, direction: 'OUT' as const, conn: lock.conn };
                await new MailSyncController().recordOwnSentCopy(ctx, uid, d.messageId!, async (conn, mailId) => {
                    if (!await this.repository.confirmCopy(conn, d, folder, uidValidity, uid, mailId)) throw new CopyMismatch();
                });
            } finally { await lock.release(); }
        } finally { await appender.reader.logout(); }
    }

    async retryCopies(ids: number[], deadline: number) {
        for (const row of await this.repository.pending(ids)) {
            if (Date.now() >= deadline) break;
            try {
                const account = await new SbAccessRepository().getPersonAccount(row.person);
                const role = account?.systemRoleName as SystemRoleName;
                if (!account?.isActive || !roleReachesRoute(role, 'POST', '/mailDispatches/' + row.id + '/copy')) continue;
                const user = { enviId: row.person, systemRoleName: role, systemEmail: account.systemEmail } as Actor['user'];
                const scope = PROJECT_SCOPED_ROLES.includes(role) ?
                    { projectOurIds: await ProjectAssignmentRepository.getDataScopeProjectOurIds(row.person) } : undefined;
                const actor = { user, scope };
                const { d, ctx } = await this.load(actor, row.id);
                await this.recover(d, ctx);
                if (d.copyState === 'PENDING') await this.copyRetries(d, actor);
            } catch { console.error('[MailDispatch]', row.id, 'RETRY_ERROR'); }
        }
    }
}
