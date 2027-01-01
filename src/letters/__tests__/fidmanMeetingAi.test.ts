import { expect, it, jest } from '@jest/globals';

jest.mock('../../ai/aiTasks', () => ({ AiUnavailable: class extends Error {}, complete: jest.fn() }));
jest.mock('../fidmanLetters', () => ({ role: jest.fn(), invalidJson: jest.fn() }));
jest.mock('../FidmanLettersRepository', () => ({ __esModule: true, default: {} }));
import { assignCases, improveStyle, validInput } from '../fidmanMeetingAi';

const says = (answer: unknown) => async () => 'Oto wynik:\n```json\n' + JSON.stringify(answer) + '\n```';

it('styl: oddaje tylko zmienione wpisy, a zmiana liczby, jednostki albo przeczenia odrzuca poprawkę', async () => {
    const items = [
        { id: 'a', text: 'wykonawca dostarczy karty do 15.01' }, { id: 'b', text: 'termin 14 dni' }, { id: 'c', text: 'zamawiajacy nie uznaje roszczenia' },
        { id: 'd', text: 'Bez zmian.' }, { id: 'e', text: 'pominiety przez model' },
    ];
    const result = await improveStyle(items, says([
        { n: 1, tekst: 'Wykonawca dostarczy karty do 15.01.' }, { n: 2, tekst: 'Termin wynosi 15 dni.' }, { n: 3, tekst: 'Zamawiający uznaje roszczenie.' }, { n: 4, tekst: 'Bez zmian.' },
    ]));
    expect(result).toEqual({ items: [{ id: 'a', text: 'Wykonawca dostarczy karty do 15.01.' }], rejected: 3 });
    const kept = async (before: string, after: string) => (await improveStyle([{ id: 'x', text: before }], says([{ n: 1, tekst: after }]))).items.length === 1;
    expect(await kept('roboty niezgodne z projektem', 'Roboty zgodne z projektem.')).toBe(false);
    expect(await kept('roszczenie bezzasadne', 'Roszczenie zasadne.')).toBe(false);
    expect(await kept('nie dostarczono kart, pilne', 'Dostarczono karty, niezwłoczne.')).toBe(false);
    expect(await kept('dokumentacja nie kompletna', 'Dokumentacja niekompletna.')).toBe(true);
    await expect(improveStyle(items, async () => 'nie umiem')).rejects.toThrow(/nie da się odczytać/);
});

it('sprawy: numer spoza umowy nie przechodzi, a temat tylko dla sprawy bez tematu', async () => {
    const one = { number: 'S01', type: 'Zmiany', name: 'Aneks', milestone: 'Umowa' };
    const cases = [{ ...one, id: 5, topics: [] }, { ...one, id: 6, topics: ['Aneksy'] }];
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, text: 'punkt', caseId: 999 }));
    let sent = '';
    const { items: found } = await assignCases(items, cases, [{ id: 'z', title: 'Dojazd' }], ['Aneksy'], async (_system, data) => {
        sent = data;
        return says([{ n: 1, sprawa: 5, temat: 1, powod: ' Dotyczy aneksu. ' }, { n: 2, sprawa: 6, temat: 1, powod: 'x' }, { n: 3, sprawa: null, zagadnienie: 1, temat: 1, powod: 'x' }, { n: 4, sprawa: 999 }])();
    });
    expect(found).toEqual([
        { id: 'a', case: { id: 5, label: 'S01 · Zmiany · Aneks' }, matterId: null, topic: 'Aneksy', why: 'Dotyczy aneksu.' },
        { id: 'b', case: { id: 6, label: 'S01 · Zmiany · Aneks' }, matterId: null, topic: null, why: 'x' },
        { id: 'c', case: null, matterId: 'z', topic: null, why: 'x' },
    ]);
    expect(sent).toContain('"obecna_sprawa":null');
});

it('wejście: tylko znany rodzaj, porcja do 15 pozycji i numery umowy', () => {
    const input = { personId: 1, contractId: 2, fidmanContractId: 3, kind: 'CASES', items: [{ id: 'a', text: 'x', caseId: null }], matters: [] };
    expect(validInput(input)).toBe(true);
    for (const patch of [{ kind: 'X' }, { items: [] }, { items: Array(16).fill(input.items[0]) }, { items: [{ id: 'a', text: ' ' }] }, { matters: undefined }, { contractId: '2' }, { extra: 1 }])
        expect(validInput({ ...input, ...patch })).toBe(false);
});
