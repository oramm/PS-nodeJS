import MailboxController from '../../mailboxes/MailboxController';
import { BadRequestError, ForbiddenError } from '../../persons/projectAssignments/ProjectScopeGuard';
import { NO_PROJECT_MAIL_ROLES } from '../../mailboxes/mailboxAccessPolicy';
import { ProjectScope, SystemRoleName, UserData } from '../../types/sessionTypes';
import { dispatchMailboxIds } from '../mailDispatches/dispatchRules';
import CorrespondenceValidator from './CorrespondenceValidator';
import CorrespondenceRepository from './CorrespondenceRepository';
import { myProjects } from './myProjects';
import { countDrafts, feedCandidates, letterDraftCounts } from './FeedRepository';
import { feedPage, FeedRequest } from './feedPage';
import { withContext } from './feedContext';
import { assignTopics, candidateKey, topicLinks } from './feedTopics';

/** Sprawy z tablicy widzi tylko zespół ENVI, tak jak trasy /v2/topics. */
const TOPIC_ROLES = [SystemRoleName.ADMIN, SystemRoleName.ENVI_MANAGER, SystemRoleName.ENVI_EMPLOYEE];

export function feedRequest(body: unknown): FeedRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestError('Podaj kryteria listy.');
    const raw = body as Record<string, any>;
    const filter = raw.filter ?? 'ALL';
    if (!['ALL','LETTERS','MAIL','DRAFTS','ATTENTION','HIDDEN','TRASH'].includes(filter)) throw new BadRequestError('Nieprawidłowy filtr.');
    let result: FeedRequest = { filter: 'ALL' };
    if (raw.related != null) {
        const { kind, id, mode } = raw.related;
        if (!['letter','mail','dispatch'].includes(kind) || !['CASE','DIRECT'].includes(mode)) throw new BadRequestError('Nieprawidłowe powiązanie.');
        result.related = { kind, mode, id: CorrespondenceValidator.positiveInt(id, 'related.id') };
        // Powiązań się nie zawęża; „ALL” dokłada tylko sprawy przy wierszach.
        if (raw.topics === 'ALL') result.topics = 'ALL';
    } else {
        const { contractId, projectOurId, caseId, searchText } = CorrespondenceValidator.searchCriteria(raw);
        result = { filter, contractId, projectOurId, caseId, searchText };
        const has = (value: unknown) => value !== undefined && value !== null && value !== '';
        const oneOf = <T extends string>(name: string, allowed: T[]): T | undefined => {
            if (!has(raw[name])) return undefined;
            if (!allowed.includes(raw[name])) throw new BadRequestError(`Nieprawidłowa wartość: ${name}.`);
            return raw[name];
        };
        const list = <T>(name: string, item: (value: unknown) => T): T[] | undefined => {
            if (!has(raw[name])) return undefined;
            if (!Array.isArray(raw[name]) || raw[name].length > 50) throw new BadRequestError(`${name} ma być listą do 50 pozycji.`);
            return raw[name].length ? raw[name].map(item) : undefined;
        };
        result.direction = oneOf('direction', ['IN','OUT']);
        result.documentation = oneOf('documentation', ['APPROVED','REMAINING']);
        for (const key of ['dateFrom','dateTo'] as const) if (has(raw[key])) result[key] = CorrespondenceValidator.day(raw[key], key);
        if (has(raw.topicId)) result.topicId = CorrespondenceValidator.positiveInt(raw.topicId, 'topicId');
        result.topics = oneOf('topics', ['ALL','ANY','NONE']);
        result.mine = raw.mine === true && !projectOurId && !contractId && !caseId || undefined;
        result.onlyLetters = raw.onlyLetters === true || undefined;
        result.withoutLetter = raw.withoutLetter === true || undefined;
        result.entityIds = list('entityIds', id => CorrespondenceValidator.positiveInt(id, 'entityIds'));
        result.statuses = list('statuses', status => {
            if (typeof status !== 'string' || !status || status.length > 30) throw new BadRequestError('Nieprawidłowy status.');
            return status;
        });
    }
    if (raw.cursor != null) {
        const { date, kind, id } = raw.cursor;
        if (!['letter','mail','dispatch'].includes(kind) || typeof date !== 'string' || date.length !== 24 ||
            !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) throw new BadRequestError('Nieprawidłowy kursor.');
        result.cursor = { date, kind, id: CorrespondenceValidator.positiveInt(id, 'cursor.id') };
    }
    return result;
}

export async function correspondenceFeed(user: UserData, scope: ProjectScope | undefined, body: unknown) {
    return readFeed(user, scope, feedRequest(body));
}

async function permissions(user: UserData, scope: ProjectScope | undefined) {
    const role = user.systemRoleName;
    if (!scope && (role === SystemRoleName.ENVI_COOPERATOR || NO_PROJECT_MAIL_ROLES.includes(role)))
        throw new ForbiddenError();
    const letterOnly = role === SystemRoleName.EXTERNAL_USER || NO_PROJECT_MAIL_ROLES.includes(role);
    const ids = letterOnly ? [] : await MailboxController.readableMailboxIds(user);
    const pilot = dispatchMailboxIds();
    return { ids, pilot: ids.filter(id => pilot.has(String(id))) };
}

export async function feedAccess(user: UserData, scope: ProjectScope | undefined) {
    const { ids, pilot } = await permissions(user, scope);
    return ids.length ? countDrafts(user, scope, pilot) : {};
}

export async function feedLetter(user: UserData, scope: ProjectScope | undefined, id: unknown) {
    const letterId = CorrespondenceValidator.positiveInt(id, 'id');
    const page = await readFeed(user, scope, { filter: 'LETTERS', letterId }).catch(error => {
        if (error instanceof ForbiddenError) return { rows: [] };
        throw error;
    });
    const row = page.rows.find(r => r.kind === 'letter' && r.id === letterId);
    if (!row) throw Object.assign(new Error('Nie znaleziono pisma.'), { status: 404 });
    return row;
}

/** „Przejrzane” na piśmie: te same osoby, które mają kolejkę, i tylko pisma, które widzą. */
export async function reviewLetter(user: UserData, scope: ProjectScope | undefined, id: unknown, reviewed: boolean) {
    if (!(await permissions(user, scope)).ids.length) throw new ForbiddenError();
    const letter = await feedLetter(user, scope, id);
    await new CorrespondenceRepository().setLetterReviewed(letter.id, user.enviId, reviewed);
    return { id: letter.id, reviewed };
}

/** Kolejka nie zna dat: zaległość spoza wybranego zakresu nie może zniknąć po cichu. */
const queue = (q: FeedRequest): FeedRequest => ({ ...q, filter: 'ATTENTION', dateFrom: undefined, dateTo: undefined });

async function readFeed(user: UserData, scope: ProjectScope | undefined, request: FeedRequest) {
    const byTopic = request.topicId || request.topics;
    if (byTopic && !TOPIC_ROLES.includes(user.systemRoleName)) throw new ForbiddenError();
    // Baza jest w innej sieci niż serwer, więc każde pytanie po kolei to osobna podróż: niezależne idą razem.
    const [{ ids, pilot }, projectOurIds, links] = await Promise.all([permissions(user, scope),
        request.mine ? myProjects(user.enviId, scope) : undefined, byTopic ? topicLinks() : undefined]);
    const q = { ...(request.filter === 'ATTENTION' ? queue(request) : request), projectOurIds };
    // Listy sprawy i umowy z tablicy nie pokazują licznika kolejki.
    const counted = ids.length > 0 && !q.cursor && !q.related && !q.letterId && !byTopic;
    const main = feedCandidates(user, scope, ids, pilot, q);
    const waiting = counted && q.filter !== 'ATTENTION' ? feedCandidates(user, scope, ids, pilot, queue(q)) : undefined;
    waiting?.catch(() => undefined);
    const rows = await main;
    const topics = links && assignTopics(rows, links);
    // shortcut: wiersz niesie jeden wynik wszystkich kryteriów, więc sprawa zastępuje umowę tylko wtedy, gdy umowa jest jedynym; rozdzielić, gdy ekran doda inne.
    const onlyContract = q.contractId && !(q.caseId || q.projectOurId || q.dateFrom || q.dateTo || q.statuses?.length || q.entityIds?.length || q.documentation);
    if (topics) for (const row of rows) {
        const own = topics.get(candidateKey(row)) ?? [];
        // Przypisanie do sprawy jest dowodem umowy także dla maila ze skrzynki projektu.
        if (onlyContract && own.some(topic => topic.contractId === q.contractId)) row.inScope = 1;
        if (q.topicId ? !own.some(topic => topic.id === q.topicId) : q.topics === 'ANY' ? !own.length : q.topics === 'NONE' && own.length) row.inScope = 0;
    }
    const hasMail = ids.length > 0;
    const page = feedPage(rows, q, user.enviId, hasMail);
    return { ...page, rows: await withContext(topics ? page.rows.map(row => ({ ...row, topics: topics.get(row.key) ?? [] })) : page.rows, user, scope),
        // Osoba bez własnych projektów dostaje wszystkie; ekran musi to nazwać.
        ...(request.mine && !projectOurIds && { mineEmpty: true }),
        ...(counted && { attentionCount: waiting ? feedPage(await waiting, queue(q), user.enviId, true).total : page.total }) };
}

export async function withDraftCounts<T extends { id?: number }>(rows: T[], user: UserData, scope?: ProjectScope) {
    if (!rows.length) return rows;
    const { pilot } = await permissions(user, scope);
    if (!pilot.length) return rows;
    const ids = rows.flatMap(row => row.id ? [row.id] : []);
    if (!ids.length) return rows;
    const counts = await letterDraftCounts(user, scope, pilot, ids);
    return rows.map(row => Object.assign(row, { draftCount: counts.get(Number(row.id)) ?? 0 }));
}
