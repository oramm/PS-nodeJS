import {
    envelopeAddresses,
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
    test('pkt 1: odcisk tresci - te same naglowki, rozmiary 800 i 1000 bajtow z inna trescia albo zalacznikiem daja rozne odciski', () => {
        const date = new Date(input.date);
        const mail = { messageId: '<a@x>', from: 'a@x', date, subject: 'Temat', parts: [{ type: 'text/plain', bytes: Buffer.from('Tresc A') }], attachments: [{ filename: 'a.pdf', size: 600 }] };
        const a = contentHash(mail);
        expect(contentHash({ ...mail })).toBe(a);
        expect(contentHash({ ...mail, parts: [{ type: 'text/plain', bytes: Buffer.from('Tresc B') }] })).not.toBe(a);
        expect(contentHash({ ...mail, attachments: [{ filename: 'a.pdf', size: 800 }] })).not.toBe(a);
        expect(contentHash({ ...mail, messageId: '<b@x>' })).not.toBe(a);
    });
    test('r4 blad 1: odcisk z text/plain I text/html z typem, bez normalizacji tresci', () => {
        const date = new Date(input.date);
        const mail = (parts: Array<{ type: string; text: string }>) => contentHash({
            messageId: '<a@x>', from: 'a@x', date, subject: 'T', attachments: [],
            parts: parts.map(({ type, text }) => ({ type, bytes: Buffer.from(text) })),
        });
        // pusta czesc text/plain nie ukrywa roznicy w HTML
        expect(mail([{ type: 'text/plain', text: '' }, { type: 'text/html', text: '<a href="https://a">x</a>' }])).not.toBe(
            mail([{ type: 'text/plain', text: '' }, { type: 'text/html', text: '<a href="https://b">x</a>' }]),
        );
        // konce linii i biale znaki sa czescia tresci
        expect(mail([{ type: 'text/plain', text: 'A\r\n' }])).not.toBe(mail([{ type: 'text/plain', text: 'A\n' }]));
        expect(mail([{ type: 'text/plain', text: 'A ' }])).not.toBe(mail([{ type: 'text/plain', text: 'A' }]));
        // typ czesci jest czescia odcisku
        expect(mail([{ type: 'text/plain', text: 'A' }])).not.toBe(mail([{ type: 'text/html', text: 'A' }]));
    });
    test('r7 P1: przy tych samych bajtach liczy się etykieta charset po trim i zamianie na małe litery', () => {
        const hash = (charset: string) => contentHash({
            messageId: '<a@x>', date: new Date(input.date), attachments: [],
            parts: [{ type: 'text/plain', charset, bytes: Buffer.from('ABC') }],
        });
        expect(hash(' IBM852 ')).toBe(hash('ibm852'));
        expect(hash('IBM852')).not.toBe(hash('cp852'));
    });
    test('klucz kolizji zalezy od polozenia, takze od folderu (runda 3 pkt 6)', () => {
        expect(collisionMessageId('<a>', 1, 'INBOX', '5', 7)).not.toBe(collisionMessageId('<a>', 1, 'INBOX', '5', 8));
        expect(collisionMessageId('<a>', 1, 'INBOX', '5', 7)).not.toBe(collisionMessageId('<a>', 1, 'Sent', '5', 7));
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
        expect(s.textParts).toEqual([{ part: '1.1', type: 'text/plain', size: 20, encoding: undefined, charset: 'utf-8' }, { part: '1.2.1', type: 'text/html', size: 90, encoding: undefined, charset: 'windows-1250' }]);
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

test('pkt 13: zalaczony mail (.eml) jest zalacznikiem - jego tresc nie staje sie trescia wiadomosci nadrzednej', () => {
    const summary = attachmentsFromBodyStructure({
        type: 'multipart/mixed',
        childNodes: [
            { part: '1', type: 'text/html', parameters: { charset: 'utf-8' }, size: 50 },
            { part: '2', type: 'message/rfc822', size: 900, childNodes: [{ part: '2.1', type: 'text/plain', size: 40 }] },
        ],
    });
    expect(summary.textPart).toBeUndefined();
    expect(summary.htmlPart?.part).toBe('1');
    expect(summary.attachments).toEqual([{ part: '2', filename: 'wiadomosc.eml', contentType: 'message/rfc822', size: 900, inline: false }]);
});

test('pkt 5: adresy z koperty IMAP, bez nazw wyswietlanych (nazwa "a@example.local" nie jest adresem)', () => {
    expect(envelopeAddresses([{ name: 'a@example.local', address: 'B@example.local' } as any], undefined, [{ address: 'c@example.local' }, { address: 'b@example.local' }])).toEqual([
        'b@example.local',
        'c@example.local',
    ]);
});
