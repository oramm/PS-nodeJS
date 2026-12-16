import { decideStore, safeCursor, validDate } from '../mailSyncRules';

/** Pkt 21 odbioru: reguły kolizji i nadpisywania PARTIAL testowane bez SQL. */
describe('decideStore', () => {
    const complete = { contentHash: 'h1', status: 'COMPLETE' as const };
    const partial = { contentHash: null, status: 'PARTIAL' as const };

    test('to samo polozenie: ten sam wiersz; PARTIAL nadpisywany tylko pelna trescia', () => {
        expect(decideStore(complete, { id: 4, syncStatus: 'PARTIAL' }, undefined)).toEqual({ action: 'update', id: 4, overwrite: true });
        expect(decideStore(partial, { id: 4, syncStatus: 'PARTIAL' }, undefined)).toEqual({ action: 'update', id: 4, overwrite: false });
        expect(decideStore(complete, { id: 4, syncStatus: 'COMPLETE' }, undefined)).toEqual({ action: 'update', id: 4, overwrite: false });
        expect(decideStore(complete, { id: 4, syncStatus: null }, undefined)).toEqual({ action: 'update', id: 4, overwrite: false }); // wiersz agenta
    });
    test('nowy Message-ID: nowy wiersz', () => {
        expect(decideStore(complete, undefined, undefined)).toEqual({ action: 'insert' });
    });
    test('wiersz agenta bez polozen przyjmuje polozenie bez porownania', () => {
        expect(decideStore(partial, undefined, { id: 2, contentHash: null, syncStatus: null, locations: 0 })).toEqual({ action: 'update', id: 2, overwrite: false });
    });
    test('ten sam odcisk: ta sama wiadomosc w innym miejscu, takze po utracie polozen (zmiana UIDVALIDITY)', () => {
        expect(decideStore(complete, undefined, { id: 2, contentHash: 'h1', syncStatus: 'COMPLETE', locations: 1 })).toEqual({ action: 'update', id: 2, overwrite: false });
        expect(decideStore(complete, undefined, { id: 2, contentHash: 'h1', syncStatus: 'COMPLETE', locations: 0 })).toEqual({ action: 'update', id: 2, overwrite: false });
    });
    test('inny odcisk albo brak mozliwosci porownania: kolizja (watpliwosc na korzysc rozdzielenia)', () => {
        expect(decideStore(complete, undefined, { id: 2, contentHash: 'h2', syncStatus: 'COMPLETE', locations: 1 })).toEqual({ action: 'collision' });
        expect(decideStore(complete, undefined, { id: 2, contentHash: null, syncStatus: 'PARTIAL', locations: 1 })).toEqual({ action: 'collision' });
        expect(decideStore(partial, undefined, { id: 2, contentHash: 'h1', syncStatus: 'COMPLETE', locations: 1 })).toEqual({ action: 'collision' });
        // wiersz zalozony przez synchronizacje, ktory stracil polozenia, nie jest "wolny" jak wiersz agenta
        expect(decideStore(complete, undefined, { id: 2, contentHash: 'h2', syncStatus: 'COMPLETE', locations: 0 })).toEqual({ action: 'collision' });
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
