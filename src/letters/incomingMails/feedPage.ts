import type { Address, State, Snapshot } from '../mailDispatches/dispatchRules';
import type { LetterMailReason, MailLetter } from '../letterMails';

export type FeedKind = 'letter' | 'mail' | 'dispatch';
export type Cursor = { date: string; kind: FeedKind; id: number };
export type FeedFilter = 'ALL' | 'LETTERS' | 'MAIL' | 'DRAFTS' | 'ATTENTION' | 'HIDDEN' | 'TRASH';
export type FeedRequest = {
    filter: FeedFilter; letterId?: number; contractId?: number; projectOurId?: string; caseId?: number;
    searchText?: string; cursor?: Cursor;
    direction?: 'IN' | 'OUT'; dateFrom?: string; dateTo?: string; withoutLetter?: boolean;
    /** Filtry, które mają sens tylko dla pism: ustawione wykluczają maile i wysyłki. */
    /** „Moje projekty”; listę projektów osoby ustala serwer (`projectOurIds`). */
    mine?: boolean; projectOurIds?: string[];
    onlyLetters?: boolean;
    statuses?: string[]; entityIds?: number[]; documentation?: 'APPROVED' | 'REMAINING';
    /** Pozycje tej samej sprawy albo powiązane bezpośrednio, od najstarszej, bez pozostałych filtrów. */
    related?: { kind: FeedKind; id: number; mode: 'CASE' | 'DIRECT' };
    /** Sprawy z tablicy: jedna sprawa albo stan przypisania; wiersze niosą wtedy `topics`. */
    topicId?: number; topics?: 'ALL' | 'ANY' | 'NONE';
};

/** Kto i kiedy zdjął pozycję z „Do przejrzenia” (dla wszystkich). */
type Reviewed = { reviewedAt?: string | null; reviewedByName?: string | null };
type Letter = { number: string | null; description: string | null; status: string | null; isOur: number;
    registrationDate: string | null; creationDate: string | null } & Reviewed;
/** Kontrakt i sprawa pozycji bez pisma; szczegóły dociąga feedContext tylko dla zwracanej strony. */
type ContextIds = { contextContractId?: number | null; contextCaseId?: number | null; projectOurId?: string | null };
/** `letters`: pisma maila, także odziedziczone w rozmowie (THREAD). */
type Mail = ContextIds & Reviewed & { to?: string | null; cc?: string | null; letters?: MailLetter[]; subject: string; from: string; snippet: string; direction: 'IN' | 'OUT'; mailboxId: number };
type Dispatch = ContextIds & { fromAddress?: string; caseName?: string | null; caseNumber?: number | string | null;
    contractNumber?: string | null; contractName?: string | null; letterDescription?: string | null; regardingLetterDescription?: string | null;
    kind?: string; to?: Address[]; cc?: Address[]; createdAt?: string; updatedAt?: string;
    regardingLetterId?: number | null; regardingLetterNumber?: string | null; letterNumber?: string | null;
    caseId?: number | null; contractId?: number | null; version?: number; isByAgent?: number; updatedBy?: number;
    editor?: string; deletedBy?: number; deletedByName?: string; deletedAt?: string | null; attempt?: number; subject: string; mailboxId: number; state: State; copyState: Snapshot['copyState'];
    createdBy: number | null; author: string | null; letterId: number | null };
/** Pola łączące pozycje, odczytywane tylko dla „Pokaż powiązane” i spraw z tablicy. */
export type Links = { cases?: string | number | null; project?: number; contract?: number | null; related?: string | null; response?: string | null; mails?: string | null;
    letter?: number | null; regarding?: number | null; replies?: number | null; source?: number | null };
type Source = { id: number; inScope: number; textMatch: number; links?: Links | null };
export type Candidate = Source & (
    | { kind: 'letter'; mailId: number | null; attention?: number | null; data: Letter }
    | { kind: 'mail'; date: string; thread: string; hiddenBy?: number; hiddenByName?: string; hiddenAt?: string; attention: number; active: number; carried?: number; data: Mail }
    | { kind: 'dispatch'; date: string; copyId: number | null; sentAt?: string | null; numberMatch: number | null; data: Dispatch }
);

type Envelope = Mail & { id: number; date: string };
type Marker = Dispatch & { id: number; date: string };
type Delivery = Pick<Marker, 'mailboxId' | 'attempt' | 'id' | 'state' | 'copyState'> & { sentAt: string | null };
const needsAction = (d?: Delivery) => d?.state === 'TO_CLARIFY' || d?.copyState === 'FAILED';
export type Row = Cursor & { key: string; delivery?: Delivery } & (
    | { kind: 'letter'; letter: Letter; attention?: true; envelope?: Envelope; draft?: Marker; drafts?: Marker[]; /** Pozostałe maile pisma, z powodem. */ regardingMails?: (Envelope & { role: LetterMailReason })[]; draftCount?: number }
    | { kind: 'mail'; mail: Mail; attention?: true; hiddenBy?: number; hiddenByName?: string; hiddenAt?: string; messagesInThread: number }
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

const warsawDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' });

const mailOf = (r: Candidate) => r.kind === 'mail' ? r.id : r.kind === 'letter' ? r.mailId : r.copyId;
/** Pismo z kopertą, kopią wysyłki i drugim pismem z tej samej koperty to jedno zdarzenie. */
const sameEvent = (a: Candidate, b: Candidate) => a === b || (mailOf(a) != null && mailOf(a) === mailOf(b));
const letterIds = (r: Candidate) => r.kind === 'mail' ? (r.data.letters ?? []).map(l => l.id) : [r.links?.letter, r.links?.regarding, r.links?.replies];
function pointsTo(a: Candidate, b: Candidate) {
    if (b.kind === 'letter') {
        if (a.kind !== 'letter') return letterIds(a).some(id => id === b.id);
        const number = String(b.data.number ?? '').trim();
        return !!number && a.links?.project === b.links?.project && [a.links?.related, ...(a.links?.response ?? '').split(/[,;]/)]
            .some(reference => reference?.trim() === number);
    }
    return b.kind === 'mail' && (a.kind === 'mail' ? a.thread === b.thread : a.links?.source === b.id);
}

export function relatedKeys(input: Candidate[], { kind, id }: Pick<Cursor, 'kind' | 'id'>) {
    const key = (r: Candidate) => r.kind + ':' + r.id;
    const anchor = input.find(r => r.kind === kind && r.id === id);
    if (!anchor) return { DIRECT: new Set<string>(), CASE: new Set<string>() };
    const events = (rows: Candidate[]) => {
        const mails = new Set(rows.map(mailOf));
        const members = new Set(rows);
        return input.filter(r => members.has(r) || (mailOf(r) != null && mails.has(mailOf(r))));
    };
    const group = events([anchor]);
    const direct = events(input.filter(r => group.some(g => sameEvent(g, r) || pointsTo(g, r) || pointsTo(r, g))));
    const cases = (r: Candidate) => String(r.links?.cases ?? '').split(',').filter(Boolean);
    const letters = new Map(input.flatMap(r => r.kind === 'letter' ? [[r.id, r] as const] : []));
    // Mail i szkic bez własnej sprawy należą do sprawy swojego pisma.
    const effective = (r: Candidate) => cases(r).length || r.kind === 'letter' ? cases(r)
        : letterIds(r).flatMap(letter => letter && letters.has(letter) ? cases(letters.get(letter)!) : []);
    const own = new Set(group.flatMap(effective));
    return { DIRECT: new Set(direct.map(key)),
        CASE: new Set([...direct, ...events(input.filter(r => effective(r).some(item => own.has(item))))].map(key)) };
}

export function feedPage(input: Candidate[], request: FeedRequest, personId: number, hasMail: boolean) {
    const { filter, cursor, direction, dateFrom, dateTo, withoutLetter, related } = request;
    const letterOnly = !!(request.statuses?.length || request.entityIds?.length || request.documentation);
    // Kryteria pism (daty, status, odbiorca) sprawdza SQL rejestru; tu to samo dla maili i wysyłek.
    function fits(rowDirection: 'IN' | 'OUT' | undefined, date: string, linkedLetter: unknown) {
        const day = (dateFrom || dateTo) && warsawDay.format(new Date(date));
        return !letterOnly && !(withoutLetter && linkedLetter) && (!direction || rowDirection === direction)
            && !(day && ((dateFrom && day < dateFrom) || (dateTo && day > dateTo)));
    }
    const newestFirst = (a: Cursor, b: Cursor) => related ? compare(b, a) : compare(a, b);
    const rows: Row[] = [];
    const letters = input.filter((r): r is Extract<Candidate, { kind: 'letter' }> => r.kind === 'letter');
    // Pismo spoza zawężenia nie przychodzi z bazy, więc o jego kopercie mówi sam mail.
    const carried = new Set([...letters.map(l => l.mailId), ...input.flatMap(r => r.kind === 'mail' && r.carried ? [r.id] : [])]);
    type Send = Extract<Candidate, { kind: 'dispatch' }>;
    const mail = new Map<number, Extract<Candidate, { kind: 'mail' }>>();
    const drafts = new Map<number, Send[]>();
    const sending = new Map<number, Send>();
    const copies = new Map<number, Send>();
    const delivery = (r: Send) => ({ id: r.id, attempt: r.data.attempt, mailboxId: r.data.mailboxId, state: r.data.state, copyState: r.data.copyState, sentAt: r.sentAt ?? null });
    let myDraftCount = 0, draftCount = 0;
    for (const r of input) if (hasMail && r.kind === 'mail') {
        if (r.hiddenAt) {
            if (filter === 'HIDDEN' && r.active && r.inScope && r.textMatch && fits(r.data.direction, r.date, r.data.letters?.length))
                rows.push({ kind: 'mail', id: r.id, key: 'mail:' + r.id, date: r.date, mail: r.data,
                    hiddenAt: r.hiddenAt, hiddenBy: r.hiddenBy, hiddenByName: r.hiddenByName, messagesInThread: 1 });
        } else mail.set(r.id, r);
    }
    for (const r of input) {
        if (!hasMail || r.kind !== 'dispatch') continue;
        const d = r.data;
        if (d.deletedAt) {
            if (filter === 'TRASH' && d.state === 'DRAFT' && r.inScope && (r.textMatch || r.numberMatch) && fits(undefined, d.deletedAt, d.regardingLetterId))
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
            // Szkic wysyłki samego pisma jest znacznikiem w wierszu pisma, mail o piśmie ma własny wiersz.
            if (filter !== 'DRAFTS' && !(filter === 'ALL' && !d.letterId)) continue;
        } else if (filter === 'ATTENTION') {
            if (!needsAction(delivery(r))) continue;
        } else if (filter !== 'ALL' && filter !== 'MAIL') continue;
        if (r.inScope && (r.textMatch || r.numberMatch) && fits(d.state === 'DRAFT' ? undefined : 'OUT', r.date, d.letterId ?? d.regardingLetterId))
            rows.push({ kind: 'dispatch', id: r.id, key: 'dispatch:' + r.id, date: r.date, dispatch: d,
                ...(d.state !== 'DRAFT' && { delivery: delivery(r) }) });
    }

    if (filter === 'ALL' || filter === 'LETTERS' || filter === 'ATTENTION') for (const l of letters) {
        if (withoutLetter || (direction && direction !== (l.data.isOur ? 'OUT' : 'IN'))) continue;
        const m = l.mailId ? mail.get(l.mailId) : undefined;
        const linked = drafts.get(l.id) ?? [];
        const d = linked.find(item => item.data.letterId === l.id);
        const active = sending.get(l.id);
        const send = active ?? (m && copies.get(m.id));
        if (filter === 'ATTENTION' && !l.attention && !(send && needsAction(delivery(send)))) continue;
        if (!l.inScope || !(l.textMatch || m?.textMatch || linked.some(item => item.textMatch) || send?.textMatch)) continue;
        rows.push({ kind: 'letter', id: l.id, key: 'letter:' + l.id, letter: l.data, ...(hasMail && l.attention && { attention: true as const }),
            ...(send && { delivery: delivery(send) }),
            date: active?.date ?? m?.date ?? endOfDay(l.data.registrationDate || l.data.creationDate),
            ...(m && { envelope: { id: m.id, date: m.date, ...m.data } }),
            ...(hasMail && { draftCount: linked.length }),
            ...(hasMail && request.letterId && { drafts: linked.sort((a,b) => b.date.localeCompare(a.date) || b.id-a.id)
                .map(item => ({ id: item.id, date: item.date, ...item.data })) }),
            ...(hasMail && request.letterId && { regardingMails: [...mail.values()]
                .flatMap(item => {
                    const link = item.id !== l.mailId && item.data.letters?.find(linkedTo => linkedTo.id === l.id);
                    // Mail niosący pismo zostaje przy nim także po usunięciu ze skrzynki, tak jak koperta.
                    return link && (item.active || link.role === 'CARRIES') ? [{ id: item.id, date: item.date, ...item.data, role: link.role }] : [];
                })
                .sort((a,b) => b.date.localeCompare(a.date) || b.id-a.id) }),
            ...(d && { draft: { id: d.id, date: d.date, ...d.data } }),
        });
    }

    if (filter === 'ALL' || filter === 'MAIL' || filter === 'ATTENTION') {
        const threads = new Map<string, Extract<Row, { kind: 'mail' }>>();
        for (const m of mail.values()) {
            const send = copies.get(m.id);
            if (carried.has(m.id) || !m.active || !(m.inScope || send?.inScope) || !(m.textMatch || send?.textMatch || send?.numberMatch)
                || !fits(m.data.direction, m.date, m.data.letters?.length)) continue;
            const status = send && delivery(send);
            const action = needsAction(status);
            if (filter === 'ATTENTION' && !m.attention && !action) continue;
            // Każda nierozstrzygnięta wysyłka musi mieć własną akcję, nawet w starszej wiadomości.
            const prev = threads.get(m.thread);
            const next = { kind: 'mail' as const, id: m.id, key: 'mail:' + m.id, date: m.date,
                mail: m.data, ...(status && { delivery: status }), ...(m.attention && { attention: true as const }), messagesInThread: 1 };
            // W powiązanych każda wiadomość stoi we własnym miejscu na osi czasu.
            if (related || (filter === 'ATTENTION' && action)) {
                rows.push(next);
                continue;
            }
            next.messagesInThread += prev?.messagesInThread ?? 0;
            if (!prev || compare(next, prev) < 0) threads.set(m.thread, next);
            else prev.messagesInThread++;
        }
        rows.push(...threads.values());
    }

    const keys = related && relatedKeys(input, related);
    const found = keys ? rows.filter(r => keys[related.mode].has(r.key)) : request.onlyLetters ? rows.filter(r => r.kind === 'letter') : rows;
    const page = found.filter(r => !cursor || newestFirst(r, cursor) > 0).sort(newestFirst);
    const last = page[49];
    return { rows: page.slice(0, 50), nextCursor: page.length > 50 ? { date: last.date, kind: last.kind, id: last.id } : null,
        total: found.length,
        ...(keys && { relatedCounts: { CASE: rows.filter(r => keys.CASE.has(r.key)).length, DIRECT: rows.filter(r => keys.DIRECT.has(r.key)).length } }),
        ...(hasMail && { myDraftCount, draftCount }) };
}
