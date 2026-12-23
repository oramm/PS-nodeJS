const maxOffset = 10_000_000;
const maxBytes = 1_048_576;
const filePattern = /^[A-Za-z0-9_-]{1,160}$/;
const versionPattern = /^[a-f0-9]{64}$/;

export function documentPilotEnabled(contracts: {contractId: number}[] | undefined, personId: number): boolean {
    return personId === 125 && contracts?.length === 2 && contracts.some(c => c.contractId === 186) && contracts.some(c => c.contractId === 188);
}

type DocumentRequest = {offset: number; path: string; fileId?: string; version?: string};

export function documentRequest(params: Record<string, string>): DocumentRequest | undefined {
    const {offset, fileId, version} = params;
    if (!/^(0|[1-9]\d{0,7})$/.test(offset) || Number(offset) > maxOffset) return;
    if (fileId === undefined && version === undefined) {
        return {offset: Number(offset), path: '/documents/list/' + offset};
    }
    if (!fileId || !filePattern.test(fileId) || !version || !versionPattern.test(version)) return;
    return {offset: Number(offset), fileId, version, path: '/documents/read/' + fileId + '/' + version + '/' + offset};
}

// Limit decoded bytes even for chunked or compressed responses. Never include a bad payload in errors.
export async function readDocumentBody(response: Response, limit = maxBytes) {
    if (!response.body) throw new Error('body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let size = 0;
    let body = '';
    try {
        if (Number(response.headers.get('content-length')) > limit) throw new Error('length');
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw new Error('length');
            body += decoder.decode(value, {stream:true});
        }
        return JSON.parse(body + decoder.decode()) as Record<string, unknown>;
    } finally {
        await reader.cancel();
    }
}

function name(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw new Error('name');
    return value;
}

/** Wspólne pola dokumentu z listy; rodzaj sprawy ocenia trasa. */
export function documentItem(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('item');
    const {fileId, version, name: title, mimeType, readable} = input as Record<string, unknown>;
    if (typeof fileId !== 'string' || !filePattern.test(fileId) ||
        (version !== null && (typeof version !== 'string' || !versionPattern.test(version))) ||
        typeof mimeType !== 'string' || !mimeType || mimeType.length > 256 ||
        typeof readable !== 'boolean' || (readable && !version)) {
        throw new Error('metadata');
    }
    return {fileId, version, name:name(title), mimeType, readable};
}

function item(input: unknown) {
    const row = documentItem(input);
    const {caseType} = input as Record<string, unknown>;
    if (typeof caseType !== 'number' || ![75,111,19].includes(caseType)) throw new Error('metadata');
    return {...row, caseType};
}

export function documentPage(request: DocumentRequest, row: Record<string, unknown>, readItem: (input: unknown) => object = item) {
    const {offset, total, next, section} = row;
    if (offset !== request.offset || typeof total !== 'number' || !Number.isSafeInteger(total) ||
        total < request.offset || total > maxOffset) throw new Error('range');
    const checkNext = (length: number) => {
        const end = request.offset + length;
        if (end > total || (end < total && !length) || next !== (end === total ? null : end)) throw new Error('next');
    };
    if (!request.fileId) {
        const {items, skipped, incomplete} = row;
        if (section !== 'documents' || !Array.isArray(items) || items.length > 30 ||
            typeof incomplete !== 'boolean' || typeof skipped !== 'number' || !Number.isSafeInteger(skipped) || skipped < 0) {
            throw new Error('list');
        }
        checkNext(items.length);
        return {section, offset, total, next, incomplete, skipped, items:items.map(row => readItem(row))};
    }
    const {fileId, version, text} = row;
    if (section !== 'document' || fileId !== request.fileId || version !== request.version ||
        typeof text !== 'string' || !text.length || text.length > 12_000 ||
        /[\uD800-\uDFFF]/u.test(text)) throw new Error('document');
    checkNext(text.length);
    return {section, fileId, version, fileName:name(row.fileName), offset, total, next, text};
}
