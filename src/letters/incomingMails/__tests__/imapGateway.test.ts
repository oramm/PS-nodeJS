jest.mock('imapflow');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: () => 'x' }));
import { ImapFlow } from 'imapflow';
import { ImapMailboxGateway } from '../ImapMailboxGateway';
import { contentHash, decodeTextPart } from '../mailHeaders';

/** Gwarancje bezpieczenstwa: EXAMINE i tryb UID wszedzie; klasa nie ma metod zapisu. */
test('gateway otwiera folder read-only i kazde zapytanie adresuje po UID', async () => {
    const client: any = {
        mailboxOpen: jest.fn().mockResolvedValue({ uidValidity: BigInt(4294967295), uidNext: 3 }),
        search: jest.fn().mockResolvedValue([5, 3]),
        fetchAll: jest.fn().mockResolvedValue([]),
        fetchOne: jest.fn().mockResolvedValue({ bodyParts: new Map([['1', Buffer.from('abc')]]) }),
        list: jest.fn().mockResolvedValue([{ path: 'Wyslane', specialUse: '\\Sent' }]),
    };
    const gw = new ImapMailboxGateway(client as ImapFlow);
    expect(await gw.openReadOnly('INBOX')).toEqual({ uidValidity: '4294967295', uidNext: 3 });
    expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
    expect(await gw.searchUidsFrom(4)).toEqual([5]);
    expect(client.search.mock.calls[0][1]).toEqual({ uid: true });
    await gw.searchAllUids();
    expect(client.search.mock.calls[1][1]).toEqual({ uid: true });
    await gw.fetchMeta([1, 2]);
    expect(client.fetchAll.mock.calls[0][2]).toEqual({ uid: true });
    expect((await gw.downloadRaw(1, '1', 100)).toString()).toBe('abc');
    expect(client.fetchOne.mock.calls[0]).toEqual(['1', { uid: true, bodyParts: [{ key: '1', start: 0, maxLength: 100 }] }, { uid: true }]);
    expect(await gw.sentFolderPath()).toBe('Wyslane');
    client.search.mockResolvedValueOnce(false);
    await expect(gw.searchAllUids()).rejects.toThrow();
    client.search.mockResolvedValueOnce([10, 8]);
    expect(await gw.searchExisting([8, 9, 10])).toEqual([8, 10]);
    expect(client.search.mock.calls[client.search.mock.calls.length - 1]).toEqual([{ uid: '8,9,10' }, { uid: true }]);
    const writers = ['append', 'messageFlagsAdd', 'messageFlagsSet', 'messageMove', 'messageCopy', 'messageDelete', 'mailboxCreate', 'mailboxDelete'];
    expect(writers.filter((n) => n in gw)).toEqual([]);
});

/**
 * Pkt 11 odbioru i runda 5 B1: część pobierana jako surowe bajty (bez dekodowania biblioteki), dekodowana w PS:
 * transfer i zestaw znaków z BODYSTRUCTURE dokładnie raz, ucięcie z rozmiaru części, nie całej wiadomości.
 */
test('pkt 11 / r5 B1: Windows-1250 w quoted-printable dekodowany raz; base64; uciecie z rozmiaru czesci', () => {
    const qp = Buffer.from('=A3=F3d=9F=\r\n', 'latin1'); // "Łódź" w windows-1250, miękkie złamanie linii
    expect(decodeTextPart(qp, { part: '1', size: qp.length, encoding: 'quoted-printable', charset: 'windows-1250' }, 1024)).toEqual({
        bytes: Buffer.from([0xa3, 0xf3, 0x64, 0x9f]), text: 'Łódź', cleanDecode: true, truncated: false,
    });
    const b64 = Buffer.from(Buffer.from('Zażółć', 'utf8').toString('base64'));
    expect(decodeTextPart(b64, { part: '1', size: b64.length, encoding: 'base64', charset: 'utf-8' }, 1024).text).toBe('Zażółć');
    expect(decodeTextPart(Buffer.from('abcd'), { part: '1', size: 6 }, 4)).toEqual({ bytes: Buffer.from('abcd'), text: 'abcd', cleanDecode: true, truncated: true });
});

test('r7 P1: limit pobrania może uciąć base64 w środku czwórki', () => {
    const part = { part: '1', size: 8, encoding: 'base64' };
    expect(decodeTextPart(Buffer.from('QUJDR'), part, 5)).toEqual({ bytes: Buffer.from('ABC'), text: 'ABC', cleanDecode: true, truncated: true });
});

test('r5 B1: przerwany strumien 65 536 z 70 000 B to pobranie niepelne (blad -> PARTIAL bez odcisku)', () => {
    expect(() => decodeTextPart(Buffer.alloc(65536, 0x61), { part: '2', size: 70000 }, 1024 * 1024)).toThrow(/Niepełne pobranie części 2: 65536 z 70000 B/);
    expect(decodeTextPart(Buffer.alloc(70000, 0x61), { part: '2', size: 70000 }, 1024 * 1024).truncated).toBe(false);
});

test('r5 B1: format=flowed nie jest przetwarzany - "AA \\r\\nBB" i "AA BB" daja rozne teksty i odciski', () => {
    const flowed = decodeTextPart(Buffer.from('AA \r\nBB'), { part: '1', size: 7, charset: 'utf-8' }, 1024);
    const plain = decodeTextPart(Buffer.from('AA BB'), { part: '1', size: 5, charset: 'utf-8' }, 1024);
    expect(flowed.text).toBe('AA \r\nBB');
    const hash = (bytes: Buffer) => contentHash({ messageId: '<a@x>', from: 'a', date: new Date(0), subject: 's', parts: [{ type: 'text/plain', charset: 'utf-8', bytes }], attachments: [] });
    expect(hash(flowed.bytes)).not.toBe(hash(plain.bytes));
});
