import { mailLetters } from '../letterMails';

const link = (id: number, mailId: number, role: 'CARRIES' | 'ABOUT') => ({ id, number: 'P-' + id, mailId, role });

test('mail dziedziczy pisma rozmowy, własne powiązanie jest mocniejsze i każde pismo jest raz', () => {
    const talk = [link(1, 7, 'CARRIES'), link(1, 8, 'ABOUT'), link(2, 7, 'ABOUT'), link(3, 9, 'CARRIES')];
    const roles = (mail: number) => mailLetters(mail, talk).map(letter => letter.id + ':' + letter.role);
    expect(roles(7)).toEqual(['1:CARRIES', '2:ABOUT', '3:THREAD']);
    expect(roles(8)).toEqual(['1:ABOUT', '2:THREAD', '3:THREAD']);
    expect(roles(10)).toEqual(['1:THREAD', '2:THREAD', '3:THREAD']);
    // Odpięcie źródła zabiera odziedziczone.
    expect(mailLetters(10, talk.filter(item => item.id !== 1)).map(letter => letter.id)).toEqual([2, 3]);
});
