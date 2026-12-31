import {
    followSigned,
    LetterSignature,
    signedReplacements,
    unsigned,
    unsignedNote,
    wasUnsigned,
} from '../signedLetter';
import { Pin } from '../dispatchDraft';

const pin = (gdFileId: string, name: string, source?: string) =>
    ({
        kind: 'DRIVE',
        gdFileId,
        name,
        source,
        mimeType: 'application/pdf',
    }) as Pin;
const sign = (
    sourceType: string,
    sourceId: string | null,
    signedId: string,
    signedName: string,
    isNew = 0,
): LetterSignature => ({ sourceType, sourceId, signedId, signedName, isNew });
const letter = sign('LETTER', 'doc', 'signed', 'Pismo 1-2026_pdp.pdf');

test('eksport pisma zmienia się na podpisany PDF, pozostałe załączniki zostają', () => {
    const pins = [
        pin('export', 'Pismo 1/2026.pdf'),
        pin('other', 'Mapa.pdf'),
        { kind: 'MAIL', part: '2' } as Pin,
        pin('export', 'Pismo 1_2026.pdf', 'CASE'),
    ];
    expect(signedReplacements(pins, [letter])).toEqual([
        { from: 'export', to: 'signed' },
    ]);
});
test('podpisany załącznik zastępuje własne źródło, a starsza podpisana wersja pisma najnowszą', () => {
    const signatures = [
        letter,
        sign('LETTER_ATTACHMENT', 'map', 'map-signed', 'Mapa_pdp.pdf'),
        sign('LETTER', 'doc', 'older', 'Pismo 1-2026_pdp.pdf'),
    ];
    expect(
        signedReplacements(
            [pin('older', 'Pismo 1-2026_pdp.pdf'), pin('map', 'Mapa.pdf')],
            signatures,
        ),
    ).toEqual([
        { from: 'older', to: 'signed' },
        { from: 'map', to: 'map-signed' },
    ]);
});
test('dwa inne PDF-y: podpisane pismo dochodzi raz, po zapisie szkicu decyduje osoba', () => {
    const pins = [pin('a', 'Mapa.pdf'), pin('b', 'Skan.pdf')];
    expect(signedReplacements(pins, [{ ...letter, isNew: 1 }])).toEqual([
        { from: null, to: 'signed' },
    ]);
    expect(signedReplacements(pins, [letter])).toEqual([]);
    expect(
        signedReplacements(
            [...pins, pin('signed', letter.signedName)],
            [{ ...letter, isNew: 1 }],
        ),
    ).toEqual([]);
    expect(signedReplacements(pins, [])).toEqual([]);
});
test('wybór ze starej karty prowadzi do podpisanych plików bez powtórzeń', () => {
    const replaced = [
        { from: null, to: 'signed' },
        { from: 'map', to: 'map-signed' },
    ];
    expect(
        followSigned(
            [
                { key: 'DRIVE:map', version: '1' },
                { key: 'MAIL:2' },
                { key: 'DRIVE:signed' },
            ],
            replaced,
        ),
    ).toEqual([
        { key: 'DRIVE:signed' },
        { key: 'DRIVE:map-signed' },
        { key: 'MAIL:2' },
    ]);
});
test('brak podpisu i podpisany PDF poza załącznikami to dwa różne ostrzeżenia', () => {
    expect(
        unsigned(
            [pin('export', 'x.pdf')],
            [sign('LETTER_ATTACHMENT', 'map', 'map-signed', 'm.pdf')],
        ),
    ).toBe('NO_SIGNATURE');
    expect(unsigned([pin('export', 'x.pdf')], [letter])).toBe('NOT_ATTACHED');
    expect(unsigned([pin('signed', 'x.pdf')], [letter])).toBeNull();
    expect(
        wasUnsigned(
            'Pismo źródłowe.\n' + unsignedNote('NO_SIGNATURE', 'Jan Testowy'),
        ),
    ).toBe('Potwierdzono wysyłkę bez podpisu w PS');
    expect(wasUnsigned(null)).toBeUndefined();
});
