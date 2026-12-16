jest.mock('imapflow');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: () => 'x' }));
import { ImapFlow } from 'imapflow';
import { ImapMailboxGateway } from '../ImapMailboxGateway';

/** Gwarancje bezpieczenstwa: EXAMINE i tryb UID wszedzie; klasa nie ma metod zapisu. */
test('gateway otwiera folder read-only i kazde zapytanie adresuje po UID', async () => {
    const client: any = {
        mailboxOpen: jest.fn().mockResolvedValue({ uidValidity: BigInt(4294967295), uidNext: 3 }),
        search: jest.fn().mockResolvedValue([5, 3]),
        fetchAll: jest.fn().mockResolvedValue([]),
        download: jest.fn().mockResolvedValue({ content: (async function* () { yield Buffer.from('abc'); })(), meta: { expectedSize: 3, contentType: 'text/plain' } }),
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
    expect((await gw.downloadText(1, '1', 100)).text).toBe('abc');
    expect(client.download.mock.calls[0][2]).toMatchObject({ uid: true });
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
 * Pkt 11 odbioru: imapflow sam przekodowuje Windows-1250 do UTF-8 (meta.charset = 'utf-8'), a `expectedSize` to rozmiar
 * całej wiadomości. Wcześniej kod dekodował drugi raz kodowaniem z BODYSTRUCTURE i uznawał krótką treść za uciętą.
 */
test('pkt 11: tresc z Windows-1250 nie jest dekodowana drugi raz, a ucięcie liczone z bajtow czesci', async () => {
    const utf8 = Buffer.from('Łódź', 'utf8');
    const client: any = {
        download: jest.fn().mockResolvedValue({ content: (async function* () { yield utf8; })(), meta: { charset: 'utf-8', expectedSize: 5_000_000, contentType: 'text/plain' } }),
    };
    const gw = new ImapMailboxGateway(client as ImapFlow);
    // czwarty argument (kodowanie z BODYSTRUCTURE) podawał wcześniej kontroler - teraz nie ma na niego wpływu
    expect(await (gw.downloadText as any)(1, '1', 1024 * 1024, 'windows-1250')).toEqual({ text: 'Łódź', truncated: false });
    client.download.mockResolvedValue({ content: (async function* () { yield Buffer.from('abcdef'); })(), meta: { charset: 'utf-8', expectedSize: 6 } });
    expect(await gw.downloadText(1, '1', 4)).toEqual({ text: 'abcd', truncated: true });
    expect(client.download.mock.calls[1][2]).toMatchObject({ uid: true, maxBytes: 5 });
});
