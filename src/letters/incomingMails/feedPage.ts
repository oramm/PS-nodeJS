import type { State, Snapshot } from '../mailDispatches/dispatchRules';

export type FeedKind = 'letter' | 'mail' | 'dispatch';
export type Cursor = { date: string; kind: FeedKind; id: number };
export type FeedFilter = 'ALL' | 'LETTERS' | 'MAIL' | 'DRAFTS' | 'ATTENTION';
export type FeedRequest = {
    filter: FeedFilter; contractId?: number; projectOurId?: string; caseId?: number;
    searchText?: string; cursor?: Cursor;
};

type Letter = { number: string | null; description: string | null; status: string | null; isOur: number;
    registrationDate: string | null; creationDate: string | null };
type Mail = { subject: string; from: string; snippet: string; direction: 'IN' | 'OUT'; mailboxId: number };
type Dispatch = { subject: string; mailboxId: number; state: State; copyState: Snapshot['copyState'];
    createdBy: number | null; author: string | null; letterId: number | null };
type Source = { id: number; inScope: number; textMatch: number };
export type Candidate = Source & (
    | { kind: 'letter'; mailId: number | null; data: Letter }
    | { kind: 'mail'; date: string; thread: string; attention: number; active: number; data: Mail }
    | { kind: 'dispatch'; date: string; copyId: number | null; data: Dispatch }
);

type Envelope = Mail & { id: number; date: string };
type Marker = Dispatch & { id: number; date: string };
type Row = Cursor & { key: string } & (
    | { kind: 'letter'; letter: Letter; envelope?: Envelope; draft?: Marker }
    | { kind: 'mail'; mail: Mail; messagesInThread: number }
    | { kind: 'dispatch'; dispatch: Dispatch }
);

const warsawHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', hourCycle: 'h23' });
function endOfDay(day: string | null) {
    if (!day) return '0001-01-01T00:00:00.000Z';
    // O 20 UTC obowiązuje już przesunięcie z końca dnia, także przy zmianie czasu.
    const evening = new Date(day + 'T20:00:00Z');
    return new Date(evening.getTime() + (24 - Number(warsawHour.format(evening))) * 3600000 - 1).toISOString();
}

function compare(a: Cursor, b: Cursor) {
    return b.date.localeCompare(a.date) || b.kind.localeCompare(a.kind) || b.id - a.id;
}

export function feedPage(input: Candidate[], request: FeedRequest, personId: number, hasMail: boolean) {
    const { filter, cursor } = request;
    const rows: Row[] = [];
    const letters = input.filter((r): r is Extract<Candidate, { kind: 'letter' }> => r.kind === 'letter');
    const carried = new Set(letters.map(l => l.mailId));
    const mail = new Map<number, Extract<Candidate, { kind: 'mail' }>>();
    const drafts = new Map<number, Extract<Candidate, { kind: 'dispatch' }>>();
    let myDraftCount = 0;
    for (const r of input) {
        if (!hasMail || r.kind === 'letter') continue;
        if (r.kind === 'mail') {
            mail.set(r.id, r);
            continue;
        }
        if (r.copyId != null) continue;
        const d = r.data;
        if (d.state === 'DRAFT') {
            if (d.createdBy === personId) myDraftCount++;
            if (d.letterId) drafts.set(d.letterId, r);
            if (filter !== 'DRAFTS' && !(filter === 'ALL' && !d.letterId)) continue;
        } else if (filter === 'ATTENTION') {
            if (d.state !== 'TO_CLARIFY' && d.copyState !== 'FAILED') continue;
        } else if (filter !== 'ALL' && filter !== 'MAIL') continue;
        if (r.inScope && r.textMatch)
            rows.push({ kind: 'dispatch', id: r.id, key: 'dispatch:' + r.id, date: r.date, dispatch: d });
    }

    if (filter === 'ALL' || filter === 'LETTERS') for (const l of letters) {
        const m = l.mailId ? mail.get(l.mailId) : undefined;
        const d = drafts.get(l.id);
        if (!(l.inScope || m?.inScope) || !(l.textMatch || m?.textMatch || d?.textMatch)) continue;
        rows.push({ kind: 'letter', id: l.id, key: 'letter:' + l.id, letter: l.data,
            date: m?.date ?? endOfDay(l.data.registrationDate || l.data.creationDate),
            ...(m && { envelope: { id: m.id, date: m.date, ...m.data } }),
            ...(d && { draft: { id: d.id, date: d.date, ...d.data } }),
        });
    }

    if (filter === 'ALL' || filter === 'MAIL' || filter === 'ATTENTION') {
        const threads = new Map<string, Extract<Row, { kind: 'mail' }>>();
        for (const m of mail.values()) {
            if (carried.has(m.id) || !m.active || !m.inScope || !m.textMatch || (filter === 'ATTENTION' && !m.attention)) continue;
            const prev = threads.get(m.thread);
            const next = { kind: 'mail' as const, id: m.id, key: 'mail:' + m.id, date: m.date,
                mail: m.data, messagesInThread: (prev?.messagesInThread ?? 0) + 1 };
            if (!prev || compare(next, prev) < 0) threads.set(m.thread, next);
            else prev.messagesInThread++;
        }
        rows.push(...threads.values());
    }

    const page = rows.filter(r => !cursor || compare(r, cursor) > 0).sort(compare);
    const last = page[49];
    return { rows: page.slice(0, 50), nextCursor: page.length > 50 ? { date: last.date, kind: last.kind, id: last.id } : null,
        ...(hasMail && { myDraftCount }) };
}
