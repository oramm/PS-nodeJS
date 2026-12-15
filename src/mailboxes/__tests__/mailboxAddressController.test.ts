import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../index', () => ({ app: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn(), use: jest.fn() } }));

import MailboxAddressController, { AddressChangeDeps, quotaForNewAccount, safeMessage } from '../MailboxAddressController';
import { DirectAdminUnknownResultError } from '../directAdminGateway';
import { AddressChange, MailboxRecord } from '../MailboxRepository';

const OLD = 'nys.gws.01.kpo@envi.com.pl';
const NEW = 'nysa.ik@envi.com.pl';

describe('zmiana adresu skrzynki (Controller, atrapy repozytorium, serwera i poczty)', () => {
    let mailbox: MailboxRecord;
    let changes: AddressChange[];
    let accounts: Set<string>;
    let forwarders: Map<string, string[]>;
    let calls: string[];
    let locked: boolean;
    let copy: jest.Mock<any>;
    let verify: jest.Mock<any>;
    let loginOk: boolean;
    let reports: string[];
    let deps: AddressChangeDeps;
    let controller: MailboxAddressController;
    let manage: boolean;

    beforeEach(() => {
        mailbox = { id: 4, code: 'nys-gws-01-kpo', address: OLD, projectId: 114, contractId: null, statusCode: 'ACTIVE',
            agentCopyStatus: 'NONE', agentCopyLastError: null, passwordVersion: 3 };
        changes = []; accounts = new Set([OLD]); forwarders = new Map(); calls = []; locked = false; loginOk = true; reports = []; manage = true;
        copy = jest.fn(async () => ({ ok: true, copied: 2, uidValidity: { INBOX: '1' } }));
        verify = jest.fn(async () => ({ ok: true }));
        deps = {
            canManage: async () => manage,
            report: async (m: string) => { reports.push(m); },
            password: (code, version) => `pw-${code}-${version}`,
            transaction: (async (cb: any) => cb({})) as any,
            repo: {
                get: async () => ({ ...mailbox }),
                openChange: async () => changes.find(c => c.statusCode !== 'DONE'),
                change: async (id: number) => { const c = changes.find(x => x.id === id); return c && { ...c }; },
                history: async () => changes,
                addressExists: async (a: string) => a === mailbox.address || changes.some(c => c.oldAddress === a || c.newAddress === a),
                insertChange: async (mailboxId: number, oldAddress: string, newAddress: string, personId: number | null, passwordVersion: number | null) => {
                    changes.push({ id: changes.length + 1, mailboxId, oldAddress, newAddress, statusCode: 'IN_PROGRESS', step: 'REQUESTED', passwordVersion,
                        copyState: null, detail: null, requestedByPersonId: personId, startedAt: new Date(), updatedAt: new Date(), finishedAt: null });
                    return changes.length;
                },
                updateChange: async (id: number, patch: any) => {
                    const { finished, ...rest } = patch;
                    Object.assign(changes.find(c => c.id === id)!, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
                    if (patch.statusCode === 'DONE') calls.push('done');
                },
                setAddress: async (_id: number, address: string) => { mailbox.address = address; calls.push('setAddress'); },
                acquireRunLock: async () => { if (locked) return null; locked = true; return {} as any; },
                releaseRunLock: async () => { locked = false; },
                isRunning: async () => locked,
            } as any,
            gateway: {
                accountExists: async (a: string) => accounts.has(a),
                forwarderExists: async (a: string) => forwarders.has(a.split('@')[0]),
                forwarderTargets: async (a: string) => forwarders.get(a.split('@')[0]) ?? [],
                accountQuota: async () => 'unlimited',
                create: jest.fn(async (a: string, pw: string, q?: string) => { calls.push(`create ${a} ${pw} ${q}`); accounts.add(a); }),
                deleteAccount: jest.fn(async (a: string) => { calls.push(`delete ${a}`); accounts.delete(a); }), // przekierowanie zostaje (sprawdzone na serwerze)
                redirectTo: jest.fn(async (o: string, n: string) => { calls.push(`redirect ${o}->${n}`); forwarders.set(o.split('@')[0], [n]); }),
            } as any,
            mail: {
                canLogin: async () => loginOk,
                copyMissing: (async (...args: any[]) => { calls.push('copy'); return copy(...args); }) as any,
                verifyCopied: (async (...args: any[]) => { calls.push('verify'); return verify(...args); }) as any,
            },
        };
        controller = new MailboxAddressController(deps);
    });

    const go = async (address = NEW) => { const c = await controller.start(4, address, 7); return controller.run(c.id); };

    it('kolejność: konto z hasłem i bez limitu -> przekierowanie przy starym koncie -> kopia -> kontrola -> usunięcie -> zapis w PS', async () => {
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(calls).toEqual([`create ${NEW} pw-nys-gws-01-kpo-3 0`, `redirect ${OLD}->${NEW}`, 'copy', 'verify', `delete ${OLD}`, 'setAddress', 'done']);
        expect(mailbox).toMatchObject({ address: NEW, code: 'nys-gws-01-kpo', passwordVersion: 3 });
        expect(changes[0]).toMatchObject({ step: 'OLD_DELETED', oldAddress: OLD, newAddress: NEW, requestedByPersonId: 7 });
    });

    it('kontrola kopii niezgodna: STOP, stare konto i przekierowanie nietknięte, opis zawiera faktyczny stan kont', async () => {
        verify.mockResolvedValue({ ok: false, detail: 'W nowym koncie brakuje wiadomości ze starego: INBOX (brakuje 1).' });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('brakuje 1');
        expect(done!.detail).toContain('Ostatni potwierdzony krok: poczta skopiowana');
        expect(done!.detail).toContain('stare konto istnieje');
        expect(calls.some(c => c.startsWith('delete') || c === 'setAddress')).toBe(false);
        expect(mailbox.address).toBe(OLD);
    });

    it('restart w połowie: wznowienie zaczyna od pierwszego niezakończonego kroku i niczego nie dubluje', async () => {
        verify.mockResolvedValueOnce({ ok: false, detail: 'przerwane' });
        const first = await go();
        expect(first!.step).toBe('COPIED');
        calls.length = 0;
        const again = await controller.start(4, NEW, 7);
        expect(again.id).toBe(first!.id);
        expect((await controller.run(again.id))!.statusCode).toBe('DONE');
        expect(calls).toEqual(['verify', `delete ${OLD}`, 'setAddress', 'done']);
    });

    it('stare konto nie istnieje (Nysa): tylko nowe konto z przekierowaniem, bez kopii i usuwania', async () => {
        accounts.clear();
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(calls).toEqual([`create ${NEW} pw-nys-gws-01-kpo-3 undefined`, `redirect ${OLD}->${NEW}`, 'setAddress', 'done']);
    });

    it('konto docelowe istnieje bez śladu w historii: UNCLEAR, bez kopiowania i bez przekierowania', async () => {
        const started = await controller.start(4, NEW, 7);
        accounts.add(NEW);
        const done = await controller.run(started.id);
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(calls).toEqual([]);
    });

    it('konto docelowe nie przyjmuje zarządzanego hasła: UNCLEAR', async () => {
        loginOk = false;
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('zarządzanego hasła');
        expect(calls.some(c => c.startsWith('redirect'))).toBe(false);
    });

    it('niejasna odpowiedź panelu przy zakładaniu konta: UNCLEAR bez ponowienia; wznowienie po zalogowaniu przyjmuje konto', async () => {
        (deps.gateway.create as jest.Mock<any>).mockImplementationOnce(async () => { accounts.add(NEW); throw new DirectAdminUnknownResultError('?'); });
        const first = await go();
        expect(first!.statusCode).toBe('UNCLEAR');
        expect(first!.step).toBe('CREATING');
        expect(deps.gateway.create).toHaveBeenCalledTimes(1);
        expect((await controller.run(first!.id))!.statusCode).toBe('DONE');
        expect(deps.gateway.create).toHaveBeenCalledTimes(1);
    });

    it('przekierowanie znika po usunięciu konta: odtworzone od razu i zgłoszone', async () => {
        (deps.gateway.deleteAccount as jest.Mock<any>).mockImplementation(async (a: any) => { accounts.delete(a); forwarders.clear(); });
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(calls.filter(c => c.startsWith('redirect'))).toHaveLength(2);
        expect(reports.join()).toContain('odtworzone');
    });

    it('usunięcie konta bez potwierdzenia na serwerze: UNCLEAR, zapis w PS nie następuje', async () => {
        (deps.gateway.deleteAccount as jest.Mock<any>).mockImplementation(async () => { throw new DirectAdminUnknownResultError('?'); });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(mailbox.address).toBe(OLD);
    });

    it('wersja hasła zmieniona w trakcie: UNCLEAR przed jakąkolwiek zmianą na serwerze', async () => {
        const started = await controller.start(4, NEW, 7);
        mailbox.passwordVersion = 4;
        const done = await controller.run(started.id);
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(calls).toEqual([]);
    });

    it('wykonawca już pracuje (blokada zajęta): drugi nic nie robi i zwrot 409 przy ponowieniu zlecenia', async () => {
        const started = await controller.start(4, NEW, 7);
        locked = true;
        await controller.run(started.id);
        expect(calls).toEqual([]);
        await expect(controller.start(4, NEW, 7)).rejects.toMatchObject({ status: 409 });
        expect((await controller.history(4)).running).toBe(true);
    });

    it('uprawnienia i zakres: bez prawa zarządzania 403, skrzynka ogólnofirmowa 409, brak hasła PS 409', async () => {
        manage = false;
        await expect(controller.request(4, NEW, undefined)).rejects.toMatchObject({ status: 403 });
        manage = true;
        mailbox.projectId = null;
        await expect(controller.request(4, NEW, undefined)).rejects.toMatchObject({ status: 409 });
        mailbox.projectId = 114; mailbox.passwordVersion = null;
        await expect(controller.request(4, NEW, undefined)).rejects.toMatchObject({ status: 409 });
    });

    it('walidacja: obca domena, adres zajęty (też z historii), istniejący na serwerze, inny adres przy otwartej zmianie', async () => {
        await expect(controller.start(4, 'ktos@example.com', 1)).rejects.toMatchObject({ status: 400 });
        await expect(controller.start(4, OLD, 1)).rejects.toMatchObject({ status: 400 });
        changes.push({ id: 9, mailboxId: 99, oldAddress: 'dawny@envi.com.pl', newAddress: 'x@envi.com.pl', statusCode: 'DONE' } as any);
        await expect(controller.start(4, 'dawny@envi.com.pl', 1)).rejects.toMatchObject({ status: 400 });
        accounts.add('zajety@envi.com.pl');
        await expect(controller.start(4, 'zajety@envi.com.pl', 1)).rejects.toMatchObject({ status: 409 });
        changes.length = 0;
        await controller.start(4, NEW, 1);
        await expect(controller.start(4, 'inny@envi.com.pl', 1)).rejects.toMatchObject({ status: 409 });
    });

    it('do historii i logów nie trafia tekst nieznanego wyjątku (np. z hasłem)', async () => {
        copy.mockImplementation(async () => { throw new Error('LOGIN user pass=SekretneHaslo123'); });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(`${done!.detail}${reports.join()}`).not.toContain('SekretneHaslo123');
        expect(safeMessage(new Error('pass=Tajne'))).not.toContain('Tajne');
    });

    it('pojemność: bez limitu zostaje bez limitu, liczba zostaje, reszta = domyślna', () => {
        expect([quotaForNewAccount('unlimited'), quotaForNewAccount('100'), quotaForNewAccount(undefined), quotaForNewAccount('x')]).toEqual(['0', '100', undefined, undefined]);
    });
});
