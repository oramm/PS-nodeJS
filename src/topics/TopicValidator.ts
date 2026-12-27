import { DUE_KINDS, Relation, RELATION_KINDS, STEP_STATUSES, TopicError, TopicItem } from './topicTypes';

const MAX_PROJECTS = 50;
const MAX_LINKS = 200;

const fail = (message: string) => new TopicError(400, message);
type Body = Record<string, unknown>;

export function body(value: unknown, allowed: string[]): Body {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Brak danych.');
    const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
    if (unknown.length) throw fail(`Nieznane pola: ${unknown.join(', ')}.`);
    return value as Body;
}

/** Omówienie umów na planowaniu: `state` null cofa oznaczenie. */
export function planningReview(value: unknown): { contractIds: number[]; state: 'discussed' | 'later' | null; note: string | null } {
    const b = body(value, ['contractIds', 'state', 'note']);
    if (!Array.isArray(b.contractIds) || !b.contractIds.length || b.contractIds.length > MAX_LINKS) throw fail('Wskaż umowy.');
    if (b.state !== null && b.state !== 'discussed' && b.state !== 'later') throw fail('Nieprawidłowe pole state.');
    return {
        contractIds: Array.from(new Set(b.contractIds.map((item) => id(item, 'contractIds')))),
        state: b.state,
        note: b.state === 'later' ? text(b.note ?? null, 'note', 255) : null,
    };
}

export function id(value: unknown, name = 'id'): number {
    const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0 || n > 2147483647) throw fail(`Nieprawidłowe pole ${name}.`);
    return n;
}
const optionalId = (value: unknown, name: string) => (value === null || value === '' ? null : id(value, name));

/** null i pusty napis czyszczą pole. Kolumny są utf8mb3, więc znaki 4-bajtowe (emoji) odrzucamy tu, nie w bazie. */
function text(value: unknown, name: string, max: number): string | null {
    if (value === null) return null;
    if (typeof value !== 'string') throw fail(`Pole ${name} musi być tekstem.`);
    const trimmed = value.trim();
    if (trimmed.length > max) throw fail(`Pole ${name} może mieć najwyżej ${max} znaków.`);
    if (/[\u{10000}-\u{10FFFF}]|\u0000/u.test(trimmed)) throw fail(`Pole ${name} zawiera niedozwolone znaki.`);
    return trimmed || null;
}
function requiredText(value: unknown, name: string, max: number): string {
    const result = text(value ?? null, name, max);
    if (!result) throw fail(`Pole ${name} jest wymagane.`);
    return result;
}

function day(value: unknown, name: string): string | null {
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || !/^(19|20)\d\d-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)
        throw fail(`Pole ${name} musi być datą RRRR-MM-DD.`);
    return value;
}

function oneOf<T extends string>(value: unknown, name: string, list: readonly T[]): T {
    if (!list.includes(value as T)) throw fail(`Pole ${name}: dozwolone ${list.join(', ')}.`);
    return value as T;
}

function ids(value: unknown, name: string): number[] {
    if (!Array.isArray(value) || value.length > MAX_LINKS) throw fail(`Pole ${name} musi być listą (najwyżej ${MAX_LINKS}).`);
    return Array.from(new Set(value.map((v) => id(v, name)))).sort((a, b) => a - b);
}

function relations(value: unknown): Relation[] {
    if (!Array.isArray(value) || value.length > MAX_LINKS) throw fail('Pole relations musi być listą.');
    const result = value.map((item): Relation => {
        const r = body(item, ['topicId', 'kind', 'direction']);
        const kind = oneOf(r.kind, 'kind', RELATION_KINDS);
        const direction = kind === 'wspolne-pismo' ? 'out' : oneOf(r.direction ?? 'out', 'direction', ['out', 'in'] as const);
        return { topicId: id(r.topicId, 'topicId'), kind, direction };
    });
    return Array.from(new Map(result.map((r) => [`${r.topicId}|${r.kind}|${r.direction}`, r])).values());
}

export function requestId(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) throw fail('requestId: 8-64 znaki A-Z, 0-9, _ i -.');
    return value;
}

/** Pole nieprzysłane (undefined) zostaje bez zmian. */
function pick<T extends Record<string, (value: unknown) => unknown>>(source: Body, rules: T) {
    const result: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(rules)) if (source[key] !== undefined) result[key] = rule(source[key]);
    return result as { [K in keyof T]?: ReturnType<T[K]> };
}

const topicRules = {
    title: (v: unknown) => requiredText(v, 'title', 200),
    summary: (v: unknown) => text(v, 'summary', 1000),
    leadPersonId: (v: unknown) => optionalId(v, 'leadPersonId'),
    noteKey: (v: unknown) => {
        const key = text(v, 'noteKey', 100);
        if (key && /[\\/]/.test(key)) throw fail('noteKey to stała wartość z nagłówka notatki, nie ścieżka.');
        return key;
    },
    noteInfo: (v: unknown) => text(v, 'noteInfo', 300),
    checkedAt: (v: unknown) => day(v, 'checkedAt'),
    caseIds: (v: unknown) => ids(v, 'caseIds'),
    letterIds: (v: unknown) => ids(v, 'letterIds'),
    relations,
};

const stepRules = {
    topicId: (v: unknown) => optionalId(v, 'topicId'),
    action: (v: unknown) => requiredText(v, 'action', 500),
    personId: (v: unknown) => optionalId(v, 'personId'),
    entityId: (v: unknown) => optionalId(v, 'entityId'),
    partyName: (v: unknown) => text(v, 'partyName', 150),
    dueDate: (v: unknown) => day(v, 'dueDate'),
    conditionText: (v: unknown) => text(v, 'conditionText', 300),
    dueKind: (v: unknown) => (v === null || v === '' ? null : oneOf(v, 'dueKind', DUE_KINDS)),
    sourceText: (v: unknown) => text(v, 'sourceText', 300),
    sourceLetterId: (v: unknown) => optionalId(v, 'sourceLetterId'),
    outcome: (v: unknown) => text(v, 'outcome', 500),
    evidence: (v: unknown) => text(v, 'evidence', 500),
    status: (v: unknown) => oneOf(v, 'status', STEP_STATUSES),
    doneAt: (v: unknown) => day(v, 'doneAt'),
    remindedAt: (v: unknown) => day(v, 'remindedAt'),
};

export default class TopicValidator {
    static projects(query: unknown): { ourIds: string[] | 'ALL'; allClosed: boolean } {
        const q = (query || {}) as Body;
        if (q.projects === 'all') return { ourIds: 'ALL', allClosed: false };
        if (typeof q.projects !== 'string') throw fail('Podaj projects=OurId,OurId albo projects=all.');
        const ourIds = Array.from(new Set(q.projects.split(',').map((s) => s.trim()).filter(Boolean)));
        if (!ourIds.length || ourIds.length > MAX_PROJECTS || ourIds.some((s) => s.length > 40))
            throw fail(`Podaj od 1 do ${MAX_PROJECTS} projektów.`);
        return { ourIds, allClosed: q.closed === 'all' };
    }

    static createTopic(value: unknown) {
        const b = body(value, ['contractId', 'requestId', ...Object.keys(topicRules)]);
        return {
            requestId: requestId(b.requestId),
            contractId: id(b.contractId, 'contractId'),
            data: { ...pick(b, topicRules), title: topicRules.title(b.title) },
        };
    }

    static updateTopic(value: unknown) {
        const b = body(value, ['version', 'requestId', ...Object.keys(topicRules)]);
        const data = pick(b, topicRules);
        if (!Object.keys(data).length) throw fail('Brak zmian.');
        return { requestId: requestId(b.requestId), version: id(b.version, 'version'), data };
    }

    static item(value: unknown): { requestId: string | null; item: TopicItem } {
        const b = body(value, ['kind', 'id', 'assigned', 'requestId']);
        if (typeof b.assigned !== 'boolean') throw fail('Nieprawidłowe pole assigned.');
        return { requestId: requestId(b.requestId), item: { kind: oneOf(b.kind, 'kind', ['letter', 'mail'] as const), id: id(b.id), assigned: b.assigned } };
    }

    static closeTopic(value: unknown) {
        const b = body(value, ['version', 'requestId', 'basis']);
        return { requestId: requestId(b.requestId), version: id(b.version, 'version'), basis: requiredText(b.basis, 'basis', 500) };
    }

    static reopenTopic(value: unknown) {
        const b = body(value, ['version', 'requestId']);
        return { requestId: requestId(b.requestId), version: id(b.version, 'version') };
    }

    static createStep(value: unknown) {
        const { status, doneAt, outcome, evidence, remindedAt, ...rules } = stepRules;
        const b = body(value, ['contractId', 'requestId', ...Object.keys(rules)]);
        return {
            requestId: requestId(b.requestId),
            contractId: id(b.contractId, 'contractId'),
            data: { ...pick(b, rules), action: stepRules.action(b.action) },
        };
    }

    static updateStep(value: unknown) {
        const b = body(value, ['version', 'requestId', ...Object.keys(stepRules)]);
        const data = pick(b, stepRules);
        if (!Object.keys(data).length) throw fail('Brak zmian.');
        return { requestId: requestId(b.requestId), version: id(b.version, 'version'), data };
    }
}

export type TopicData = ReturnType<typeof TopicValidator.updateTopic>['data'];
export type StepData = ReturnType<typeof TopicValidator.updateStep>['data'];
