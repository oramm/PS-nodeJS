import type { Address, State, Snapshot } from '../mailDispatches/dispatchRules';

export type FeedKind = 'letter' | 'mail' | 'dispatch';
export type Cursor = { date: string; kind: FeedKind; id: number };
export type FeedFilter = 'ALL' | 'LETTERS' | 'MAIL' | 'DRAFTS' | 'ATTENTION' | 'HIDDEN' | 'TRASH';
export type FeedRequest = {
    filter: FeedFilter; letterId?: number; contractId?: number; projectOurId?: string; caseId?: number;
    searchText?: string; cursor?: Cursor;
};

type Letter = { number: string | null; description: string | null; status: string | null; isOur: number;
    registrationDate: string | null; creationDate: string | null };
type Mail = { regardingLetterId?: number | null; regardingLetterNumber?: string | null; subject: string; from: string; snippet: string; direction: 'IN' | 'OUT'; mailboxId: number };
type Dispatch = { fromAddress?: string; caseName?: string | null; caseNumber?: number | string | null;
    contractNumber?: string | null; contractName?: string | null; letterDescription?: string | null; regardingLetterDescription?: string | null;
    kind?: string; to?: Address[]; cc?: Address[]; createdAt?: string; updatedAt?: string;
    regardingLetterId?: number | null; regardingLetterNumber?: string | null; letterNumber?: string | null;
    caseId?: number | null; contractId?: number | null; version?: number; isByAgent?: number; updatedBy?: number;
    editor?: string; deletedBy?: number; deletedByName?: string; deletedAt?: string | null; attempt?: number; subject: string; mailboxId: number; state: State; copyState: Snapshot['copyState'];
    createdBy: number | null; author: string | null; letterId: number | null };
type Source = { id: number; inScope: number; textMatch: number };
export type Candidate = Source & (
    | { kind: 'letter'; mailId: number | null; data: Letter }
    | { kind: 'mail'; date: string; thread: string; hiddenBy?: number; hiddenByName?: string; hiddenAt?: string; attention: number; active: number; data: Mail }
    | { kind: 'dispatch'; date: string; copyId: number | null; sentAt?: string | null; numberMatch: number | null; data: Dispatch }
);

type Envelope = Mail & { id: number; date: string };
type Marker = Dispatch & { id: number; date: string };
type Delivery = Pick<Marker, 'mailboxId' | 'attempt' | 'id' | 'state' | 'copyState'> & { sentAt: string | null };
const needsAction = (d?: Delivery) => d?.state === 'TO_CLARIFY' || d?.copyState === 'FAILED';
type Row = Cursor & { key: string; delivery?: Delivery } & (
    | { kind: 'letter'; letter: Letter; envelope?: Envelope; draft?: Marker; drafts?: Marker[]; regardingMails?: Envelope[]; draftCount?: number }
    | { kind: 'mail'; mail: Mail; hiddenBy?: number; hiddenByName?: string; hiddenAt?: string; messagesInThread: number }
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
    type Send = Extract<Candidate, { kind: 'dispatch' }>;
    const mail = new Map<number, Extract<Candidate, { kind: 'mail' }>>();
    const drafts = new Map<number, Send[]>();
    const sending = new Map<number, Send>();
    const copies = new Map<number, Send>();
    const delivery = (r: Send) => ({ id: r.id, attempt: r.data.attempt, mailboxId: r.data.mailboxId, state: r.data.state, copyState: r.data.copyState, sentAt: r.sentAt ?? null });
    let myDraftCount = 0, draftCount = 0;
    for (const r of input) if (hasMail && r.kind === 'mail') {
        if (r.hiddenAt) {
            if (filter === 'HIDDEN' && r.active && r.inScope && r.textMatch)
                rows.push({ kind: 'mail', id: r.id, key: 'mail:' + r.id, date: r.date, mail: r.data,
                    hiddenAt: r.hiddenAt, hiddenBy: r.hiddenBy, hiddenByName: r.hiddenByName, messagesInThread: 1 });
        } else mail.set(r.id, r);
    }
    for (const r of input) {
        if (!hasMail || r.kind !== 'dispatch') continue;
        const d = r.data;
        if (d.deletedAt) {
            if (filter === 'TRASH' && d.state === 'DRAFT' && r.inScope && (r.textMatch || r.numberMatch))
                rows.push({ kind: 'dispatch', id: r.id, key: 'dispatch:' + r.id, date: d.deletedAt, dispatch: d });
            continue;
        }
        if (r.copyId != null) {
            const copy = mail.get(r.copyId);
            if (copy && (copy.active || carried.has(copy.id))) {
                copies.set(copy.id, r);
                continue;
            }
            if (!needsAction(delivery(r))) continue;
        }
        if (d.letterId && d.state === 'SENDING') sending.set(d.letterId, r);
        if (d.state === 'DRAFT') {
            if (d.createdBy === personId) myDraftCount++;
            draftCount++;
            const linked = d.letterId ?? d.regardingLetterId;
            if (linked) {
                if (!drafts.has(linked)) drafts.set(linked, []);
                drafts.get(linked)!.push(r);
            }
            if (filter !== 'DRAFTS' && !(filter === 'ALL' && !linked)) continue;
        } else if (filter === 'ATTENTION') {
            if (!needsAction(delivery(r))) continue;
        } else if (filter !== 'ALL' && filter !== 'MAIL') continue;
        if (r.inScope && (r.textMatch || r.numberMatch))
            rows.push({ kind: 'dispatch', id: r.id, key: 'dispatch:' + r.id, date: r.date, dispatch: d,
                ...(d.state !== 'DRAFT' && { delivery: delivery(r) }) });
    }

    if (filter === 'ALL' || filter === 'LETTERS' || filter === 'ATTENTION') for (const l of letters) {
        const m = l.mailId ? mail.get(l.mailId) : undefined;
        const linked = drafts.get(l.id) ?? [];
        const d = linked.find(item => item.data.letterId === l.id);
        const active = sending.get(l.id);
        const send = active ?? (m && copies.get(m.id));
        if (filter === 'ATTENTION' && (!send || !needsAction(delivery(send)))) continue;
        if (!l.inScope || !(l.textMatch || m?.textMatch || linked.some(item => item.textMatch) || send?.textMatch)) continue;
        rows.push({ kind: 'letter', id: l.id, key: 'letter:' + l.id, letter: l.data,
            ...(send && { delivery: delivery(send) }),
            date: active?.date ?? m?.date ?? endOfDay(l.data.registrationDate || l.data.creationDate),
            ...(m && { envelope: { id: m.id, date: m.date, ...m.data } }),
            ...(hasMail && { draftCount: linked.length }),
            ...(hasMail && request.letterId && { drafts: linked.sort((a,b) => b.date.localeCompare(a.date) || b.id-a.id)
                .map(item => ({ id: item.id, date: item.date, ...item.data })) }),
            ...(hasMail && request.letterId && { regardingMails: [...mail.values()]
                .filter(item => item.active && item.data.regardingLetterId === l.id)
                .sort((a,b) => b.date.localeCompare(a.date) || b.id-a.id)
                .map(item => ({ id: item.id, date: item.date, ...item.data })) }),
            ...(d && { draft: { id: d.id, date: d.date, ...d.data } }),
        });
    }

    if (filter === 'ALL' || filter === 'MAIL' || filter === 'ATTENTION') {
        const threads = new Map<string, Extract<Row, { kind: 'mail' }>>();
        for (const m of mail.values()) {
            const send = copies.get(m.id);
            if (carried.has(m.id) || !m.active || !(m.inScope || send?.inScope) || !(m.textMatch || send?.textMatch || send?.numberMatch)) continue;
            const status = send && delivery(send);
            const action = needsAction(status);
            if (filter === 'ATTENTION' && !m.attention && !action) continue;
            // Każda nierozstrzygnięta wysyłka musi mieć własną akcję, nawet w starszej wiadomości.
            const prev = threads.get(m.thread);
            const next = { kind: 'mail' as const, id: m.id, key: 'mail:' + m.id, date: m.date,
                mail: m.data, ...(status && { delivery: status }), messagesInThread: 1 };
            if (filter === 'ATTENTION' && action) {
                rows.push(next);
                continue;
            }
            next.messagesInThread += prev?.messagesInThread ?? 0;
            if (!prev || compare(next, prev) < 0) threads.set(m.thread, next);
            else prev.messagesInThread++;
        }
        rows.push(...threads.values());
    }

    const page = rows.filter(r => !cursor || compare(r, cursor) > 0).sort(compare);
    const last = page[49];
    return { rows: page.slice(0, 50), nextCursor: page.length > 50 ? { date: last.date, kind: last.kind, id: last.id } : null,
        ...(hasMail && { myDraftCount, draftCount }) };
}
