import { autoSyncMailboxIds, decideCollision, decideStore, planFill, safeCursor, SYNC_WRITTEN_ON_INSERT, validDate } from '../mailSyncRules';

const content = { body: ' ALFA\r\n test ', subject: 'Temat', from: 'a@x.pl', date: new Date('2026-12-16T12:00Z') };
const row = (o: Partial<Parameters<typeof decideStore>[1] & object> = {}) =>
    ({ ...content, id: 2, messageId: '<a>', contentHash: 'h1', syncStatus: 'COMPLETE' as const, locations: 1, bodyEmpty: false, toEmpty: false, envelopeCleared: false, ...o });
const msg = (o: object = {}) => ({ ...content, body: 'ALFA\ttest', messageId: '<a>', threadKey: '<a>', contentHash: 'h1' as string | null, cleanDecode: true, status: 'COMPLETE' as const, ...o }) as Parameters<typeof decideStore>[0];
const partial = msg({ contentHash: null, status: 'PARTIAL' });

/** Reguły kolizji, nadpisywania PARTIAL i uzupełniania testowane bez SQL (runda 2 pkt 21, runda 3 pkt 2, 6, 17, 18). */
describe('decideStore', () => {
    test('bez treści wymagane są temat, nadawca i data z tolerancją jednej minuty', () => {
        const empty = row({ body: '', bodyEmpty: true, contentHash: null, syncStatus: null, locations: 0 });
        for (const delta of [-60000, 60000]) {
            expect(decideStore(msg({ date: new Date(+content.date + delta) }), undefined, empty))
                .toMatchObject({ action: 'update', fill: { refillBody: true } });
        }
        for (const change of [{ date: new Date(+content.date + 60001) }, { subject: 'Inny' }, { from: 'b@x.pl' }])
            expect(decideStore(msg(change), undefined, empty)).toEqual({ action: 'collision' });
        for (const missing of [{ date: new Date(0) }, { from: '' }, { subject: '' }])
            expect(decideStore(msg(missing), undefined, { ...empty, ...missing })).toEqual({ action: 'collision' });
    });
    test('to samo polozenie: ten sam wiersz; PARTIAL nadpisywany tylko pelna trescia', () => {
        expect(decideStore(msg(), row({ id: 4, syncStatus: 'PARTIAL', contentHash: null }), undefined)).toMatchObject({ action: 'update', id: 4, fill: { overwrite: true, syncStatus: 'COMPLETE' } });
        expect(decideStore(partial, row({ id: 4, syncStatus: 'PARTIAL', contentHash: null }), undefined)).toMatchObject({ action: 'update', id: 4, fill: { overwrite: false, syncStatus: 'PARTIAL' } });
        expect(decideStore(msg(), row({ id: 4 }), undefined)).toMatchObject({ action: 'update', id: 4, fill: { overwrite: false } });
    });
    test('pkt 6: ponowny odczyt wiersza kolizyjnego po polozeniu zachowuje jego klucz pochodny i watek', () => {
        const d = decideStore(msg(), row({ id: 9, messageId: '<d@ps.collision>' }), row({ id: 2 }));
        expect(d).toMatchObject({ action: 'update', id: 9, messageId: '<d@ps.collision>', threadKey: '<d@ps.collision>' });
        // odpowiedź: wątek z nagłówków zostaje (rodzic), klucz - pochodny
        expect(decideStore(msg({ threadKey: '<p>' }), row({ id: 9, messageId: '<d@ps.collision>' }), undefined)).toMatchObject({ messageId: '<d@ps.collision>', threadKey: '<p>' });
    });
    test('nowy Message-ID: nowy wiersz', () => {
        expect(decideStore(msg(), undefined, undefined)).toEqual({ action: 'insert', messageId: '<a>', threadKey: '<a>' });
    });
    test('dawna koperta agenta bez polozen przyjmuje polozenie tylko od wiadomosci pelnej i dostaje SyncStatus', () => {
        expect(decideStore(msg(), undefined, row({ contentHash: null, syncStatus: null, locations: 0 }))).toMatchObject({ action: 'update', id: 2, fill: { syncStatus: 'COMPLETE' } });
    });
    test('r4 blad 1: wiadomosc niepelna albo ucieta nigdy nie laczy sie z innym wierszem, takze z dawna koperta bez polozen', () => {
        const envelope = row({ contentHash: null, syncStatus: null, locations: 0 });
        expect(decideStore(partial, undefined, envelope)).toEqual({ action: 'collision' });
        expect(decideStore(msg({ contentHash: null }), undefined, envelope)).toEqual({ action: 'collision' }); // ucieta: pelny status, bez odcisku
    });
    test('ten sam odcisk: ta sama wiadomosc w innym miejscu, takze po utracie polozen (zmiana UIDVALIDITY)', () => {
        expect(decideStore(msg(), undefined, row())).toMatchObject({ action: 'update', id: 2 });
        expect(decideStore(msg(), undefined, row({ locations: 0 }))).toMatchObject({ action: 'update', id: 2 });
    });
    test('inny odcisk albo brak mozliwosci porownania (sama koperta, tresc ucieta): kolizja', () => {
        expect(decideStore(msg(), undefined, row({ contentHash: 'h2' }))).toEqual({ action: 'collision' });
        expect(decideStore(msg(), undefined, row({ contentHash: null, syncStatus: 'PARTIAL' }))).toEqual({ action: 'collision' });
        expect(decideStore(partial, undefined, row())).toEqual({ action: 'collision' });
        expect(decideStore(msg({ contentHash: null }), undefined, row({ contentHash: null }))).toEqual({ action: 'collision' }); // obie ucięte
        expect(decideStore(msg(), undefined, row({ contentHash: 'h2', locations: 0 }))).toEqual({ action: 'collision' });
    });
});

describe('decideCollision (pkt 6)', () => {
    test('brak wiersza pod kluczem pochodnym: nowy wiersz z kluczem i watkiem pochodnym', () => {
        expect(decideCollision(msg(), '<d>', undefined)).toEqual({ action: 'insert', messageId: '<d>', threadKey: '<d>' });
    });
    test('wiersz pod kluczem pochodnym uzyty tylko przy zgodnym odcisku; inny odcisk to znowu kolizja (kolejny klucz)', () => {
        expect(decideCollision(msg(), '<d>', row({ id: 7, messageId: '<d>' }))).toMatchObject({ action: 'update', id: 7, messageId: '<d>' });
        expect(decideCollision(msg(), '<d>', row({ id: 7, messageId: '<d>', contentHash: 'h2' }))).toEqual({ action: 'collision' });
    });
    test('r4 ryzyko 4.4: wiersz pochodny bez polozen i bez statusu nie jest uzyty bez zgodnego pelnego odcisku', () => {
        const agentLike = row({ id: 7, messageId: '<d>', contentHash: null, syncStatus: null, locations: 0 });
        expect(decideCollision(msg(), '<d>', agentLike)).toEqual({ action: 'collision' });
        expect(decideCollision(partial, '<d>', row({ id: 7, messageId: '<d>' }))).toEqual({ action: 'collision' });
        expect(decideCollision(partial, '<d>', undefined)).toEqual({ action: 'insert', messageId: '<d>', threadKey: '<d>' });
    });
});

describe('planFill (pkt 2, 18)', () => {
    test('wiersz po cofnieciu migracji (SyncStatus NULL, pusta tresc i Do): pelny odczyt uzupelnia i ustawia COMPLETE', () => {
        expect(planFill({ syncStatus: null, bodyEmpty: true, toEmpty: true, envelopeCleared: false }, { status: 'COMPLETE' }, false)).toEqual({ overwrite: false, refillBody: true, refillTo: true, refillEnvelope: false, syncStatus: 'COMPLETE', syncWritten: ['Body', 'To'] });
    });
    test('ten sam wiersz, ale odczyt samej koperty: Do uzupelnione, tresc nie, status PARTIAL (do ponowienia, chroniony)', () => {
        expect(planFill({ syncStatus: null, bodyEmpty: true, toEmpty: true, envelopeCleared: false }, { status: 'PARTIAL' }, false)).toEqual({ overwrite: false, refillBody: false, refillTo: true, refillEnvelope: false, syncStatus: 'PARTIAL', syncWritten: ['To'] });
    });
    test('wiersz z trescia: niczego nie nadpisuje, status zostaje', () => {
        expect(planFill({ syncStatus: 'PARTIAL', bodyEmpty: false, toEmpty: false, envelopeCleared: false }, { status: 'PARTIAL' }, false)).toEqual({ overwrite: false, refillBody: false, refillTo: false, refillEnvelope: false, syncStatus: 'PARTIAL', syncWritten: [] });
    });
    test('r4 blad 4: nadpisanie PARTIAL znaczy tresc i Do jako zapisane przez synchronizacje', () => {
        expect(planFill({ syncStatus: 'PARTIAL', bodyEmpty: true, toEmpty: false, envelopeCleared: false }, { status: 'COMPLETE' }, true).syncWritten).toEqual(['Body', 'To', 'Subject', 'From']);
    });
});

test('pkt 2: safeCursor zatrzymuje sie przed pierwszym nierozliczonym UID', () => {
    expect(safeCursor([8, 9, 10], new Set([8, 10]), 7)).toBe(8);
    expect(safeCursor([8, 9, 10], new Set([8, 9, 10]), 7)).toBe(10);
    expect(safeCursor([8, 9, 10], new Set([9, 10]), 7)).toBe(7);
});

test('pkt 3: validDate pomija nieprawidlowe daty (tekst z biblioteki IMAP)', () => {
    expect(validDate('nie-data', undefined, new Date('2026-01-01T10:00:00Z'))?.toISOString()).toBe('2026-01-01T10:00:00.000Z');
    expect(validDate(new Date('x'), null)).toBeNull();
    expect(validDate('2026-02-03T04:05:06Z')?.toISOString()).toBe('2026-02-03T04:05:06.000Z');
});

test('r5 B4: wstawienie oznacza tresc i koperte; koperta wyczyszczona przez cofniecie 006 wraca z synchronizacji i jest znowu oznaczona', () => {
    expect(SYNC_WRITTEN_ON_INSERT).toEqual(['Body', 'To', 'Subject', 'From', 'Account', 'Date']);
    const plan = planFill({ syncStatus: null, bodyEmpty: true, toEmpty: true, envelopeCleared: true }, { status: 'COMPLETE' }, false);
    expect(plan).toMatchObject({ refillEnvelope: true, syncWritten: ['Body', 'To', 'Subject', 'From', 'Account', 'Date'] });
    // wiersz skilla z wlasnym tematem i skrzynka: synchronizacja ich nie nadpisuje ani nie oznacza
    expect(planFill({ syncStatus: null, bodyEmpty: false, toEmpty: false, envelopeCleared: false }, { status: 'COMPLETE' }, false)).toMatchObject({ refillEnvelope: false, syncWritten: [] });
});

test('harmonogram bierze tylko wskazane skrzynki, a pusta lista to żadna', () => {
    const before = process.env.MAIL_SYNC_MAILBOX_IDS;
    try {
        process.env.MAIL_SYNC_MAILBOX_IDS = ' 6, 5,x,0,';
        expect(autoSyncMailboxIds()).toEqual([6, 5]);
        delete process.env.MAIL_SYNC_MAILBOX_IDS;
        expect(autoSyncMailboxIds()).toEqual([]);
    } finally {
        if (before === undefined) delete process.env.MAIL_SYNC_MAILBOX_IDS;
        else process.env.MAIL_SYNC_MAILBOX_IDS = before;
    }
});
