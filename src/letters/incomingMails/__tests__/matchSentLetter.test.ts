import { hasNumberToken, matchSentLetter, SentMatchCandidate, SentMatchMail, warsawDay } from '../matchSentLetter';

const mail = (over: Partial<SentMatchMail> = {}): SentMatchMail => ({
    id: 1, day: '2026-12-10', subject: 'Pismo 7093 w sprawie odbioru', attachmentNames: [], recipients: ['klient@gmina.pl'], hasPdf: true, ...over,
});
const letter = (over: Partial<SentMatchCandidate> = {}): SentMatchCandidate => ({
    id: 10, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', incomingMailId: null, entityEmails: ['klient@gmina.pl'], ...over,
});

describe('matchSentLetter', () => {
    test('HIGH: jedno pismo z numerem, dokladny adres i data, niepowiazane', () => {
        expect(matchSentLetter(mail(), [letter()])).toMatchObject({ level: 'HIGH', letterId: 10, letterNumber: '7093' });
    });
    test('numer w nazwie zalacznika tez liczy sie jako N', () => {
        expect(matchSentLetter(mail({ subject: 'Odpowiedz', attachmentNames: ['7093.pdf'] }), [letter()]).level).toBe('HIGH');
    });
    test('domena nie wystarcza: ta sama domena, inny adres to CONFLICT', () => {
        expect(matchSentLetter(mail({ recipients: ['inny@gmina.pl'] }), [letter()]).level).toBe('CONFLICT');
    });
    test('LOW: numer i data, podmioty bez e-maili', () => {
        expect(matchSentLetter(mail(), [letter({ entityEmails: [] })]).level).toBe('LOW');
    });
    test('LOW bez numeru: jedyne zatwierdzone pismo, adres i data, PDF w mailu', () => {
        expect(matchSentLetter(mail({ subject: 'Odpowiedz' }), [letter()])).toMatchObject({ level: 'LOW', letterId: 10 });
        expect(matchSentLetter(mail({ subject: 'Odpowiedz', hasPdf: false }), [letter()]).level).toBe('NONE');
        expect(matchSentLetter(mail({ subject: 'Odpowiedz' }), [letter({ incomingMailId: 99 })]).level).toBe('NONE');
        expect(matchSentLetter(mail({ subject: 'Odpowiedz' }), [letter(), letter({ id: 11, number: '7094' })]).level).toBe('NONE');
    });
    test('CONFLICT: numer pasuje do kilku pism', () => {
        expect(matchSentLetter(mail({ subject: '7093 i 7094' }), [letter(), letter({ id: 11, number: '7094' })]).level).toBe('CONFLICT');
    });
    test('CONFLICT: pismo powiazane z innym mailem; z tym samym to NONE', () => {
        expect(matchSentLetter(mail(), [letter({ incomingMailId: 55 })]).level).toBe('CONFLICT');
        expect(matchSentLetter(mail(), [letter({ incomingMailId: 1 })]).level).toBe('NONE');
    });
    test('CONFLICT: mail starszy niz pismo; NONE: mail po 45 dniach', () => {
        expect(matchSentLetter(mail({ day: '2026-12-01' }), [letter()]).level).toBe('CONFLICT');
        expect(matchSentLetter(mail({ day: '2027-01-30' }), [letter()]).level).toBe('NONE');
    });
    test('pisma anulowane sa wykluczone', () => {
        expect(matchSentLetter(mail(), [letter({ status: 'Anulowany' })]).level).toBe('NONE');
    });
    test('NONE: nic nie pasuje', () => {
        expect(matchSentLetter(mail({ subject: 'Zwykly mail' }), []).level).toBe('NONE');
    });
});

test('granice tokenu: 7093 nie trafia w 170930 ani A7093', () => {
    expect(hasNumberToken('Pismo 170930', '7093')).toBe(false);
    expect(hasNumberToken('A7093', '7093')).toBe(false);
    expect(hasNumberToken('pismo-7093.pdf', '7093')).toBe(true);
});

test('dzien w Europe/Warsaw: 23:30 UTC to juz nastepny dzien', () => {
    expect(warsawDay(new Date('2026-12-10T23:30:00Z'))).toBe('2026-12-11');
});
