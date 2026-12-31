import type { Address } from '../mailDispatches/dispatchRules';

export type Identity = { personId: number; contractId: number; fidmanContractId: number };
export type Input = Identity & {
    view: 'contract' | 'general' | 'sent';
    searchText?: string;
    page?: number;
    messageId: number;
    part: string;
    targetContractId: number;
    draftId: number;
    version: number;
    index: number;
    kind: 'NEW' | 'REPLY' | 'REPLY_ALL' | 'FORWARD';
    sourceMailId?: number;
    subject?: string;
    bodyText?: string;
    to?: Address[];
    cc?: Address[];
    selection?: { key: string; version?: string; refresh?: boolean }[];
    uploadId: string;
    filename: string;
    contentType: string;
    base64: string;
};
type Rule = (value: any) => boolean;
const id: Rule = (value) => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const optional =
    (rule: Rule): Rule =>
    (v) =>
        v === undefined || rule(v);
const text =
    (max: number): Rule =>
    (v) =>
        typeof v === 'string' && v.length <= max;
const schema =
    (fields: Record<string, Rule>): Rule =>
    (v) =>
        !!v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        Object.keys(v).every((k) => Object.prototype.hasOwnProperty.call(fields, k)) &&
        Object.entries(fields).every(([k, rule]) => rule(v[k]));
const list =
    (item: Rule): Rule =>
    (v) =>
        Array.isArray(v) && v.length <= 150 && v.every(item);
const recipients = optional(list(schema({ address: text(254), name: text(255) })));
const message = { messageId: id };
const draft = { draftId: id };
const change = { ...draft, version: id };
const search = { searchText: optional(text(200)) };
const upload = /^[a-zA-Z0-9_-]{1,80}$/;
const operations: Record<string, Record<string, Rule>> = {
    state: {},
    refresh: {},
    addresses: search,
    threads: { view: (v) => v === 'contract' || v === 'general' || v === 'sent', page: optional(id), ...search },
    thread: message,
    read: message,
    assign: { ...message, targetContractId: id },
    attachment: { ...message, part: (v) => text(100)(v) && /^\d+(\.\d+)*$/.test(v) },
    drafts: {},
    'draft/get': draft,
    'draft/files': draft,
    'draft/remove': change,
    'draft/send': change,
    'draft/create': { kind: (v) => ['NEW', 'REPLY', 'REPLY_ALL', 'FORWARD'].includes(v), sourceMailId: optional(id) },
    'draft/file': { ...change, index: (v) => Number.isSafeInteger(v) && v >= 0 },
    'draft/save': {
        ...change,
        subject: optional(text(500)),
        bodyText: optional(text(16_777_215)),
        to: recipients,
        cc: recipients,
        selection: optional(
            list(
                schema({
                    key: (v) => text(256)(v) && /^(?:(?:DRIVE|UPLOAD):[\w-]+|MAIL:\d+(?:\.\d+)*)$/.test(v),
                    version: optional(text(100)),
                    refresh: optional((v) => typeof v === 'boolean'),
                }),
            ),
        ),
    },
    'draft/upload': {
        ...change,
        uploadId: (v) => typeof v === 'string' && upload.test(v),
        filename: (v) => text(255)(v) && !!v.trim() && !/[\\/\x00-\x1f\x7f]/.test(v),
        contentType: (v) => text(150)(v) && /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(v),
        base64: (v) =>
            text(4 * Math.ceil((25 * 1024 * 1024) / 3))(v) && !!v && v.length % 4 === 0 && !/[^a-zA-Z0-9+/=]/.test(v),
    },
};
export default class FidmanMailValidator {
    static readonly routes = Object.keys(operations);
    static valid(op: string, value: any): value is Input {
        return (
            Object.prototype.hasOwnProperty.call(operations, op) &&
            schema({ personId: id, contractId: id, fidmanContractId: id, ...operations[op] })(value) &&
            (op !== 'draft/create' || (value.kind === 'NEW') === (value.sourceMailId === undefined))
        );
    }
}
