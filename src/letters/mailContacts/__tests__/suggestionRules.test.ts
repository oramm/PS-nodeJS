import { Contact, firstNames, guessName, similarContacts } from '../suggestionRules';

const contact = (id: number, name: string, surname: string): Contact => ({ id, name, surname, entity: 'Firma' });
const contacts = [contact(1, 'Artur', 'Stecuła'), contact(2, 'Michał', 'Wójcik'), contact(3, 'Barbara', 'Nowak'), contact(4, 'Anna', 'Wójcik')];
const names = firstNames([...contacts, contact(5, 'M', 'Inny')]);
const guess = (label: string, address: string, body = '') => Object.values(guessName(label, address, names, body)).join('|');

test.each([
    ['Michał Kowalski', 'biuro@x.pl', '', 'Michał|Kowalski'],
    ['KOWALSKI MICHAŁ', 'mk@x.pl', '', 'Michał|Kowalski'],
    ['mgr inż. Anna Zięba-Nowak', 'a@x.pl', '', 'Anna|Zięba-Nowak'],
    ['', 'michal.porucznik55@gmail.com', '', 'Michał|Porucznik'],
    ['b.nowaczyk@x.pl', 'b.nowaczyk@x.pl', '', '|Nowaczyk'],
    ['', 'b.nowaczyk@x.pl', 'Pani Barbara Nowaczyk przekaże', 'Barbara|Nowaczyk'],
    ['', 'm.zolc@x.pl', 'uzgodnione: Michał Żółć', 'Michał|Żółć'],
    ['', 'm.zolc@x.pl', 'uzgodnione: Anna Żółć', '|Zolc'],
    ['Inspektor Chocianów', 'inspektor@x.pl', '', '|'],
    ['', 'dzial.techniczny@x.pl', '', '|'],
    ['M Staszczak', 'm.staszczak@x.pl', '', '|Staszczak'],
    ['', 'tr@x.pl', '', '|'],
    ['', 'hanula0@x.pl', '', '|'],
])('imię i nazwisko: „%s” %s', (label, address, body, expected) => { expect(guess(label, address, body)).toBe(expected); });

const similar = (address: string, name = '', surname = '') => similarContacts(address, { name, surname }, contacts).map(c => c.id);
test('podobna osoba: zgodne nazwisko i nic, co przeczy imieniu', () => {
    expect(similar('stecula@op.pl')).toEqual([1]);
    expect(similar('astecula@op.pl')).toEqual([1]);
    expect(similar('wojcik@x.pl')).toEqual([2, 4]);
    expect(similar('a.wojcik@x.pl', '', 'Wojcik')).toEqual([4]);
    expect(similar('biuro@x.pl', 'Michał', 'Wójcik')).toEqual([2]);
    expect(similar('ewa.wojcik@x.pl', 'Ewa', 'Wójcik')).toEqual([]);
    expect(similar('biuro@x.pl')).toEqual([]);
});
