import { describe, expect, it, jest } from '@jest/globals';
import { FolderReader, IncompleteReadError, folderPaths, scanFolder } from '../mailTransfer';

const reader = (exists: number, fetched: { uid?: number; source?: Buffer }[], uidValidity: any = 5): FolderReader => ({
    mailbox: { exists, uidValidity },
    getMailboxLock: async () => ({ release: jest.fn() }),
    fetch: async function* () { for (const m of fetched) yield m; },
});
const msg = (i: number) => Buffer.from(`Message-ID: <${i}@x>\r\nSubject: s\r\n\r\nciało ${i}`);

describe('odczyt folderu IMAP (atrapa serwera): niepełny odczyt zatrzymuje operację', () => {
    it('pełny odczyt: klucze i UIDVALIDITY', async () => {
        const result = await scanFolder(reader(2, [{ uid: 1, source: msg(1) }, { uid: 2, source: msg(2) }]), 'INBOX');
        expect(result.items.map(i => i.uid)).toEqual([1, 2]);
        expect(result.uidValidity).toBe('5');
    });
    it('wiadomość bez treści (source) = błąd, nie pominięcie', async () => {
        await expect(scanFolder(reader(1, [{ uid: 1 }]), 'INBOX')).rejects.toBeInstanceOf(IncompleteReadError);
    });
    it('wiadomość bez UID = błąd', async () => {
        await expect(scanFolder(reader(1, [{ source: msg(1) }]), 'INBOX')).rejects.toBeInstanceOf(IncompleteReadError);
    });
    it('serwer zgłasza 2 wiadomości, zwraca 1 = błąd', async () => {
        await expect(scanFolder(reader(2, [{ uid: 1, source: msg(1) }]), 'INBOX')).rejects.toThrow('Odczytano 1 z 2');
    });
    it('brak UIDVALIDITY = błąd; pusty folder = pusta lista; poczta doszła w trakcie = nie błąd', async () => {
        await expect(scanFolder(reader(0, [], ''), 'INBOX')).rejects.toBeInstanceOf(IncompleteReadError);
        expect((await scanFolder(reader(0, []), 'INBOX')).items).toEqual([]);
        expect((await scanFolder(reader(1, [{ uid: 1, source: msg(1) }, { uid: 2, source: msg(2) }]), 'INBOX')).items).toHaveLength(2);
    });

    it('R4 pkt 2: brak liczby wiadomości (exists) = niepełny odczyt, nie pusty folder', async () => {
        for (const exists of [undefined, null, NaN, -1, 1.5, '2'] as any[])
            await expect(scanFolder(reader(exists, [{ uid: 1, source: msg(1) }]), 'INBOX')).rejects.toBeInstanceOf(IncompleteReadError);
    });
    it('R4 pkt 2: ten sam UID dwa razy = niepełny odczyt (nie dwie wiadomości)', async () => {
        await expect(scanFolder(reader(2, [{ uid: 1, source: msg(1) }, { uid: 1, source: msg(1) }]), 'INBOX')).rejects.toThrow('ten sam numer');
    });
    it('R4 pkt 2: pusta lista folderów albo lista bez INBOX = niepełny odczyt, nie pusta skrzynka', async () => {
        const folder = (path: string, flags: string[] = []) => ({ path, flags: new Set(flags) });
        await expect(folderPaths({ list: async () => [] } as any)).rejects.toBeInstanceOf(IncompleteReadError);
        await expect(folderPaths({ list: async () => [folder('Sent'), folder('INBOX', ['\\Noselect'])] } as any)).rejects.toBeInstanceOf(IncompleteReadError);
        await expect(folderPaths({ list: async () => [folder('INBOX'), folder('Sent'), folder('X', ['\\NonExistent'])] } as any)).resolves.toEqual(['INBOX', 'Sent']);
    });
});
