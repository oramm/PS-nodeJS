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
