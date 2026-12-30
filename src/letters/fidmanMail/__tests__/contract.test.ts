/// <reference types="jest" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Validator from '../FidmanMailValidator';
import { mailHtml } from '../mailHtml';

const examples = JSON.parse(readFileSync(join(__dirname, '../examples.json'), 'utf8'));
test('one example per operation', () => {
    expect(Object.keys(examples).sort()).toEqual([...Validator.routes].sort());
});
test.each(Validator.routes)('%s accepts only its own request and server identity fields', (op) => {
    const { request } = examples[op];
    expect(Validator.valid(op, request)).toBe(true);
    for (const extra of [
        { mailboxId: 7 },
        { role: 'ADMIN' },
        { user: {} },
        { scope: {} },
        { personId: '1' },
        { contractId: 0 },
        { fidmanContractId: null },
        { confidential: false },
    ])
        expect(Validator.valid(op, { ...request, ...extra })).toBe(false);
});
test('sent is a threads view, privacy and modification times are response-only', () => {
    const { request } = examples.threads;
    for (const view of ['contract', 'general', 'sent']) {
        expect(Validator.valid('threads', { ...request, view })).toBe(true);
    }
    expect(Validator.valid('threads', { ...request, view: 'inbox' })).toBe(false);
    expect(Validator.valid('draft/save', { ...examples['draft/save'].request, confidential: true })).toBe(false);
    expect(Validator.valid('drafts', { ...examples.drafts.request, updatedAt: '2026-12-30' })).toBe(false);
});
test('reply requires an anchor, attachments cannot contain client supplied paths or metadata', () => {
    const q = examples.state.request;
    expect(Validator.valid('draft/create', { ...q, kind: 'REPLY' })).toBe(false);
    expect(Validator.valid('draft/create', { ...q, kind: 'REPLY_ALL', sourceMailId: 42 })).toBe(true);
    expect(Validator.valid('draft/create', { ...q, kind: 'NEW', sourceMailId: 42 })).toBe(false);
    expect(Validator.valid('draft/upload', { ...examples['draft/upload'].request, filename: '../test' })).toBe(false);
    expect(
        Validator.valid('draft/save', { ...examples['draft/save'].request, selection: [{ key: 'UPLOAD:x', sha256: 'x' }] }),
    ).toBe(false);
});
test('only text and safe formatting survive HTML conversion', () => {
    expect(
        mailHtml(
            '<script>x</script><style>body{}</style><img src="//example.invalid"><p onclick="x">A &amp; B<br><b>ok</b></p>',
        ),
    ).toBe('<p>A &amp; B<br><b>ok</b></p>');
    expect(mailHtml('<svg><a href="x">x</a></svg>&lt;img src=x&gt;')).toBe('&lt;img src=x&gt;');
    expect(mailHtml(null)).toBeNull();
});

test.each(['https://example.invalid/a?x=1&amp;y=2', 'http://example.invalid/a', 'mailto:a@example.invalid'])(
    'safe link %s',
    (url) => {
        expect(mailHtml('<a style="color:red" onclick="bad()" href="' + url + '">Pobierz</a>')).toBe(
            '<a href="' + url + '" target="_blank" rel="noopener noreferrer">Pobierz</a>',
        );
    },
);
test.each(['javascript:x', 'java&#x09;script:x', '//example.invalid', 'data:text/html,test', 'file:///c:/', 'https://'])(
    'drops %s',
    (url) => {
        expect(mailHtml('<a href="' + url + '">tekst</a>')).toBe('tekst');
    },
);
test('forward requires source and accepts only existing attachment keys', () => {
    const q = examples.state.request;
    expect(Validator.valid('draft/create', { ...q, kind: 'FORWARD' })).toBe(false);
    expect(Validator.valid('draft/save', { ...q, draftId: 1, version: 1, selection: [{ key: 'MAIL:2.1' }] })).toBe(true);
    expect(Validator.valid('draft/save', { ...q, draftId: 1, version: 1, selection: [{ key: 'MAIL:src' }] })).toBe(false);
});
