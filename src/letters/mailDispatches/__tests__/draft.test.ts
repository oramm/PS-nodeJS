import { addresses } from '../dispatchRules';
import { checkDrive, DrivePin, pdfWarning, selectPins, suggestCc } from '../dispatchDraft';
import Validator from '../MailDispatchValidator';
import { fromSource, mailBytes } from '../dispatchSource';
import { connectMailbox } from '../../incomingMails/ImapMailboxGateway';

jest.mock('../../incomingMails/ImapMailboxGateway');
const fromEnvelope = async (subject: string, kind: 'FORWARD' | 'REPLY' | 'REPLY_ALL', date?: Date) => {
    (connectMailbox as jest.Mock).mockResolvedValueOnce({
        openReadOnly: async () => ({ uidValidity: '1' }), logout: jest.fn(), downloadRaw: async () => Buffer.from('abc'),
        fetchMeta: async () => [{ uid: 1, bodyStructure: { type: 'text/plain', size: 3 },
            envelope: { subject, date, messageId: '<a@example.invalid>', from: [{ address: 'a@example.invalid' }] } }],
    });
    return fromSource({ address: 'b@example.invalid' } as any, { uid: 1, uidValidity: '1' } as any, kind, []);
};
test.each(['Re: Roboty', ' rE: Roboty', 'oDp: Roboty'])('odpowiedź nie powtarza prefiksu %s', async subject => {
    for (const kind of ['REPLY', 'REPLY_ALL'] as const) {
        expect((await fromEnvelope(subject, kind)).subject).toBe(subject.trimStart());
    }
});
test.each(['FWd: Roboty', 'pd: Roboty'])('przekazanie nie powtarza prefiksu %s', async subject => {
    expect((await fromEnvelope(subject, 'FORWARD')).subject).toBe(subject);
});
test('zwykły temat dostaje przedrostek, niezależnie od słów w środku', async () => {
    expect((await fromEnvelope('Remont Re: most', 'REPLY')).subject).toBe('Re: Remont Re: most');
    expect((await fromEnvelope('Plan', 'FORWARD')).subject).toBe('Fwd: Plan');
});
test.each([['2026-12-30T23:15:00Z', '31 grudnia 2026, 00:15'], ['2026-06-15T12:05:00Z', '15 czerwca 2026, 14:05']])(
    'data przekazania w Warszawie %s', async (utc, expected) => {
        expect((await fromEnvelope('Plan', 'FORWARD', new Date(utc))).bodyText).toContain('Data: ' + expected);
    });
const pdf: DrivePin = { kind: 'DRIVE', gdFileId: 'a', mimeType: 'application/pdf', name: 'a.pdf', size: 3, md5Checksum: 'x', version: '1', modifiedTime: '2026-01-01' };
test('autozapis zachowuje wersję, zmiana jawna, MD5 bajtów, zgoda na parę wersji', () => {
    const next = { ...pdf, version: '2' };
    expect(selectPins([pdf], [next])).toEqual([pdf]);
    expect(selectPins([pdf], [next], [{ key: 'DRIVE:a' }])).toEqual([pdf]);
    expect(selectPins([pdf], [next], [{ key: 'DRIVE:a', refresh: true, version: '2' }])).toEqual([next]);
    expect(() => checkDrive(pdf, next)).toThrow();
    expect(() => checkDrive(pdf, pdf, Buffer.from('abc'))).toThrow();
    const doc = { id: 'doc', version: '1', modifiedTime: '2026-02-01' };
    expect(pdfWarning([pdf], doc)).not.toBe(pdfWarning([next], doc));
    expect(pdfWarning([pdf], doc)).not.toBe(pdfWarning([pdf], { ...doc, version: '2' }));
    expect(() => Validator.version({ state: 'DRAFT', version: 3 } as any, 2)).toThrow();
});
test('bez automatycznego DW ENVI i bez UDW', () => {
    const warnings: string[] = [];
    expect(suggestCc(addresses('firma@envi.com.pl'), [], warnings)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(() => Validator.edit({ state: 'DRAFT', version: 1 } as any, { version: 1, bcc: [] })).toThrow();
});
test('Reply-To, DW z koperty, niepełna wiadomość blokuje przekazanie', async () => {
    const gateway = {
        openReadOnly: async () => ({ uidValidity: '1' }), logout: jest.fn(), downloadRaw: jest.fn().mockResolvedValue(Buffer.from('abc')),
        fetchMeta: async () => [{
            uid: 1, bodyStructure: { type: 'text/plain', size: 3 }, envelope: {
                messageId: '<m@test.pl>', from: [{ address: 'a@test.pl' }], replyTo: [{ address: 'b@test.pl' }],
                to: [{ address: 'x@envi.com.pl' }, { address: 'z@test.pl' }]
            }
        }],
    };
    (connectMailbox as jest.Mock).mockResolvedValue(gateway);
    const loc = { uid: 1, uidValidity: '1' } as any;
    expect(await fromSource({ address: 'x@envi.com.pl' } as any, loc, 'REPLY_ALL', [])).toMatchObject({
        to: [{ address: 'b@test.pl' }], cc: [{ address: 'z@test.pl' }], bodyText: '\n\n> abc',
    });
    gateway.downloadRaw.mockResolvedValue(Buffer.from('a'));
    await expect(fromSource({} as any, loc, 'FORWARD', [])).rejects.toMatchObject({ status: 409 });
});

test('błąd logowania i niepełne źródło mają różne odpowiedzi i bezpieczny log', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const box = { code: 'TEST', address: 'test@example.org' } as any;
    const loc = { folder: 'INBOX', uid: 42, uidValidity: '1' } as any;
    const failure = new Error('tajna treść, do: ktos@example.org');
    try {
        (connectMailbox as jest.Mock).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
            .mockResolvedValueOnce({ openReadOnly: jest.fn().mockRejectedValue({ code: 'EConnectionClosed' }), logout: jest.fn() })
            .mockResolvedValueOnce({ openReadOnly: async () => ({ uidValidity: '1' }), fetchMeta: async () => [], logout: jest.fn() });
        await expect(fromSource(box, loc, 'REPLY', [])).rejects.toMatchObject({
            status: 503, message: 'Nie udało się połączyć ze skrzynką test@example.org. Spróbuj za chwilę.',
        });
        await expect(mailBytes(box, loc)).rejects.toMatchObject({ status: 503 });
        await expect(fromSource(box, loc, 'REPLY', [])).rejects.toMatchObject({ status: 503 });
        await expect(fromSource(box, loc, 'REPLY', [])).rejects.toMatchObject({ status: 409 });
        expect(log.mock.calls).toEqual(['IMAP_CONNECTION', 'IMAP_CONNECTION', 'IMAP_CONNECTION', 'INCOMPLETE'].map(kind =>
            ['[MailDispatch.source]', 'TEST', 'INBOX', 42, kind]));
    } finally { log.mockRestore(); }
});

test('przekazanie zachowuje bajty załącznika i odmawia niepełnego transferu', async () => {
    const bytes = Buffer.from([255, 0, 128, 13, 10]);
    const raw = Buffer.from(bytes.toString('base64'));
    const bodyStructure = { type: 'application/pdf', size: raw.length, disposition: 'attachment', encoding: 'BASE64' };
    const downloadRaw = jest.fn().mockResolvedValue(raw);
    (connectMailbox as jest.Mock).mockResolvedValue({
        openReadOnly: async () => ({ uidValidity: '1' }), logout: jest.fn(), downloadRaw,
        fetchMeta: async () => [{ uid: 3, bodyStructure, envelope: {} }],
    });
    const loc = { uid: 3, uidValidity: '1' } as any;
    const { attachments } = await fromSource({ address: 'a@test.pl' } as any, loc, 'FORWARD', []);
    await expect(mailBytes({} as any, attachments[0])).resolves.toEqual(bytes);
    downloadRaw.mockResolvedValue(raw.subarray(1));
    await expect(mailBytes({} as any, attachments[0])).rejects.toMatchObject({ status: 409 });
});
