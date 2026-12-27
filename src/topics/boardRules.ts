/** Reguły tablicy "Tematy projektów": czyste funkcje, bez bazy. */
import { matchReplies, replyState, ReplyLetter, ReplyState } from './replyRules';
import { Relation, Step } from './topicTypes';

const CLOSED_DAYS = 14;

export type BoardProject = { ourId: string; name: string; alias: string | null };
export type BoardContract = {
    id: number;
    projectOurId: string;
    ourId: string | null;
    number: string | null;
    name: string;
    alias: string | null;
    status: string;
    gdFolderUrl: string | null;
    /** Strona tej umowy w FIDmanie i jej pokój Google Chat; null = nie przypisano. */
    fidmanUrl: string | null;
    chatUrl: string | null;
};
export type TopicRow = {
    id: number;
    contractId: number;
    title: string;
    summary: string | null;
    leadPersonId: number | null;
    leadName: string | null;
    noteKey: string | null;
    noteInfo: string | null;
    checkedAt: string | null;
    closedAt: string | null;
    closedBasis: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
};
export type ProjectLetter = ReplyLetter & {
    projectOurId: string;
    caseIds: number[];
    responseDueDate: string | null;
    sentAt: string | null;
    documentUrl: string | null;
    folderUrl: string | null;
};
export type BoardTask = { id: number; contractId: number; caseId: number; name: string; deadline: string | null; ownerId: number | null; ownerName: string | null };
export type RelationRow = { fromTopicId: number; toTopicId: number; kind: Relation['kind']; fromTitle: string; toTitle: string };

export type BoardData = {
    projects: BoardProject[];
    contracts: BoardContract[];
    topics: TopicRow[];
    topicCases: { topicId: number; caseId: number }[];
    topicLetters: { topicId: number; letterId: number }[];
    relations: RelationRow[];
    /** Wyłącznie otwarte. */
    steps: Step[];
    letters: ProjectLetter[];
    tasks: BoardTask[];
    topicNotes: { topicId: number; count: number }[];
};

export type Column = 'ours' | 'waiting' | 'both' | 'check';
export type BoardTopic = TopicRow & {
    column: Column;
    /** Najwcześniejszy termin aktywnych kroków i pism wymagających odpowiedzi. */
    dueDate: string | null;
    overdue: boolean;
    letterCount: number;
    noteCount: number;
    relationCount: number;
    replyLetterIds: number[];
};
export type BoardLetter = {
    id: number;
    contractId: number;
    number: string | null;
    description: string;
    status: string;
    registrationDate: string | null;
    responseDueDate: string | null;
    hasDraft: boolean;
    documentUrl: string | null;
    folderUrl: string | null;
    /** Pusta lista = kolejka "jeszcze nie na tablicy". */
    topicIds: number[];
};
export type Notice = {
    kind: 'stale-draft' | 'missing-reply' | 'old-letters' | 'no-lead' | 'empty-topic' | 'overdue';
    contractId: number;
    topicId: number | null;
    letterId: number | null;
    stepId: number | null;
    /** Dokument pisma, którego dotyczy uwaga. */
    documentUrl: string | null;
    message: string;
};
export type Urgency = { count: number; date: string; label: string; topicId: number | null };
export type Board = {
    today: string;
    weekEnd: string;
    projects: BoardProject[];
    contracts: (BoardContract & { urgent: Urgency | null })[];
    topics: BoardTopic[];
    /** Wszystkie otwarte kroki; `conditionText` != null = "po naszym ruchu czekamy na". */
    steps: Step[];
    relations: RelationRow[];
    replyLetters: BoardLetter[];
    tasks: BoardTask[];
    closedTopics: TopicRow[];
    olderClosedCount: number;
    notices: Notice[];
};

export const warsawDay = (now = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' }).format(now);
const addDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
/** Niedziela tygodnia, w którym jest `today`. */
export const weekEnd = (today: string) => addDays(today, (7 - new Date(today).getUTCDay()) % 7);
const earliest = (dates: (string | null)[]) => dates.filter((d): d is string => Boolean(d)).sort()[0] ?? null;

export const isActive = (s: Step) => s.status === 'OPEN' && !s.conditionText;

export function topicColumn(steps: Step[], needsReply: boolean): Column {
    const active = steps.filter(isActive);
    const ours = needsReply || active.some((s) => s.personId !== null);
    const waiting = active.some((s) => s.personId === null);
    return ours ? (waiting ? 'both' : 'ours') : waiting ? 'waiting' : 'check';
}

/** Pismo należy do tematów, do których jest podpięte wprost; bez takiego podpięcia decyduje jego sprawa PS. */
export function letterOwners(
    letter: { id: number; caseIds: number[] },
    topicIds: Set<number>,
    topicLetters: BoardData['topicLetters'],
    topicCases: BoardData['topicCases']
): number[] {
    const direct = topicLetters.filter((l) => l.letterId === letter.id && topicIds.has(l.topicId)).map((l) => l.topicId);
    if (direct.length) return direct;
    return Array.from(new Set(topicCases.filter((c) => letter.caseIds.includes(c.caseId) && topicIds.has(c.topicId)).map((c) => c.topicId)));
}

/** Stan odpowiedzi i nasze pisma odpowiadające; dopasowanie po numerach tylko w obrębie projektu. */
export function replyStates(letters: ProjectLetter[], today: string) {
    const states = new Map<number, ReplyState<ProjectLetter> & { replies: ProjectLetter[] }>();
    const byProject = new Map<string, ProjectLetter[]>();
    for (const p of letters) {
        const list = byProject.get(p.projectOurId);
        if (list) list.push(p);
        else byProject.set(p.projectOurId, [p]);
    }
    for (const list of Array.from(byProject.values())) {
        const answers = matchReplies(list);
        for (const p of list) {
            const replies = answers.get(p) || [];
            states.set(p.id, { ...replyState(p, replies, today), replies });
        }
    }
    return states;
}

const letterName = (p: ProjectLetter) => p.number || 'bez numeru';

export function buildBoard(data: BoardData, today: string, allClosed = false): Board {
    const sunday = weekEnd(today);
    const open = data.topics.filter((t) => !t.closedAt);
    const openIds = new Set(open.map((t) => t.id));
    const states = replyStates(data.letters, today);
    const notices: Notice[] = [];
    const notice = (kind: Notice['kind'], contractId: number, message: string, ids: Partial<Notice> = {}) =>
        notices.push({ kind, contractId, message, topicId: null, letterId: null, stepId: null, documentUrl: null, ...ids });
    const deadlines: { contractId: number; date: string; label: string; topicId: number | null }[] = [];
    const deadline = (contractId: number, date: string | null, label: string, topicId: number | null) => {
        if (date) deadlines.push({ contractId, date, label, topicId });
    };

    const letterCount = new Map<number, number>();
    const replyByTopic = new Map<number, ProjectLetter[]>();
    const replyLetters: BoardLetter[] = [];
    const old = new Map<number, ProjectLetter[]>();
    for (const p of data.letters) {
        const state = states.get(p.id)!;
        const owners = letterOwners(p, openIds, data.topicLetters, data.topicCases);
        const ids = { letterId: p.id, topicId: owners[0] ?? null, documentUrl: p.documentUrl };
        for (const id of owners) letterCount.set(id, (letterCount.get(id) || 0) + 1);
        if (state.staleDraft)
            notice('stale-draft', p.contractId, `Niewysłany projekt odpowiedzi na pismo ${letterName(p)}.`, { ...ids, letterId: state.staleDraft.id, documentUrl: state.staleDraft.documentUrl });
        if (state.missingReply)
            notice('missing-reply', p.contractId, `Pismo ${letterName(p)}: PS podaje „Odpowiedź wysłana”, a w rejestrze brakuje naszej odpowiedzi.`, ids);
        if (state.old) old.set(p.contractId, [...(old.get(p.contractId) || []), p]);
        if (!state.needsReply) continue;
        for (const id of owners) replyByTopic.set(id, [...(replyByTopic.get(id) || []), p]);
        replyLetters.push({
            id: p.id,
            contractId: p.contractId,
            number: p.number,
            description: p.description,
            status: p.status,
            registrationDate: p.registrationDate,
            responseDueDate: p.responseDueDate,
            hasDraft: state.replies.some((r) => r.isOur),
            documentUrl: p.documentUrl,
            folderUrl: p.folderUrl,
            topicIds: owners,
        });
        deadline(p.contractId, p.responseDueDate, `odpowiedź na pismo ${letterName(p)}`, owners[0] ?? null);
        if (p.responseDueDate && p.responseDueDate < today)
            notice('overdue', p.contractId, `Termin odpowiedzi na pismo ${letterName(p)} minął ${p.responseDueDate}.`, ids);
    }
    for (const [contractId, letters] of Array.from(old.entries()))
        notice('old-letters', contractId, `Stare pisma bez odpowiedzi: ${letters.length}. Numery: ${letters.slice(0, 10).map(letterName).join(', ')}.`);

    for (const s of data.steps) {
        if (!isActive(s)) continue;
        deadline(s.contractId, s.dueDate, s.action, s.topicId);
        if (s.dueDate && s.dueDate < today)
            notice('overdue', s.contractId, `Termin kroku „${s.action}” minął ${s.dueDate}.`, { stepId: s.id, topicId: s.topicId });
    }

    const topics = open.map((t): BoardTopic => {
        const steps = data.steps.filter((s) => s.topicId === t.id);
        const replies = replyByTopic.get(t.id) || [];
        const dueDate = earliest([...steps.filter(isActive).map((s) => s.dueDate), ...replies.map((p) => p.responseDueDate)]);
        if (!t.leadPersonId) notice('no-lead', t.contractId, `Nikt nie prowadzi: ${t.title}.`, { topicId: t.id });
        if (!steps.length && !replies.length) notice('empty-topic', t.contractId, `Temat bez kroku i pisma do odpowiedzi: ${t.title}.`, { topicId: t.id });
        return {
            ...t,
            column: topicColumn(steps, replies.length > 0),
            dueDate,
            overdue: Boolean(dueDate && dueDate < today),
            letterCount: letterCount.get(t.id) || 0,
            noteCount: data.topicNotes.find((n) => n.topicId === t.id)?.count || 0,
            relationCount: data.relations.filter((r) => r.fromTopicId === t.id || r.toTopicId === t.id).length,
            replyLetterIds: replies.map((p) => p.id),
        };
    });

    const closed = data.topics.filter((t) => t.closedAt).sort((a, b) => b.closedAt!.localeCompare(a.closedAt!));
    const from = addDays(today, -CLOSED_DAYS);
    const closedTopics = allClosed ? closed : closed.filter((t) => t.closedAt!.slice(0, 10) >= from);

    const contracts = data.contracts.map((c) => {
        const urgent = deadlines.filter((d) => d.contractId === c.id && d.date <= sunday).sort((a, b) => a.date.localeCompare(b.date));
        return {
            ...c,
            urgent: urgent.length ? { count: urgent.length, date: urgent[0].date, label: urgent[0].label, topicId: urgent[0].topicId } : null,
        };
    });
    // Zakończone i archiwalne umowy pokazujemy tylko wtedy, gdy coś się na nich dzieje.
    const busy = new Set([...topics, ...data.steps, ...replyLetters, ...data.tasks, ...closedTopics, ...notices].map((x) => x.contractId));

    return {
        today,
        weekEnd: sunday,
        projects: data.projects,
        contracts: contracts.filter((c) => !['Zakończony', 'Archiwalny'].includes(c.status) || busy.has(c.id)),
        topics,
        steps: data.steps,
        relations: data.relations,
        replyLetters,
        tasks: data.tasks,
        closedTopics,
        olderClosedCount: closed.length - closedTopics.length,
        notices,
    };
}
