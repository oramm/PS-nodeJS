import ToolsDb from '../../tools/ToolsDb';
import { matchReplies, ReplyLetter } from '../../topics/replyRules';
import type { Candidate } from './feedPage';

/** Jedno powiązanie sprawy z tablicy: z pismem, mailem albo sprawą rejestrową PS. */
export type TopicLink = { topicId: number; title: string; contractId: number; closed: boolean; letterId: number | null; mailId: number | null; caseId: number | null };
/** Dlaczego pozycja jest w sprawie: przypisana wprost, dotyczy jej pisma, ten sam wątek, odpowiada na jej pismo, wspólna sprawa rejestrowa. */
export type TopicReason = 'DIRECT' | 'LETTER' | 'THREAD' | 'REPLY' | 'CASE';
const STRENGTH: TopicReason[] = ['DIRECT', 'LETTER', 'THREAD', 'REPLY', 'CASE'];
export type RowTopic = { id: number; title: string; contractId: number; closed: boolean; by: TopicReason };

export async function topicLinks(): Promise<TopicLink[]> {
    const from = (columns: string, table: string) => `SELECT t.Id topicId, t.Title title, t.ContractId contractId, t.ClosedAt IS NOT NULL closed, ${columns}
        FROM ${table} x JOIN Topics t ON t.Id = x.TopicId`;
    const rows = await ToolsDb.getQueryCallbackAsync([
        from('x.LetterId letterId, NULL mailId, NULL caseId', 'Topics_Letters'),
        from('NULL, x.IncomingMailId, NULL', 'Topics_Mails'),
        from('NULL, NULL, x.CaseId', 'Topics_Cases'),
    ].join(' UNION ALL ') + ' ORDER BY topicId') as any[];
    return rows.map((row) => ({ ...row, title: ToolsDb.sqlToString(row.title), closed: !!row.closed }));
}

export const candidateKey = (r: Pick<Candidate, 'kind' | 'id'>) => `${r.kind}:${r.id}`;

/** Sprawy każdej pozycji. Kandydaci muszą mieć `links`, czyli pochodzić z zapytania o sprawy. */
export function assignTopics(rows: Candidate[], links: TopicLink[]): Map<string, RowTopic[]> {
    const index = (field: 'letterId' | 'mailId' | 'caseId') => {
        const map = new Map<number, TopicLink[]>();
        for (const link of links) if (link[field]) map.set(link[field]!, [...(map.get(link[field]!) ?? []), link]);
        return map;
    };
    const byLetter = index('letterId'), byMail = index('mailId'), byCase = index('caseId');
    const found = new Map<string, Map<number, RowTopic>>();
    const of = (key: string) => [...(found.get(key)?.values() ?? [])];
    const add = (r: Candidate, topics: (TopicLink | RowTopic)[] = [], by: TopicReason) => {
        const own = found.get(candidateKey(r)) ?? new Map<number, RowTopic>();
        for (const topic of topics) {
            const id = 'topicId' in topic ? topic.topicId : topic.id;
            const known = own.get(id);
            if (!known || STRENGTH.indexOf(by) < STRENGTH.indexOf(known.by)) own.set(id, { id, title: topic.title, contractId: topic.contractId, closed: topic.closed, by });
        }
        if (own.size) found.set(candidateKey(r), own);
    };
    const cases = (r: Candidate) => String(r.links?.cases ?? '').split(',').filter(Boolean).flatMap((id) => byCase.get(Number(id)) ?? []);

    const projects = new Map<number, (ReplyLetter & { row: Candidate })[]>();
    for (const r of rows) {
        if (r.kind !== 'letter') continue;
        add(r, [...(byLetter.get(r.id) ?? []), ...String(r.links?.mails ?? '').split(',').flatMap((id) => byMail.get(Number(id)) ?? [])], 'DIRECT');
        add(r, cases(r), 'CASE');
        const { number, description, status, isOur, registrationDate, creationDate } = r.data;
        const project = r.links?.project ?? 0;
        if (!projects.has(project)) projects.set(project, []);
        projects.get(project)!.push({ row: r, id: r.id, number, description: description ?? '', status: status ?? '', isOur: !!isOur, registrationDate, creationDate,
            lastUpdated: null, lastEventDate: null, responseIKNumber: r.links?.response ?? null, relatedLetterNumber: r.links?.related ?? null, contractId: r.links?.contract ?? 0 });
    }
    for (const letters of projects.values()) if (letters.some((letter) => found.has(candidateKey(letter.row))))
        for (const [letter, replies] of matchReplies(letters)) for (const reply of replies) add(reply.row, of(candidateKey(letter.row)), 'REPLY');

    const threads = new Map<string, TopicLink[]>();
    for (const r of rows) if (r.kind === 'mail' && byMail.has(r.id)) threads.set(r.thread, [...(threads.get(r.thread) ?? []), ...byMail.get(r.id)!]);
    const letterTopics = (ids: (number | null | undefined)[]) => ids.flatMap((id) => id ? of('letter:' + id) : []);
    const mails = new Map<number, Candidate>();
    for (const r of rows) {
        if (r.kind !== 'mail') continue;
        mails.set(r.id, r);
        add(r, byMail.get(r.id), 'DIRECT');
        for (const letter of r.data.letters ?? []) add(r, letterTopics([letter.id]), letter.role === 'THREAD' ? 'THREAD' : 'LETTER');
        add(r, threads.get(r.thread), 'THREAD');
        add(r, cases(r), 'CASE');
    }
    for (const r of rows) {
        if (r.kind !== 'dispatch') continue;
        add(r, letterTopics([r.links?.letter, r.links?.regarding, r.links?.replies]), 'LETTER');
        if (r.links?.source) add(r, of('mail:' + r.links.source), 'THREAD');
        add(r, cases(r), 'CASE');
        // Wysyłka i jej kopia ze skrzynki to jedna pozycja listy.
        const copy = r.copyId != null && mails.get(r.copyId);
        if (!copy) continue;
        for (const topic of of(candidateKey(r))) add(copy, [topic], topic.by);
        for (const topic of of(candidateKey(copy))) add(r, [topic], topic.by);
    }
    return new Map([...found].map(([key, topics]) => [key, [...topics.values()]]));
}
