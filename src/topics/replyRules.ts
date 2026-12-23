/**
 * "Czy pismo czeka na naszą odpowiedź" - jedna reguła dla kart, kolejki i uwag.
 * Przeniesione z radaru SB (tooling/plan-radar/lib/ps.mjs: matchPsReplies, psLetterState).
 */
export type ReplyLetter = {
    id: number;
    isOur: boolean;
    number: string | null;
    description: string;
    status: string;
    /** Daty 'YYYY-MM-DD'. */
    registrationDate: string | null;
    creationDate: string | null;
    lastUpdated: string | null;
    lastEventDate: string | null;
    responseIKNumber: string | null;
    relatedLetterNumber: string | null;
    contractId: number;
};

const DAY_MS = 86_400_000;
const RECENT_DAYS = 14;
const MISSING_REPLY_DAYS = 90;
const REPLY_WINDOWS = new Map([['zarejestrowany', 60], ['wymaga odpowiedzi', 180]]);

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/Ł/g, 'L').toLowerCase();

const noticePrefix = String.raw`(pz|wz|powiadomieni[eau]\s+zamawiajacego|wezwani[eau](?:\s+zamawiajacego)?)`;
const noticeNumber = String.raw`(\d+)\s*[/-]\s*(\d{4})\b`;
const noticePattern = new RegExp(String.raw`\b${noticePrefix}[\s.:-]*(?:nr\.?\s*)?${noticeNumber}`, 'g');
const replyNoticePattern = new RegExp(String.raw`\bna\s+${noticePattern.source}`, 'g');
const replyNamedNoticePattern = new RegExp(String.raw`\bna\s+(powiadomieni[eau])(?:\s+[a-z][a-z-]*){0,5}\s+nr\.?\s*${noticeNumber}`, 'g');
const noticeAtStart = new RegExp(String.raw`^${noticePrefix}(?=\b|\d)`);
const noticeType = (prefix: string) => (prefix === 'pz' || prefix.startsWith('powiadom') ? 'pz' : 'wz');
const matches = (text: string, pattern: RegExp) => Array.from(text.matchAll(pattern));

function noticeKey([, prefix, serial, year]: RegExpMatchArray) {
    return `${noticeType(prefix)}${serial.replace(/^0+(?=\d)/, '')}/${year}`;
}

function noticeOf(p: ReplyLetter) {
    if (p.isOur) return null;
    const prefix = norm(p.number?.trim() || '').match(noticeAtStart)?.[1] || norm(p.description.trim()).match(noticeAtStart)?.[1];
    return prefix ? noticeType(prefix) : null;
}

function exactNumber(text: string | null) {
    const value = text?.trim();
    if (!value) return null;
    const match = matches(norm(value), noticePattern)[0];
    return match?.[0].length === value.length ? noticeKey(match) : value;
}

function typedLetterNumber(p: ReplyLetter) {
    const value = exactNumber(p.number);
    if (/^(pz|wz)\d+\/\d{4}$/.test(value || '')) return value;
    const match = noticeOf(p) && matches(norm(p.description), noticePattern)[0];
    return match ? noticeKey(match) : null;
}

/** Pisma przychodzące -> nasze pisma, które na nie odpowiadają. */
export function matchReplies<T extends ReplyLetter>(letters: T[]): Map<T, T[]> {
    const incoming = new Map<string, T[]>();
    const outgoing = new Map<string, T[]>();
    for (const p of letters) {
        // Numer z opisu powiadomienia zastępuje wspólny znak sprawy z pola number.
        const key = (!p.isOur && typedLetterNumber(p)) || exactNumber(p.number);
        if (!key) continue;
        const index = p.isOur ? outgoing : incoming;
        const list = index.get(key);
        if (list) list.push(p);
        else index.set(key, [p]);
    }
    const uniqueMatch = (candidates: T[] = [], contractId: number) => {
        const local = candidates.filter((p) => p.contractId === contractId);
        const found = local.length ? local : candidates;
        return found.length === 1 ? found[0] : null;
    };
    const answers = new Map<T, T[]>();
    const addReply = (p: T, reply: T) => {
        const replies = answers.get(p);
        if (!replies) answers.set(p, [reply]);
        else if (!replies.includes(reply)) replies.push(reply);
    };
    for (const reply of letters) {
        if (!reply.isOur) continue;
        const description = norm(reply.description);
        const described = description.match(/\b(?:odpowiedz|odpowiedzi|odp\.)\s+na\s+([\s\S]+)/)?.[1] || '';
        const refs = new Set(
            [...matches(described, noticePattern), ...matches(description, replyNoticePattern), ...matches(description, replyNamedNoticePattern)].map(noticeKey)
        );
        const related = exactNumber(reply.relatedLetterNumber);
        if (related) refs.add(related);
        for (const key of Array.from(refs)) {
            const p = uniqueMatch(incoming.get(key), reply.contractId);
            if (p) addReply(p, reply);
        }
    }
    for (const p of letters) {
        if (p.isOur) continue;
        const key = exactNumber(p.responseIKNumber);
        const reply = key ? uniqueMatch(outgoing.get(key), p.contractId) : null;
        if (reply) addReply(p, reply);
    }
    return answers;
}

const age = (date: string | null, today: string) => (date ? (Date.parse(today) - Date.parse(date)) / DAY_MS : NaN);
const within = (days: number, limit: number) => days >= 0 && days <= limit;
const latest = (dates: (string | null)[]) => dates.filter(Boolean).sort().pop() || null;
const changed = (p: ReplyLetter) => latest([p.lastUpdated, p.lastEventDate, p.creationDate, p.registrationDate]);
const isSent = (p: ReplyLetter) => p.isOur && /^wyslan[yae]$/.test(norm(p.status).trim());
const isDraft = (p: ReplyLetter) => p.isOur && /^(?:created|utworzony|do poprawy|zatwierdzony|zmieniony|nie\s*wyslan[yae])$/.test(norm(p.status).trim());

export type ReplyState<T> = {
    needsReply: boolean;
    /** Projekt odpowiedzi niezmieniany od ponad 14 dni. */
    staleDraft?: T;
    /** PS mówi "Odpowiedź wysłana", a w rejestrze nie ma naszego pisma. */
    missingReply?: boolean;
    /** Okno (w dniach), poza które wypadło pismo bez odpowiedzi. */
    old?: number;
};

export function replyState<T extends ReplyLetter>(p: T, replies: T[], today: string): ReplyState<T> {
    if (p.isOur) return { needsReply: false };
    const status = norm(p.status).trim();
    const limit = REPLY_WINDOWS.get(status);
    const days = age(p.registrationDate, today);
    const current = limit === undefined || within(days, limit);
    const notice = noticeOf(p);
    const qualified = status === 'wymaga odpowiedzi' || (status === 'zarejestrowany' && Boolean(notice));
    const needsReply = qualified && current;
    const sent = replies.some(isSent);
    const drafts = replies.filter(isDraft);
    if (!sent && drafts.length) {
        const updated = latest(drafts.map(changed));
        return { needsReply, staleDraft: age(updated, today) > RECENT_DAYS ? drafts.find((r) => changed(r) === updated) : undefined };
    }
    if (status === 'nie wymaga odpowiedzi' || sent) return { needsReply: false };
    if (status === 'odpowiedz wyslana') {
        const missing = Boolean(notice) && !replies.length && within(days, MISSING_REPLY_DAYS);
        return { needsReply: missing, missingReply: missing };
    }
    if (limit === undefined) return { needsReply: false };
    if (!current) return { needsReply: false, old: qualified && days > limit ? limit : undefined };
    return { needsReply };
}
