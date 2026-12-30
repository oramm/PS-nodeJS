import addressparser from 'nodemailer/lib/addressparser';
import { canReadConfidential } from '../../mailboxes/mailboxAccessPolicy';
import MailboxController from '../../mailboxes/MailboxController';
import ProjectAssignmentRepository from '../../persons/projectAssignments/ProjectAssignmentRepository';
import { SystemRoleName, UserData } from '../../types/sessionTypes';
import CorrespondenceController from '../incomingMails/CorrespondenceController';
import { mailboxContacts, mergeAddresses } from '../mailDispatches/addressBook';
import DeliveryController from '../mailDispatches/DeliveryController';
import { key, Pin } from '../mailDispatches/dispatchDraft';
import { DispatchError, dispatchMailboxIds, unavailable } from '../mailDispatches/dispatchRules';
import { replyRecipients } from '../mailDispatches/dispatchSource';
import type { Actor } from '../mailDispatches/MailDispatchController';
import MailboxMessageRepository from '../incomingMails/MailboxMessageRepository';
import { dataScopeProjectOurIds } from '../../persons/projectAssignments/projectMembership';
import Repo from './FidmanMailRepository';
import type { Identity, Input } from './FidmanMailValidator';
import { mailHtml } from './mailHtml';
import { slots } from './slots';

const delivery = new DeliveryController();
const acquireSync = slots(2);
const refreshing = new Map<number, Promise<{ syncedAt: string | null; ok: boolean }>>();
async function refresh(controller: CorrespondenceController, user: UserData, mailboxId: number) {
    const running = refreshing.get(mailboxId);
    if (running) return running;
    // Wpis do mapy obejmuje także oczekiwanie na miejsce dla nowej skrzynki.
    const job = acquireSync()
        .then(async (release) => {
            if (!release) throw new DispatchError('UNAVAILABLE', 503);
            try {
                return await controller.sync(user, { mailboxIds: [mailboxId] });
            } finally {
                release();
            }
        })
        .then((report) => {
            const box = report.mailboxes.find((item) => item.id === mailboxId);
            return {
                syncedAt: box?.lastSuccessAt ? new Date(box.lastSuccessAt).toISOString() : null,
                ok: !!box?.lastSuccessAt && !box.busy && !box.error && !report.remaining,
            };
        })
        .finally(() => refreshing.delete(mailboxId));
    refreshing.set(mailboxId, job);
    return job;
}
const denied = () => new DispatchError('FORBIDDEN', 403);
const parse = (s?: string | null) => addressparser(s ?? '', { flatten: true });
function file(pin: Pin & { unavailable?: boolean }) {
    return {
        key: key(pin),
        name: pin.kind === 'DRIVE' ? pin.name : pin.filename,
        contentType: pin.kind === 'DRIVE' ? pin.mimeType : pin.contentType,
        size: pin.size,
        version: pin.kind === 'DRIVE' ? pin.version : null,
        unavailable: !!pin.unavailable,
    };
}
function privacyLabel(user: UserData, marked?: number | boolean) {
    return marked && canReadConfidential(user.systemRoleName) ? { confidential: true as const } : {};
}

function draft(user: UserData, d: Awaited<ReturnType<DeliveryController['get']>>) {
    return {
        id: d.id,
        ...privacyLabel(user, d.confidential),
        version: d.version,
        state: d.state,
        clarifyReason: d.clarifyReason,
        copyState: d.copyState,
        kind: d.kind,
        sourceMailId: d.sourceMailId,
        subject: d.subject,
        bodyText: d.bodyText,
        footer: d.footer,
        to: d.to,
        cc: d.cc,
        attachments: d.attachments.map(file),
        estimatedSize: d.estimatedSize,
        warnings: d.warnings,
        preparationFailed: d.state === 'DRAFT' && !!d.lastError,
    };
}

export async function context({ personId, contractId, fidmanContractId }: Identity) {
    const pair = { personId, contractId, fidmanContractId };
    const account = await Repo.account(personId);
    if (
        !account ||
        !(canReadConfidential(account.systemRoleName) || account.systemRoleName === SystemRoleName.ENVI_COOPERATOR)
    )
        throw denied();
    const user = { enviId: personId, ...account } as UserData;
    const target = await Repo.target(pair);
    if (!target) throw unavailable();
    const edges = await ProjectAssignmentRepository.findMembership({ personId });
    const scope = canReadConfidential(account.systemRoleName)
        ? undefined
        : { projectOurIds: dataScopeProjectOurIds(edges, personId) };
    if (scope && !scope.projectOurIds.includes(target.projectOurId)) throw denied();
    const { mailboxId, address } = target;
    if (!mailboxId || !address) throw new DispatchError('NO_MAILBOX', 404);
    const readable = await MailboxController.readableForActiveAccount(personId, account.systemRoleName, edges);
    if (!readable.some((box) => box.id === mailboxId)) throw denied();
    const actor: Actor = {
        user,
        scope,
        fidman: {
            contractId,
            mailboxId,
            readable,
            recheck: async (conn) => {
                const current = await Repo.account(personId, conn);
                const box = await Repo.target(pair, conn);
                if (
                    current?.systemRoleName !== account.systemRoleName ||
                    box?.mailboxId !== mailboxId ||
                    box.projectOurId !== target.projectOurId
                )
                    throw unavailable();
            },
        },
    };
    return {
        actor,
        user,
        scope,
        mailboxId,
        address,
        readable,
        project: target.project,
        repo: new Repo(user, mailboxId, target.projectOurId),
        canSend: dispatchMailboxIds().has(String(mailboxId)),
    };
}

export default class FidmanMailController {
    static async execute(op: string, q: Input, releaseAccess?: () => void, signal?: AbortSignal) {
        const { actor, user, scope, repo, mailboxId, address, readable, canSend } = await context(q);
        signal?.throwIfAborted();
        const { contractId, draftId, version, messageId } = q;
        const correspondence = CorrespondenceController.forReadableMailbox(mailboxId, user);
        const search = q.searchText?.trim() ?? '';
        const members = async (id: number) => {
            const found = await repo.members(id);
            if (!found.length) throw unavailable();
            return found;
        };
        switch (op) {
            case 'refresh':
                // Każda osoba przechodzi context. Na wspólny wynik czeka już bez miejsca w kolejce operacji.
                releaseAccess?.();
                return refresh(correspondence, user, mailboxId);
            case 'state': {
                const unread = await repo.unread();
                const [status] = await new MailboxMessageRepository().statuses([mailboxId]);
                const sum = (id: number | null) =>
                    unread.reduce((n, r) => n + (r.contractId === id ? Number(r.unread) : 0), 0);
                return {
                    address,
                    canSend,
                    syncedAt: status?.lastSuccessAt ? new Date(status.lastSuccessAt).toISOString() : null,
                    unread: { contract: sum(contractId), general: sum(null) },
                    contracts: await repo.contracts(),
                };
            }
            case 'threads': {
                const page = q.page ?? 1;
                const sent = q.view === 'sent';
                const rows = await repo.page(q.view === 'general' ? null : contractId, search, page, sent);
                if (!sent) await repo.visit();
                return {
                    page,
                    hasMore: Number(rows[0]?.total ?? 0) > page * 50,
                    threads: rows.map((r) => ({
                        messageId: r.id,
                        ...privacyLabel(user, r.confidential),
                        subject: r.subject,
                        from: r.from,
                        to: r.to,
                        date: r.date,
                        preview: r.preview,
                        direction: r.direction,
                        count: Number(r.count),
                        unread: Number(r.unread),
                        hasAttachments: !!r.hasAttachments,
                    })),
                };
            }
            case 'thread': {
                const group = await members(messageId);
                const { messages } = await correspondence.thread(user, scope, messageId, mailboxId);
                const visible = messages.filter((m) => group.some((row) => row.id === m.id));
                if (!visible.some((m) => m.id === messageId)) throw unavailable();
                const last = visible[visible.length - 1];
                const header = await repo.replyHeader(last.id);
                if (!header) throw unavailable();
                let reply = null;
                if (canSend && last.replyFrom) {
                    const own = readable.map((box) => box.address);
                    try {
                        const { to, cc } = replyRecipients(
                            address,
                            {
                                from: parse(last.from),
                                to: parse(last.to),
                                cc: parse(last.cc),
                                replyTo: parse(header.replyTo),
                            },
                            'REPLY_ALL',
                            [],
                            own,
                        );
                        reply = { sourceMailId: last.id, to, cc };
                    } catch (e) {
                        if (!(e instanceof DispatchError)) throw e;
                        reply = { sourceMailId: last.id, to: [], cc: [] };
                    }
                }
                return {
                    contractId: group[0].contractId,
                    ...privacyLabel(user, last.confidential),
                    reply,
                    messages: visible.map((m) => ({
                        id: m.id,
                        from: m.from,
                        to: m.to,
                        cc: m.cc,
                        date: m.date,
                        subject: m.subject,
                        direction: m.locations.some((l) => !l.deletedAt && l.direction === 'OUT') ? 'OUT' : 'IN',
                        body: m.body,
                        html: mailHtml(m.html),
                        attachments: m.attachments,
                    })),
                };
            }
            case 'read': {
                await repo.read((await members(messageId)).map((r) => r.id));
                return { read: true };
            }
            case 'assign': {
                await members(messageId);
                if (!(await repo.contracts()).some((c) => c.id === q.targetContractId)) throw unavailable();
                await repo.assign(messageId, q.targetContractId);
                return { contractId: q.targetContractId };
            }
            case 'attachment': {
                await members(messageId);
                try {
                    return await correspondence.openAttachment(user, messageId, q.part);
                } catch (e: any) {
                    if (e.status === 400) throw unavailable();
                    throw e;
                }
            }
            case 'addresses': {
                const mails = await mailboxContacts([mailboxId], undefined, true);
                const matches = mergeAddresses({ persons: [], entities: [], mails }).filter(
                    (a) =>
                        a.address !== address.toLowerCase() &&
                        (a.name + ' ' + a.address).toLowerCase().includes(search.toLowerCase()),
                );
                return {
                    addresses: matches
                        .sort((a, b) => b.boxes[mailboxId] - a.boxes[mailboxId])
                        .slice(0, 30)
                        .map(({ name, address }) => ({ name, address })),
                };
            }
            case 'drafts': {
                const rows = canSend ? await delivery.list(actor, {}) : [];
                return {
                    drafts: rows
                        .filter((d) => d.state !== 'SENT')
                        .map(({ id, version, subject, to, state, clarifyReason, updatedAt, confidential }) => ({
                            id,
                            ...privacyLabel(user, confidential),
                            updatedAt,
                            version,
                            subject,
                            to,
                            state,
                            clarifyReason,
                        })),
                };
            }
            case 'draft/create':
                if (q.sourceMailId) await members(q.sourceMailId);
                return draft(
                    user,
                    await delivery.createDraft(actor, { kind: q.kind, mailboxId, contractId, sourceMailId: q.sourceMailId }),
                );
            case 'draft/get':
                return draft(user, await delivery.details(actor, draftId));
            case 'draft/save': {
                const { to, cc, subject, bodyText, selection } = q;
                return draft(user, await delivery.save(actor, draftId, { version, to, cc, subject, bodyText, selection }));
            }
            case 'draft/files': {
                const catalog = await delivery.files(actor, draftId);
                return { version: catalog.version, files: catalog.files.map(file) };
            }
            case 'draft/upload': {
                const { uploadId, filename, contentType, base64 } = q;
                const bytes = Buffer.from(base64, 'base64');
                if (!bytes.length || bytes.length > 25 * 1024 * 1024 || bytes.toString('base64') !== base64)
                    throw new DispatchError('INVALID');
                return draft(user, await delivery.upload(actor, draftId, version, { uploadId, filename, contentType }, bytes));
            }
            case 'draft/file':
                return delivery.preview(actor, draftId, String(q.index), version);
            case 'draft/remove':
                return delivery.remove(actor, draftId, version);
            case 'draft/send':
                return delivery.send(actor, draftId, { version }, signal);
            default:
                throw unavailable();
        }
    }
}
