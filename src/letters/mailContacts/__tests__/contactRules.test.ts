import { companyDomain, companyKey, isRobot, missing, ownText, pickEntity, readSignature } from '../contactRules';

const mail = `Dzień dobry,
przesyłam raport. Proszę o kontakt z Adamem Obcym, tel. 700 700 700.

Jan Łoś
Kierownik Budowy
Tel. 501-222-333
TESTBUD Spółka Akcyjna
00-001 Warszawa,
ul. Próbna 5
NIP: 123-456-32-18`;
const answer = (fields: object) => 'Oto wynik: ```json\n' + JSON.stringify(fields) + '\n```';

test('ze stopki wchodzi tylko to, co naprawdę jest w mailu', () => {
    const source = 'Nadawca: j.los@testbud.pl\n\n' + ownText(mail);
    expect(readSignature(answer({ name: 'Jan', surname: 'Łoś', position: 'Kierownik Budowy', cellphone: '501-222-333', phone: '22 111 22 33', company: 'TESTBUD Spółka Akcyjna',
        nip: '123-456-32-18', address: '00-001 Warszawa, ul. Próbna 5', www: 'www.testbud.pl' }), source)).toEqual({
        name: 'Jan', surname: 'Łoś', position: 'Kierownik Budowy', cellphone: '501-222-333', phone: '', company: 'TESTBUD Spółka Akcyjna',
        nip: '1234563218', address: '00-001 Warszawa, ul. Próbna 5', www: '' });
    expect(readSignature(answer({ nip: '123-456-32-19' }), source + ' 123-456-32-19').nip).toBe('');
    expect(readSignature(answer({ name: '', surname: '', cellphone: '501-222-333' }), source).cellphone).toBe('');
    expect(readSignature('nie wiem', source).surname).toBe('');
    const group = 'TESTBUD S.A. - Lider Konsorcjum\nINNA S.A. - Partner Konsorcjum';
    for (const company of ['TESTBUD S.A. - Lider Konsorcjum', 'TESTBUD S.A. - Lider Konsorcjum; INNA S.A. - Partner Konsorcjum'])
        expect(readSignature(answer({ company }), group).company).toBe('TESTBUD S.A.');
    expect(readSignature(answer({ company: 'Envi Konsulting', address: 'ul. Próbna 5' }), 'Envi Konsulting ul. Próbna 5')).toMatchObject({ company: '', address: '' });
});

test.each(['> cytat', 'From: Anna Nowak <a@x.pl>', '*From:* Anna', 'W dniu 2025-09-29 08:14, Anna Nowak napisał(a):', 'W dniu 03.11.2025 o 09:18, Anna Nowak pisze:',
    'czw., 18 wrz 2025 o 08:16 <a@x.pl> napisał(a):', '-----Original Message-----'])('cytat „%s” i cudza stopka pod nim odpadają', line => {
    expect(ownText(`Treść\r\nJan Łoś\r\n\r\n${line}\r\nAnna Nowak\r\ntel. 600`)).toBe('Treść\nJan Łoś');
});
test('zwykłe „W dniu” w treści niczego nie ucina', () => {
    expect(ownText('W dniu 02.11.2025 przesłałem projekt.\nJan Łoś')).toContain('Jan Łoś');
});
test('roboty, darmowa poczta i forma prawna', () => {
    for (const address of ['noreply@google.com', 'no-reply@a.pl', 'drive-shares-dm-noreply@google.com', 'mailer-daemon@s22.kylos.pl']) expect(isRobot(address)).toBe(true);
    expect(isRobot('biuro@firma.pl')).toBe(false);
    expect([companyDomain('a@poczta.onet.pl'), companyDomain('a@firma.pl')]).toEqual(['', 'firma.pl']);
    expect(new Set(['WUPRINŻ Spółka Akcyjna', 'Wuprinż S.A.', 'Wuprinż SA'].map(companyKey)).size).toBe(1);
    expect(companyKey('RAGEN Sp. z o.o.')).toBe(companyKey('Ragen spółka z ograniczoną odpowiedzialnością'));
    expect(companyKey('Gmina Test')).not.toBe(companyKey('Urząd Gminy Test'));
});
test('dopisuje tylko puste pola', () => {
    expect(missing({ phone: '1', email: '', position: ' ' }, { phone: '2', email: 'a@x.pl', position: '' })).toEqual({ email: 'a@x.pl' });
});
test('podmiot: NIP, domena, nazwa; niejednoznaczne zostaje bez wskazania', () => {
    const [a, b] = [{ id: 1, name: 'Gmina' }, { id: 2, name: 'Urząd' }];
    const none = { byNip: [], byPersons: [], byDomain: [], byName: [] };
    expect(pickEntity({ ...none, byNip: [b], byPersons: [a] })).toBe(b);
    expect(pickEntity({ ...none, byPersons: [a, b], byName: [b] })?.id).toBe(2);
    expect(pickEntity({ ...none, byDomain: [a, b] })).toBeUndefined();
    expect(pickEntity({ ...none, byDomain: [a, b], byName: [{ id: 3, name: 'Inna' }] })).toBeUndefined();
    expect(pickEntity({ ...none, byName: [a] })).toBe(a);
});
