import { simpleParser } from 'mailparser';
import { addresses, checkSize, envelope, letterSubject, MAX_RAW, quote, references, Snapshot, stalled, transition } from '../dispatchRules';
import { compose, greet, makeProjectFooter } from '../dispatchComposer';
import { classifySmtpOutcome } from '../smtpOutcome';

const to = 'a@test.pl', cc = 'dw@test.pl';
const outcome = (r: any) => classifySmtpOutcome(r, [to], [to, cc]).result;
test('250 wymaga przyjęcia każdego Do, DW może być odrzucony', () => {
    expect(outcome({ response: '250 OK', accepted: [to, cc] })).toBe('ACCEPTED');
    expect(outcome({ response: '250 OK', accepted: [to], rejected: [cc] })).toBe('ACCEPTED');
    expect(outcome({ response: '250 OK', accepted: [cc], rejected: [to] })).toBe('PARTIAL');
});
test('tylko pełna odmowa MAIL FROM, wszystkich RCPT lub końca DATA', () => {
    const err = { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550, response: '550 no' };
    expect(outcome({ ...err, rejectedErrors: [to, cc].map(recipient => ({ ...err, recipient })) })).toBe('REJECTED');
    expect(outcome({ ...err, command: 'MAIL FROM' })).toBe('REJECTED');
    expect(outcome({ code: 'EMESSAGE', command: 'DATA', responseCode: 552, response: '552 too large' })).toBe('REJECTED');
    for (const code of ['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', err.code]) expect(outcome({ ...err, code })).toBe('UNKNOWN');
});
test('przejścia odrzucają stare wyniki, cofnięcie unieważnia próbę, SENT nieodwracalny', () => {
    const s: Snapshot = { state: 'SENDING', attempt: 2, smtpStartedAt: new Date(), clarifyReason: null, copyState: 'NONE' };
    expect(transition(s, 'ACCEPTED', 1)).toBeNull();
    expect(transition(s, 'ACCEPTED', 2)?.state).toBe('SENT');
    expect(transition({ ...s, state: 'SENT' }, 'REJECTED', 2)).toBeNull();
    const unknown: Snapshot = { ...s, state: 'TO_CLARIFY', clarifyReason: 'UNKNOWN' };
    expect(transition(unknown, 'RESEND', 2)).toBeNull();
    expect(transition(unknown, 'RESEND', 2, true)?.attempt).toBe(3);
    expect(transition(unknown, 'BACK_TO_DRAFT', 2)).toBeNull();
    expect(transition(unknown, 'CONFIRM_SENT', 2)?.state).toBe('SENT');
    const partial: Snapshot = { ...unknown, clarifyReason: 'PARTIAL' };
    expect(transition(partial, 'CONFIRM_SENT', 2)?.state).toBe('SENT');
    expect(transition(partial, 'BACK_TO_DRAFT', 2)).toBeNull();
    expect(transition(partial, 'BACK_TO_DRAFT', 2, true)).toMatchObject({ state: 'DRAFT', attempt: 3 });
    expect(transition({ ...partial, copyState: 'PENDING' }, 'BACK_TO_DRAFT', 2, true)).toBeNull();
    expect(transition({ ...partial, copyState: 'PENDING' }, 'CONFIRM_SENT', 2)?.state).toBe('SENT');
    expect(transition(partial, 'RESEND', 2)).toBeNull();
    expect(transition(partial, 'ACCEPTED', 2)).toBeNull();
});
test('przed SMTP limit biegnie od przejęcia, potem od rozpoczęcia transmisji', () => {
    const preparing = { state: 'SENDING' as const, attempt: 2, clarifyReason: null, smtpStartedAt: null, claimedAt: new Date(0), copyState: 'NONE' as const };
    expect(stalled(preparing, 900000)).toBeNull();
    expect(stalled(preparing, 900001)).toBe('PRE_FAILURE');
    const sending = { ...preparing, smtpStartedAt: new Date(840000) };
    expect(stalled(sending, 900001)).toBeNull();
    expect(stalled(sending, 1740000)).toBeNull();
    expect(stalled(sending, 1740001)).toBe('UNKNOWN');
    expect(stalled({ ...sending, claimedAt: null }, 1740001)).toBe('UNKNOWN');
    expect(stalled({ ...preparing, claimedAt: null }, 1740001)).toBeNull();
});
test('ostateczna koperta, limity, cytowanie, wątek', () => {
    const list = addresses('A <a@test.pl>, A@TEST.pl');
    expect(list).toHaveLength(1);
    expect(() => addresses('zły adres')).toThrow('„zły adres”');
    expect(() => addresses('a@test.pl,biuro@firma.test. ')).toThrow('„biuro@firma.test.”');
    // Bez separatora Anna nie dostałaby maila, a nikt by o tym nie wiedział.
    expect(() => addresses("Anna anna@test.pl 'Dariusz' < > <dariusz@test.pl>")).toThrow('Oddziel adresy przecinkiem');
    expect(() => addresses('jan@test.pl ola@test.pl')).toThrow('Oddziel adresy przecinkiem');
    expect(addresses('"jan@test.pl" <jan@test.pl>')).toHaveLength(1);
    expect(() => envelope(to, list, [])).toThrow();
    expect(() => envelope(to, list, addresses(cc), 'a@test.pl')).toThrow();
    expect(envelope(to, list, [], '.*@test\\.pl').to).toEqual([to]);
    expect(() => envelope(to, addresses(Array.from({ length: 151 }, (_, i) => i + to).join(',')), [], '.*')).toThrow();
    checkSize(MAX_RAW);
    expect(() => checkSize(MAX_RAW + 1)).toThrow();
    expect(quote('a\nb')).toBe('> a\n> b');
    expect(references(Array.from({ length: 23 }, (_, i) => '<' + i + '>').join(' '), '<z>').split(' ')).toHaveLength(20);
    expect(letterSubject('42', 'x'.repeat(250))).toHaveLength(200);
});
test('stopka: firma bez wspólników, osoba, adres projektu i jedno pożegnanie', () => {
    const footer = makeProjectFooter({ name: 'Jan Testowy', phone: '600100200' }, 'projekt@envi.com.pl');
    expect(greet(footer, 'Treść')).toBe('Pozdrawiam,\nJan Testowy\nEnvi Konsulting\nul. Jana Brzechwy 3, 49-305 Brzeg\nkom.      600 100 200\n' +
        'e-mail    projekt@envi.com.pl\nwww       www.envi.com.pl   www.FIDman.eu   www.e-Aquamatic.pl\n\nWiadomość wysłana z systemu ERP ENVI');
    const role = (name: string | null) => makeProjectFooter({ name: 'Jan', phone: null, role: name }, 'p@envi.com.pl').split('\n').slice(0, 3);
    expect(role('Asystent Inżyniera')).toEqual(['Jan', 'Asystent Inżyniera', 'Envi Konsulting']);
    expect(role('Kierownik Zespołu')).toEqual(['Jan', 'Inżynier Kontraktu – Kierownik zespołu', 'Envi Konsulting']);
    expect(role(null)[1]).toBe('Envi Konsulting');
    for (const body of ['Pismo.\n\nZ poważaniem', 'Tekst.\nPozdrawiam,\nJan', 'Tekst\r\nPOZDRAWIAM\r\n\r\n> cytat'])
        expect(greet(footer, body)).toBe(footer);
    expect(greet(footer, 'Odpowiedź\n\n> Pozdrawiam')).toBe('Pozdrawiam,\n' + footer);
    // Zapis szkicu liczy pożegnanie od nowa.
    expect(greet(greet(footer, ''), 'Z poważaniem')).toBe(footer);
    expect(greet(greet(footer, ''), '')).toBe('Pozdrawiam,\n' + footer);
});
test('MIME: nagłówki, polskie znaki i stopka projektu', async () => {
    const raw = await compose({
        fromName: 'Żaneta | ENVI - A', fromAddress: to, to: addresses(cc), cc: [],
        subject: 'Zażółć', bodyText: 'Treść <tekst>', footer: makeProjectFooter({ name: 'Żaneta', phone: null }, to),
        inReplyTo: '<parent@test.pl>', referencesHeader: '<parent@test.pl>'
    }, '<ps-x@envi.com.pl>', new Date(), []);
    const mail = await simpleParser(raw);
    expect(mail.subject).toBe('Zażółć');
    expect(mail.messageId).toBe('<ps-x@envi.com.pl>');
    expect(mail.inReplyTo).toBe('<parent@test.pl>');
    expect(mail.replyTo?.value[0].address).toBe(to);
    expect(mail.html).toContain('&lt;tekst&gt;');
    expect(mail.text).toContain('Żaneta');
    expect(mail.text).not.toMatch(/nie odpowiadaj/i);
    expect(mail.headers.has('sender')).toBe(false);
});
