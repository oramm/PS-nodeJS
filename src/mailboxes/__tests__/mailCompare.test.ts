import { describe, expect, it } from '@jest/globals';
import { mergeUidValidity, messageKey, parseUidValidity, uidValidityChanged, uncovered } from '../mailCompare';

const mail = (id: string | null, body: string, extraHeader = '') =>
    Buffer.from(`${id ? `Message-ID: ${id}\r\n` : ''}Subject: x\r\n${extraHeader}\r\n${body}`);
const items = (...keys: string[]) => keys.map((key, i) => ({ uid: i + 1, key }));

describe('messageKey', () => {
    it('przekierowanie zmienia tylko nagłówki: ten sam klucz', () => {
        expect(messageKey(mail('<a@x>', 'treść'))).toBe(messageKey(mail('<a@x>', 'treść', 'Received: by s22\r\nDelivered-To: n@envi.com.pl\r\n')));
    });
    it('ten sam Message-ID, inna treść: inny klucz', () => {
        expect(messageKey(mail('<a@x>', 'treść 1'))).not.toBe(messageKey(mail('<a@x>', 'treść 2')));
    });
    it('ten sam Message-ID i treść, różne tematy albo daty: różne klucze (zachowaj obie wersje)', () => {
        const a = Buffer.from('Message-ID: <a@x>\r\nSubject: A\r\nDate: Mon, 14 Dec 2026 10:00:00 +0000\r\n\r\ntreść');
        const b = Buffer.from('Message-ID: <a@x>\r\nSubject: B\r\nDate: Mon, 14 Dec 2026 10:00:00 +0000\r\n\r\ntreść');
        const c = Buffer.from('Message-ID: <a@x>\r\nSubject: A\r\nDate: Mon, 14 Dec 2026 11:00:00 +0000\r\n\r\ntreść');
        expect(messageKey(a)).not.toBe(messageKey(b));
        expect(messageKey(a)).not.toBe(messageKey(c));
        expect(uncovered([{ uid: 1, key: messageKey(a) }, { uid: 2, key: messageKey(b) }], [{ uid: 1, key: messageKey(b) }])).toEqual([{ uid: 1, key: messageKey(a) }]);
    });
    it('brak Message-ID: klucz z całej treści, więc różne nagłówki dają różne klucze', () => {
        const key = messageKey(mail(null, 'treść'));
        expect(key.startsWith('sha256:')).toBe(true);
        expect(key).not.toBe(messageKey(mail(null, 'treść', 'Received: by s22\r\n')));
        expect(key).toBe(messageKey(mail(null, 'treść')));
    });
    it('Message-ID w złożonej linii nagłówka i separator LF', () => {
        expect(messageKey(Buffer.from('Message-ID:\n <a@x>\n\nciało')).startsWith('<a@x>|')).toBe(true);
    });
});

describe('uncovered (plan kopiowania i kontrola przed usunięciem)', () => {
    it('uwzględnia krotność: dwie identyczne w źródle, jedna w celu = brakuje jednej', () => {
        expect(uncovered(items('a', 'a', 'b'), [{ uid: 9, key: 'a' }, { uid: 10, key: 'b' }])).toEqual([{ uid: 2, key: 'a' }]);
    });
    it('wszystko w celu (także nadmiarowe kopie) = nic nie brakuje', () => {
        expect(uncovered(items('a', 'b'), items('b', 'a', 'a', 'c'))).toEqual([]);
    });
    it('pusty cel: brakuje wszystkiego; puste źródło: nic', () => {
        expect(uncovered(items('a', 'b'), [])).toHaveLength(2);
        expect(uncovered([], items('a'))).toEqual([]);
    });
    it('równa liczba i rozmiar, ale inna treść: wykryte', () => {
        expect(uncovered([{ uid: 1, key: '<a@x>|h1' }], [{ uid: 1, key: '<a@x>|h2' }])).toHaveLength(1);
    });
});

describe('uidValidityChanged', () => {
    it('zmiana, zniknięcie folderu = zmiana; bez zmian i nowy folder = nic', () => {
        expect(uidValidityChanged({ INBOX: '1', Sent: '2' }, { INBOX: '1', Sent: '2', Nowy: '3' })).toEqual([]);
        expect(uidValidityChanged({ INBOX: '1', Sent: '2' }, { INBOX: '9', Sent: '2' })).toEqual(['INBOX']);
        expect(uidValidityChanged({ INBOX: '1', Sent: '2' }, { INBOX: '1' })).toEqual(['Sent']);
    });
});

describe('R4 pkt 2: wykaz folderów z wcześniejszych kopii', () => {
    it('scalanie nie gubi znanego folderu i nie nadpisuje zapisanej numeracji; nowy folder jest dodany', () => {
        const merged = mergeUidValidity({ INBOX: '1', Drafts: '7' }, { INBOX: '9', Sent: '3' });
        expect(merged).toEqual({ INBOX: '1', Drafts: '7', Sent: '3' });
        // folder znany, a nieobecny w bieżącym odczycie, jest zgłaszany przez kontrolę numeracji
        expect(uidValidityChanged(merged, { INBOX: '1', Sent: '3' })).toEqual(['Drafts']);
        expect(uidValidityChanged(merged, { INBOX: '9', Drafts: '7', Sent: '3' })).toEqual(['INBOX']);
    });
    it('nieczytelny zapis = brak wiedzy, nie wyjątek', () => {
        expect(parseUidValidity(null)).toEqual({});
        expect(parseUidValidity('to nie json')).toEqual({});
        expect(parseUidValidity('[1,2]')).toEqual({});
        expect(parseUidValidity('{"INBOX":"1"}')).toEqual({ INBOX: '1' });
    });
});
