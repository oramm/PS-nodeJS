import { isLetterFile } from './dispatchRules';
import { isLetterPdf, Pin } from './dispatchDraft';

/** Podpisy pliku pisma, od najnowszego. `isNew`: podpis późniejszy niż ostatni zapis szkicu. */
export type LetterSignature = {
    sourceType: string;
    sourceId: string | null;
    signedId: string;
    signedName: string;
    isNew: number;
};
/** `from: null` dokłada podpisane pismo do szkicu, w którym nie było czego wymienić. */
export type Replacement = { from: string | null; to: string };
export type Unsigned = 'NO_SIGNATURE' | 'NOT_ATTACHED' | null;

const ofLetter = (signatures: LetterSignature[]) =>
    signatures.filter((s) => s.sourceType === 'LETTER');
// Eksport z Dokumentu Google i podpisana kopia różnią się końcówką „_pdp” i znakami zakazanymi w nazwie pliku.
const nameKey = (name: string) =>
    name
        .replace(/\.pdf$/i, '')
        .replace(/_pdp(?:_\d{8}-\d{6}(?:_\d+)?)?$/i, '')
        .replace(/[\\/:*?"<>|_-]/g, '_')
        .trim()
        .toLowerCase();

/** Po podpisie źródło idzie do kosza, a szkic mógł powstać wcześniej. Rusza tylko pliki, które podpis zastąpił. */
export function signedReplacements(
    pins: Pin[],
    signatures: LetterSignature[],
): Replacement[] {
    const letter = ofLetter(signatures);
    const latest = letter[0];
    const result: Replacement[] = [];
    for (const pin of pins) {
        if (
            pin.kind !== 'DRIVE' ||
            !isLetterFile(pin) ||
            pin.gdFileId === latest?.signedId
        )
            continue;
        const isLetter =
            latest &&
            (letter.some(
                (s) =>
                    s.signedId === pin.gdFileId || s.sourceId === pin.gdFileId,
            ) ||
                (isLetterPdf(pin) &&
                    nameKey(pin.name) === nameKey(latest.signedName)));
        const to = isLetter
            ? latest.signedId
            : signatures.find(
                  (s) =>
                      s.sourceType !== 'LETTER' && s.sourceId === pin.gdFileId,
              )?.signedId;
        if (to) result.push({ from: pin.gdFileId, to });
    }
    const present =
        latest &&
        (result.some((r) => r.to === latest.signedId) ||
            pins.some(
                (p) => p.kind === 'DRIVE' && p.gdFileId === latest.signedId,
            ));
    // Bez pary dokładamy tylko raz: potem o załącznikach znów decyduje osoba.
    if (latest?.isNew && !present)
        result.unshift({ from: null, to: latest.signedId });
    return result;
}

type Selection = { key: string; version?: string; refresh?: boolean }[];
/** Wybór z karty otwartej przed podpisem wskazuje stare pliki. */
export function followSigned(
    selection: Selection,
    replaced: Replacement[],
): Selection {
    const drive = (id: string) => 'DRIVE:' + id;
    const moved = selection.map((item) => {
        const to = replaced.find(
            (r) => r.from && drive(r.from) === item.key,
        )?.to;
        return to ? { key: drive(to) } : item;
    });
    const added = replaced
        .filter((r) => !r.from)
        .map((r) => ({ key: drive(r.to) }));
    return [...added, ...moved].filter(
        (item, i, all) =>
            all.findIndex((other) => other.key === item.key) === i,
    );
}

export function unsigned(pins: Pin[], signatures: LetterSignature[]): Unsigned {
    const signed = ofLetter(signatures).map((s) => s.signedId);
    if (!signed.length) return 'NO_SIGNATURE';
    return pins.some((p) => p.kind === 'DRIVE' && signed.includes(p.gdFileId))
        ? null
        : 'NOT_ATTACHED';
}

export const UNSIGNED_MESSAGE = {
    NO_SIGNATURE:
        'Brak podpisu w PS. Odśwież stronę i potwierdź wysyłkę bez podpisu.',
    NOT_ATTACHED:
        'Podpisany PDF pisma nie jest dołączony. Odśwież stronę i potwierdź wysyłkę bez niego.',
};
const NOTE = {
    NO_SIGNATURE: 'Potwierdzono wysyłkę bez podpisu w PS',
    NOT_ATTACHED: 'Potwierdzono wysyłkę bez podpisanego PDF-a pisma',
};
/** Kto i kiedy: konto i godzinę próby trzyma historia (ClaimedBy, ClaimedAt), notatka dodaje czytelne nazwisko. */
export const unsignedNote = (state: NonNullable<Unsigned>, person: string) =>
    `${NOTE[state]}: ${person}.`;
export const wasUnsigned = (note?: string | null) =>
    Object.values(NOTE).find((text) => note?.includes(text));
