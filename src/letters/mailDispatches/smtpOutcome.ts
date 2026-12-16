import { Reason } from './dispatchRules';

export type Outcome = { result: Reason | 'ACCEPTED'; accepted: string[]; rejected: string[]; response: string };
type Reply = {
    code?: string; command?: string; responseCode?: number; response?: string; recipient?: string;
    rejectedErrors?: Reply[]; accepted?: string[]; rejected?: string[]
};

const negative = (r: Reply) => !!r.responseCode && r.responseCode >= 400 && r.responseCode < 600 &&
    r.response?.split(/\r?\n/).pop()?.startsWith(r.responseCode + ' ');

/** Sukces wyłącznie po końcowym 250. Sam kod dołączony do błędu gniazda nie stanowi odmowy. */
export function classifySmtpOutcome(reply: Reply, required: string[], all: string[]): Outcome {
    const response = (reply.response ?? '').slice(0, 500);
    const accepted = reply.accepted ?? [];
    const rejected = reply.rejected ?? [];
    const includes = (list: string[], address: string) => list.some(a => a.toLowerCase() === address.toLowerCase());
    if (!reply.code && /^250 /.test(reply.response?.split(/\r?\n/).pop() ?? '') && accepted.length &&
        all.every(a => includes(accepted, a) !== includes(rejected, a))) {
        return { result: required.every(a => includes(accepted, a)) ? 'ACCEPTED' : 'PARTIAL', response, accepted, rejected };
    }
    if (negative(reply) && (
        (reply.code === 'EENVELOPE' && reply.command === 'MAIL FROM') ||
        (reply.code === 'EMESSAGE' && reply.command === 'DATA') ||
        (reply.code === 'EENVELOPE' && reply.command === 'RCPT TO' &&
            all.every(a => reply.rejectedErrors?.some(e => e.recipient === a && e.code === 'EENVELOPE' && negative(e))))
    )) return { result: 'REJECTED', response, accepted: [], rejected: all };
    return { result: 'UNKNOWN', response, accepted, rejected };
}
