import {
    attachmentsFromBodyStructure,
    attachmentsJson,
    collisionMessageId,
    computeThreadKey,
    contentHash,
    extractHeader,
    htmlToSearchText,
    normalizeMessageId,
    parseReferences,
    syntheticMessageId,
} from '../mailHeaders';

describe('normalizeMessageId', () => {
    test('doklada nawiasy, usuwa spacje, pusty daje null', () => {
        expect(normalizeMessageId(' abc@x ')).toBe('<abc@x>');
        expect(normalizeMessageId('<abc@x>')).toBe('<abc@x>');
        expect(normalizeMessageId('  ')).toBeNull();
        expect(normalizeMessageId(undefined)).toBeNull();
    });
    test('zbyt dlugi zamienia sie na stabilny skrot miesczacy sie w kolumnie', () => {
        const long = `<${'a'.repeat(400)}@x>`;
        const id = normalizeMessageId(long)!;
        expect(id.length).toBeLessThanOrEqual(255);
        expect(normalizeMessageId(long)).toBe(id);
    });
});

describe('parseReferences', () => {
    test('zawijane i wielokrotne naglowki, bez powtorzen', () => {
        expect(parseReferences('<a@x>\r\n <b@x> <a@x>')).toEqual(['<a@x>', '<b@x>']);
        expect(parseReferences(['<a@x>', '<c@x>'])).toEqual(['<a@x>', '<c@x>']);
        expect(parseReferences(null)).toEqual([]);
    });
    test('extractHeader rozwija zawiniecia', () => {
        expect(extractHeader(Buffer.from('References: <a@x>\r\n <b@x>\r\nX-Other: 1\r\n'), 'references')).toBe('<a@x> <b@x>');
    });
});

describe('ThreadKey', () => {
    const base = { messageId: '<m@x>', references: [] as string[] };
    test('kolejnosc: rodzic znany, References[0], In-Reply-To, wlasny Message-ID', () => {
        expect(computeThreadKey({ ...base, inReplyTo: '<p@x>', references: ['<r@x>'], parentThreadKey: '<t@x>' })).toBe('<t@x>');
        expect(computeThreadKey({ ...base, inReplyTo: '<p@x>', references: ['<r@x>'] })).toBe('<r@x>');
        expect(computeThreadKey({ ...base, inReplyTo: '<p@x>' })).toBe('<p@x>');
        expect(computeThreadKey(base)).toBe('<m@x>');
    });
});

describe('klucze tozsamosci', () => {
    const input = { date: '2026-01-02T03:04:05Z', from: 'a@x', subject: 'Temat', size: 10, mailboxId: 1, folder: 'INBOX', uidValidity: '5', uid: 7 };
    test('syntetyczny Message-ID jest stabilny i zalezy od polozenia', () => {
        expect(syntheticMessageId(input)).toBe(syntheticMessageId({ ...input }));
        expect(syntheticMessageId(input)).not.toBe(syntheticMessageId({ ...input, uid: 8 }));
        expect(syntheticMessageId(input)).toMatch(/@ps\.no-message-id>$/);
    });
    test('odcisk tresci nie zalezy od rozmiaru (kopia w INBOX i Sent rozni sie naglowkami)', () => {
        const a = contentHash({ from: 'A@x', date: input.date, subject: ' Temat ' });
        expect(contentHash({ from: 'a@x', date: input.date, subject: 'temat' })).toBe(a);
        expect(contentHash({ from: 'a@x', date: input.date, subject: 'inny' })).not.toBe(a);
    });
    test('klucz kolizji zalezy od polozenia', () => {
        expect(collisionMessageId('<a>', 1, '5', 7)).not.toBe(collisionMessageId('<a>', 1, '5', 8));
    });
});

describe('attachmentsFromBodyStructure', () => {
    const tree = {
        type: 'multipart/mixed',
        childNodes: [
            {
                part: '1', type: 'multipart/alternative',
                childNodes: [
                    { part: '1.1', type: 'text/plain', parameters: { charset: 'UTF-8' }, size: 20 },
                    {
                        part: '1.2', type: 'multipart/related',
                        childNodes: [
                            { part: '1.2.1', type: 'text/html', parameters: { charset: 'windows-1250' }, size: 90 },
                            { part: '1.2.2', type: 'image/png', id: '<logo@x>', disposition: 'inline', size: 5 },
                        ],
                    },
                ],
            },
            { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'Zażółć gęślą.pdf' }, size: 1000 },
        ],
    };
    test('mixed > alternative, inline z cid, nazwa z polskimi znakami', () => {
        const s = attachmentsFromBodyStructure(tree);
        expect(s.textPart).toEqual({ part: '1.1', charset: 'utf-8', size: 20 });
        expect(s.htmlPart?.part).toBe('1.2.1');
        expect(s.attachments).toEqual([
            { part: '1.2.2', filename: 'zalacznik-1.2.2', contentType: 'image/png', size: 5, inline: true, cid: 'logo@x' },
            { part: '2', filename: 'Zażółć gęślą.pdf', contentType: 'application/pdf', size: 1000, inline: false },
        ]);
    });
    test('mail jednoczesciowy bez numeru czesci to czesc 1', () => {
        expect(attachmentsFromBodyStructure({ type: 'text/plain', size: 3 }).textPart?.part).toBe('1');
    });
    test('JSON zalacznikow nie jest ucinany: dluga lista dostaje truncated, nadal poprawny JSON', () => {
        const many = Array.from({ length: 5000 }, (_, i) => ({ part: String(i), filename: 'x'.repeat(60), contentType: 'a/b', size: 1, inline: false }));
        const parsed = JSON.parse(attachmentsJson(many)!);
        expect(parsed[parsed.length - 1]).toEqual({ truncated: true });
        expect(attachmentsJson([])).toBeNull();
    });
});

test('htmlToSearchText usuwa skrypty i znaczniki, dekoduje encje', () => {
    expect(htmlToSearchText('<style>p{}</style><p>Cześć&nbsp;&amp; <b>świat</b></p><script>x()</script>')).toBe('Cześć & świat');
});
