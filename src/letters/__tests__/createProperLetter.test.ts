import LettersController from '../LettersController';

/** Baza oddaje numer jako tekst, a id z adresu jest liczbą - to wciąż to samo pismo. */
const make = (overrides: object) =>
    LettersController.createProperLetter({
        id: 6838,
        number: '6838',
        isOur: true,
        creationDate: '2026-11-19',
        registrationDate: '2026-11-19',
        _cases: [],
        ...overrides,
    }).constructor.name;

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

it.each(['6838', 6838])('pismo ofertowe z numerem %p to OurLetterOffer', (number) => {
    expect(make({ number, _offer: { id: 692 } })).toBe('OurLetterOffer');
});

it('numer inny niż id dalej oznacza pismo starego typu', () => {
    expect(make({ number: 'ENVI/12/2020', _project: { id: 1 } })).toBe('OurOldTypeLetter');
});
