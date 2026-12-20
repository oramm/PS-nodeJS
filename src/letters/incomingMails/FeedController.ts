import MailboxController from '../../mailboxes/MailboxController';
import { BadRequestError, ForbiddenError } from '../../persons/projectAssignments/ProjectScopeGuard';
import { NO_PROJECT_MAIL_ROLES } from '../../mailboxes/mailboxAccessPolicy';
import { ProjectScope, SystemRoleName, UserData } from '../../types/sessionTypes';
import { dispatchMailboxIds } from '../mailDispatches/dispatchRules';
import CorrespondenceValidator from './CorrespondenceValidator';
import { feedCandidates } from './FeedRepository';
import { feedPage, FeedRequest } from './feedPage';

export function feedRequest(body: unknown): FeedRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestError('Podaj kryteria listy.');
    const raw = body as Record<string, any>;
    const filter = raw.filter ?? 'ALL';
    if (!['ALL','LETTERS','MAIL','DRAFTS','ATTENTION'].includes(filter)) throw new BadRequestError('Nieprawidłowy filtr.');
    const { contractId, projectOurId, caseId, searchText } = CorrespondenceValidator.searchCriteria(raw);
    const result: FeedRequest = { filter, contractId, projectOurId, caseId, searchText };
    if (raw.cursor != null) {
        const { date, kind, id } = raw.cursor;
        if (!['letter','mail','dispatch'].includes(kind) || typeof date !== 'string' || date.length !== 24 ||
            !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) throw new BadRequestError('Nieprawidłowy kursor.');
        result.cursor = { date, kind, id: CorrespondenceValidator.positiveInt(id, 'cursor.id') };
    }
    return result;
}

export async function correspondenceFeed(user: UserData, scope: ProjectScope | undefined, body: unknown) {
    const q = feedRequest(body);
    const role = user.systemRoleName;
    if (!scope && (role === SystemRoleName.ENVI_COOPERATOR || NO_PROJECT_MAIL_ROLES.includes(role)))
        throw new ForbiddenError();
    const letterOnly = role === SystemRoleName.EXTERNAL_USER || NO_PROJECT_MAIL_ROLES.includes(role);
    const ids = letterOnly ? [] : await MailboxController.readableMailboxIds(user);
    const pilot = dispatchMailboxIds();
    const rows = await feedCandidates(user, scope, ids, ids.filter(id => pilot.has(String(id))), q);
    return feedPage(rows, q, user.enviId, ids.length > 0);
}
