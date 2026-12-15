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
    const writers = ['append', 'messageFlagsAdd', 'messageFlagsSet', 'messageMove', 'messageCopy', 'messageDelete', 'mailboxCreate', 'mailboxDelete'];
    expect(writers.filter((n) => n in gw)).toEqual([]);
});
