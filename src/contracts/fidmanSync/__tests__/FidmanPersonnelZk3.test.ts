jest.mock('../../../tools/ToolsDb');
import {
    buildContractPersonnelPayload, enqueueFidmanPersonnelForPerson, enqueueFidmanPersonnelPush,
    fidmanSkipReasonLabel, isEnviTaxNumber,
} from '../FidmanSync';

/**
 * ZK-3: lista osob kontraktu - tylko ENVI, telefon tylko przy zgodzie, ponowne kolejkowanie po zmianie osoby.
 * Atrapa połączenia odtwarza semantykę zapytań (role -> umowy -> lista -> kolejka) na danych w pamięci,
 * więc testy sprawdzają wynik (jakie wpisy powstały), nie kształt SQL.
 */
const ENVI_NIP = '747-191-75-75';

type Role = { Id: number; ContractId: number | null; ProjectOurId: string | null; PersonId: number; Name: string; GroupName?: string; FidmanPhoneConsent: number };
let roles: Role[];
let persons: Record<number, any>;
let contracts: { Id: number; TypeId: number; FidmanSyncEnabled: number; ProjectOurId: string | null }[];
let outbox: any[];

const person = (over: any = {}) => ({
    Name: 'Jan', Surname: 'Kowalski', Email: 'jan@envi.pl', Cellphone: '600100200', TaxNumber: ENVI_NIP, ...over,
});
const role = (over: Partial<Role> = {}): Role => ({
    Id: roles.length + 1, ContractId: 42, ProjectOurId: null, PersonId: 7, Name: 'Inspektor', FidmanPhoneConsent: 0, ...over,
});

function makeConn(): any {
    return {
        query: jest.fn(async (sql: string, params: any[]) => {
            if (sql.startsWith('SELECT ContractId, ProjectOurId FROM Roles')) {
                return [roles.filter((r) => r.PersonId === params[0])];
            }
            if (sql.includes('FROM Contracts c') && sql.includes('c.FidmanSyncEnabled')) {
                return [contracts.filter((c) => params.includes(c.Id) || (c.ProjectOurId && params.includes(c.ProjectOurId)))];
            }
            if (sql.includes('FROM Contracts WHERE Id = ? FOR UPDATE')) return [[{ Id: params[0] }]];
            if (sql.includes('r.ContractId IS NULL')) {
                const contract = contracts.find((c) => c.Id === params[0])!;
                return [roles
                    .filter((r) => r.ContractId === contract.Id ||
                        (r.ContractId == null && r.ProjectOurId === contract.ProjectOurId))
                    .map((r) => ({
                        PersonId: r.PersonId, FirstName: persons[r.PersonId].Name, LastName: persons[r.PersonId].Surname,
                        Email: persons[r.PersonId].Email, Cellphone: persons[r.PersonId].Cellphone,
                        EntityTaxNumber: persons[r.PersonId].TaxNumber, LoginEmail: null,
                        RoleName: r.Name, GroupName: r.GroupName ?? 'Inżynier', FidmanPhoneConsent: r.FidmanPhoneConsent,
                    }))];
            }
            if (sql.includes('FROM FidmanSyncOutbox') && sql.includes("Kind = 'contract.personnel'")) {
                // Odwzorowuje zapytanie: najnowszy wpis rodzaju i umowy, bez filtra statusu (status ocenia kod).
                expect(sql).not.toMatch(/Status IN/);
                const mine = outbox.filter((o) => o.Kind === 'contract.personnel' && o.RefId === params[0]);
                return [mine.slice(-1).map((o) => ({ Payload: o.Payload, Status: o.Status }))];
            }
            throw new Error(`Nieobsłużone zapytanie: ${sql}`);
        }),
        execute: jest.fn(async (sql: string, params: any[]) => {
            if (sql.startsWith('INSERT')) {
                outbox.push({ Id: outbox.length + 1, Kind: params[0], RefId: params[1], Payload: params[2], Status: 'PENDING' });
                return [{ insertId: outbox.length }];
            }
            if (sql.includes("SkipReason = 'SUPERSEDED'")) {
                const kind = /Kind = '([^']+)'/.exec(sql)![1];
                for (const o of outbox) {
                    if (o.Kind === kind && o.RefId === params[0] && o.Id < params[1] && ['PENDING', 'FAILED'].includes(o.Status)) {
                        o.Status = 'SKIPPED'; o.SkipReason = 'SUPERSEDED';
                    }
                }
                return [{}];
            }
            throw new Error(`Nieobsłużony zapis: ${sql}`);
        }),
    };
}

beforeEach(() => {
    roles = [];
    persons = { 7: person() };
    contracts = [
        { Id: 42, TypeId: 3, FidmanSyncEnabled: 1, ProjectOurId: 'PRJ.1' },
        { Id: 43, TypeId: 3, FidmanSyncEnabled: 1, ProjectOurId: 'PRJ.2' },
        { Id: 44, TypeId: 3, FidmanSyncEnabled: 0, ProjectOurId: 'PRJ.3' },
    ];
    outbox = [];
});

const payloadOf = (entryId: number) => JSON.parse(outbox[entryId - 1].Payload);

describe('ZK-3 tylko osoby ENVI w liście', () => {
    it.each(['747-191-75-75', '7471917575', 'PL 747 191 75 75', ' 747-191-75-75 '])('rozpoznaje NIP ENVI zapisany jako %j', (nip) => {
        expect(isEnviTaxNumber(nip)).toBe(true);
    });
    it.each([null, undefined, '', '0000000001', '123-456-78-90'])('nie rozpoznaje %j jako ENVI', (nip) => {
        expect(isEnviTaxNumber(nip)).toBe(false);
    });

    it('osoba spoza ENVI z rolą nie jedzie, osoba ENVI obok niej jedzie (próba pozytywna)', async () => {
        persons[8] = person({ Name: 'Anna', Surname: 'Zewn', Email: 'anna@firma-obca.pl', TaxNumber: '123-456-78-90' });
        persons[9] = person({ Name: 'Bez', Surname: 'Podmiotu', Email: 'bez@envi.pl', TaxNumber: null });
        roles.push(role({ PersonId: 8 }), role({ PersonId: 7 }), role({ PersonId: 9 }));
        const { payload } = await buildContractPersonnelPayload(42, makeConn());
        expect(payload.personnel.map((p) => p.psPersonId)).toEqual([7]);
    });

    it('GLOS_INSPEKTORA-2: inspektor z własną firmą jedzie samym numerem, inne role i grupy spoza ENVI wcale', async () => {
        const outside = { Surname: 'Zewn', Email: 'x@firma-obca.pl', TaxNumber: '123-456-78-90' };
        for (const id of [8, 9, 10, 11]) persons[id] = person(outside);
        roles.push(role({ PersonId: 7 }), role({ PersonId: 9, Name: 'Projektant' }), role({ PersonId: 10, Name: 'Inspektor', GroupName: 'Zamawiający' }),
            role({ PersonId: 11, Name: 'Koordynator, INSPEKTOR nadzoru' }), role({ PersonId: 8, Name: 'inspektor robót sanitarnych' }), role({ PersonId: 8, Name: 'Inspektor' }));
        const { payload } = await buildContractPersonnelPayload(42, makeConn());
        expect(payload.personnel.map((p) => p.psPersonId)).toEqual([7]);
        expect(payload.inspectors).toEqual([8, 11]);
        expect(JSON.stringify(payload)).not.toMatch(/Zewn|firma-obca/);
    });

    it('bez inspektorów z własnymi firmami pola nie ma, więc FIDman sprzed zmiany dalej przyjmuje listę', async () => {
        roles.push(role({ PersonId: 7 }));
        expect((await buildContractPersonnelPayload(42, makeConn())).payload).not.toHaveProperty('inspectors');
    });

    it('zmiana nazwiska osoby spoza ENVI niczego nie kolejkuje, bo lista się nie zmienia', async () => {
        persons[8] = person({ Surname: 'Zewn', TaxNumber: '123-456-78-90' });
        roles.push(role({ PersonId: 7 }), role({ PersonId: 8 }));
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        persons[8].Surname = 'Zmienione';
        expect(await enqueueFidmanPersonnelForPerson(8, conn)).toEqual([]);
        expect(outbox).toHaveLength(1);
    });
});

describe('ZK-3 telefon tylko przy roli ze zgodą', () => {
    it('telefon jest przy roli ze znacznikiem, a przy roli bez znacznika pola nie ma', async () => {
        roles.push(role({ Name: 'Inspektor', FidmanPhoneConsent: 1 }), role({ Name: 'Kierownik', FidmanPhoneConsent: 0 }));
        const { payload } = await buildContractPersonnelPayload(42, makeConn());
        expect(payload.personnel).toEqual([
            expect.objectContaining({ roleName: 'Inspektor', phone: '600100200' }),
            expect.not.objectContaining({ phone: expect.anything() }),
        ]);
        expect(payload.personnel[1]).not.toHaveProperty('phone');
    });

    it.each([null, '', '   ', '1'.repeat(26)])('zgoda przy telefonie %j nie wysyła pola (brak albo za długi)', async (Cellphone) => {
        persons[7].Cellphone = Cellphone;
        roles.push(role({ FidmanPhoneConsent: 1 }));
        const { payload } = await buildContractPersonnelPayload(42, makeConn());
        expect(payload.personnel).toHaveLength(1);
        expect(payload.personnel[0]).not.toHaveProperty('phone');
    });

    it('telefon o długości granicznej 25 znaków jedzie przycięty ze spacji, nie obcięty', async () => {
        persons[7].Cellphone = `  ${'6'.repeat(25)}  `;
        roles.push(role({ FidmanPhoneConsent: 1 }));
        expect((await buildContractPersonnelPayload(42, makeConn())).payload.personnel[0].phone).toBe('6'.repeat(25));
    });

    it('ta sama rola z umowy i z projektu: zgoda w jednej kopii wystarcza, wpis jest jeden', async () => {
        roles.push(role({ ContractId: 42, FidmanPhoneConsent: 0 }), role({ ContractId: null, ProjectOurId: 'PRJ.1', FidmanPhoneConsent: 1 }));
        const { payload } = await buildContractPersonnelPayload(42, makeConn());
        expect(payload.personnel).toHaveLength(1);
        expect(payload.personnel[0].phone).toBe('600100200');
    });
});

describe('ZK-3 ponowne kolejkowanie po zmianie osoby', () => {
    it('zmiana nazwiska: nowy wpis dla każdej umowy z wysyłką, na której osoba ma rolę (przez rolę projektową także)', async () => {
        roles.push(role({ ContractId: 42 }), role({ ContractId: null, ProjectOurId: 'PRJ.2' }), role({ ContractId: 44 }));
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        await enqueueFidmanPersonnelPush(43, conn);
        const before = outbox.length;
        persons[7].Surname = 'Nowak';
        const ids = await enqueueFidmanPersonnelForPerson(7, conn);
        expect(before).toBe(2);
        expect(ids).toHaveLength(2);
        expect(outbox.filter((o) => ids.includes(o.Id)).map((o) => o.RefId).sort()).toEqual([42, 43]);
        expect(payloadOf(ids[0]).personnel[0].lastName).toBe('Nowak');
        // umowa 44 nie ma włączonej wysyłki: bez wpisu.
        expect(outbox.some((o) => o.RefId === 44)).toBe(false);
    });

    it.each([
        ['imię', 'Name', 'Janusz', 'firstName'],
        ['e-mail', 'Email', 'nowy@envi.pl', 'email'],
    ])('zmiana pola %s kolejkuje listę', async (_n, column, value, field) => {
        roles.push(role());
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        persons[7][column] = value;
        const ids = await enqueueFidmanPersonnelForPerson(7, conn);
        expect(ids).toHaveLength(1);
        expect(payloadOf(ids[0]).personnel[0][field]).toBe(value);
    });

    it('osoba bez roli: brak wpisu', async () => {
        persons[8] = person({ Name: 'Bez', Surname: 'Roli' });
        roles.push(role({ PersonId: 7 }));
        expect(await enqueueFidmanPersonnelForPerson(8, makeConn())).toEqual([]);
        expect(outbox).toHaveLength(0);
    });

    it('zmiana telefonu osoby bez zgody przy żadnej roli: brak wpisu', async () => {
        roles.push(role({ FidmanPhoneConsent: 0 }));
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        persons[7].Cellphone = '511222333';
        expect(await enqueueFidmanPersonnelForPerson(7, conn)).toEqual([]);
        expect(outbox).toHaveLength(1);
    });

    it('zmiana telefonu osoby ze zgodą: wpis z nowym numerem', async () => {
        roles.push(role({ FidmanPhoneConsent: 1 }));
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        persons[7].Cellphone = '511222333';
        const ids = await enqueueFidmanPersonnelForPerson(7, conn);
        expect(ids).toHaveLength(1);
        expect(payloadOf(ids[0]).personnel[0].phone).toBe('511222333');
    });

    it('zmiana znacznika zgody przy roli zmienia listę (zapis roli kolejkuje ją zawsze)', async () => {
        roles.push(role({ FidmanPhoneConsent: 0 }));
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        roles[0].FidmanPhoneConsent = 1;
        const id = await enqueueFidmanPersonnelPush(42, conn, true);
        expect(id).not.toBeNull();
        expect(payloadOf(id!).personnel[0].phone).toBe('600100200');
    });

    it('lista bez zmian po zapisie osoby nie tworzy wpisu, także gdy poprzedni jest już wysłany', async () => {
        roles.push(role());
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        outbox[0].Status = 'SENT';
        expect(await enqueueFidmanPersonnelForPerson(7, conn)).toEqual([]);
    });

    it('lista różna od poprzedniej, gdy poprzedni wpis jest tylko FAILED: wpis powstaje', async () => {
        roles.push(role());
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        outbox[0].Status = 'FAILED';
        expect(await enqueueFidmanPersonnelForPerson(7, conn)).toHaveLength(1);
    });

    it('lista A wysłana, B nieudana (FAILED), powrót do A: powstaje nowy wpis z treścią A', async () => {
        roles.push(role());
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        outbox[0].Status = 'SENT';
        persons[7].Surname = 'Nowak';
        const [idB] = await enqueueFidmanPersonnelForPerson(7, conn);
        outbox[idB - 1].Status = 'FAILED';
        persons[7].Surname = 'Kowalski';
        const ids = await enqueueFidmanPersonnelForPerson(7, conn);
        expect(ids).toHaveLength(1);
        expect(payloadOf(ids[0]).personnel[0].lastName).toBe('Kowalski');
    });

    it('nowy wpis zastępuje starszy niedostarczony, a wysłanego nie rusza', async () => {
        roles.push(role());
        const conn = makeConn();
        await enqueueFidmanPersonnelPush(42, conn);
        await enqueueFidmanPersonnelPush(42, conn);
        outbox[1].Status = 'SENT';
        await enqueueFidmanPersonnelPush(42, conn);
        expect(outbox.map((o) => [o.Status, o.SkipReason ?? null])).toEqual([
            ['SKIPPED', 'SUPERSEDED'], ['SENT', null], ['PENDING', null],
        ]);
    });

    it('zapis bez połączenia wołającego otwiera własną transakcję i nie rzuca błędu przy awarii', async () => {
        const ToolsDb = jest.requireMock('../../../tools/ToolsDb').default;
        ToolsDb.transaction.mockRejectedValueOnce(new Error('baza padła'));
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await enqueueFidmanPersonnelForPerson(7)).toEqual([]);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('ZK-3 powód pominięcia nowszej listy', () => {
    it('STALE_PERSONNEL_SET jest rozpoznany i ma opis po polsku', () => {
        expect(fidmanSkipReasonLabel('STALE_PERSONNEL_SET')).toBe(
            'FIDman ma już nowszą listę osób tej umowy — starsza nie została zastosowana.');
        expect(fidmanSkipReasonLabel('STALE_PERSONNEL_SET')).not.toContain('Nieznany');
    });
});
