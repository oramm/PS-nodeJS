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
                        copyState: null, cleanupStatus: null, cleanupDetail: null, detail: null, requestedByPersonId: personId, startedAt: new Date(), updatedAt: new Date(), finishedAt: null });
                    return changes.length;
                },
                keptOldAddresses: async () => changes.filter(c => c.statusCode === 'DONE').map(c => c.oldAddress),
                updateChange: async (id: number, patch: any) => {
                    const { finished, cleanupRequestedByPersonId, unlessDone, ...rest } = patch;
                    if (unlessDone && changes.find(c => c.id === id)!.statusCode === 'DONE') return;
                    Object.assign(changes.find(c => c.id === id)!, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
                    if (patch.statusCode === 'DONE') calls.push('done');
                },
                setAddress: async (_id: number, address: string) => { mailbox.address = address; calls.push('setAddress'); },
                acquireRunLock: async () => { if (locked) return null; locked = true; return {} as any; },
                releaseRunLock: async () => { locked = false; },
                isRunning: async () => locked,
                acquireAddressLock: async () => ({} as any),
                releaseAddressLock: async () => undefined,
            } as any,
            gateway: {
                accountExists: async (a: string) => accounts.has(a),
                forwarderExists: async (a: string) => forwarders.has(a.split('@')[0]),
                forwarderTargets: async (a: string) => forwarders.get(a.split('@')[0]) ?? [],
                accountQuota: async () => 'unlimited',
                create: jest.fn(async (a: string, pw: string, q?: string) => { calls.push(`create ${a} ${pw} ${q}`); accounts.add(a); }),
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

    it('kolejność zmiany: nowe konto -> przekierowanie przy starym -> kopia -> kontrola -> zapis w PS (SWITCHED); stare konto zostaje', async () => {
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(calls).toEqual([`create ${NEW} pw-nys-gws-01-kpo-3 0`, `redirect ${OLD}->${NEW}`, 'copy', 'verify', 'setAddress', 'done']);
        expect(accounts.has(OLD)).toBe(true);
        expect(mailbox).toMatchObject({ address: NEW, code: 'nys-gws-01-kpo', passwordVersion: 3 });
        expect(changes[0]).toMatchObject({ step: 'SWITCHED', oldAddress: OLD, newAddress: NEW, requestedByPersonId: 7 });
    });

    it('kontrola kopii niezgodna po 3 próbach dokopiowania: UNCLEAR, bez zapisu w PS, opis ze stanem kont', async () => {
        verify.mockResolvedValue({ ok: false, detail: 'W nowym koncie brakuje wiadomości ze starego: INBOX (brakuje 1).' });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('brakuje 1');
        expect(done!.detail).toContain('po 3 próbach');
        expect(done!.detail).toContain('stare konto istnieje');
        expect(copy).toHaveBeenCalledTimes(3);
        expect(calls.some(c => c === 'setAddress')).toBe(false);
        expect(mailbox.address).toBe(OLD);
    });

    it('wznowienie po przerwie zawsze zaczyna od kopii brakujących i kontroli (nigdy od samej kontroli)', async () => {
        verify.mockResolvedValue({ ok: false, detail: 'przerwane' });
        const first = await go();
        expect(first!.step).toBe('REDIRECTED');
        verify.mockResolvedValue({ ok: true });
        copy.mockClear(); calls.length = 0;
        const again = await controller.start(4, NEW, 7);
        expect(again.id).toBe(first!.id);
        expect((await controller.run(again.id))!.statusCode).toBe('DONE');
        expect(calls).toEqual(['copy', 'verify', 'setAddress', 'done']);
    });

    it('po zatwierdzeniu zapisu końcowego żaden błąd nie cofa DONE', async () => {
        const original = deps.repo.change;
        let afterCommit = false;
        (deps.repo as any).updateChange = ((orig) => async (id: number, patch: any, conn?: any) => { await orig(id, patch, conn); if (patch.statusCode === 'DONE') afterCommit = true; })(deps.repo.updateChange);
        (deps.repo as any).change = async (id: number) => { if (afterCommit) throw new Error('odczyt po zatwierdzeniu'); return original(id); };
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(changes[0].statusCode).toBe('DONE');
    });

    it('stare konto nie istnieje (Nysa): tylko nowe konto z przekierowaniem, bez kopii i usuwania', async () => {
        accounts.clear();
        const done = await go();
        expect(done!.statusCode).toBe('DONE');
        expect(calls).toEqual([`create ${NEW} pw-nys-gws-01-kpo-3 undefined`, `redirect ${OLD}->${NEW}`, 'setAddress', 'done']);
        expect(copy).not.toHaveBeenCalled();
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

    it('niejasna odpowiedź panelu przy odczycie listy kont: UNCLEAR, bez założenia konta i bez przekierowania (pusta odpowiedź nie jest brakiem konta)', async () => {
        (deps.gateway as any).accountExists = async () => { throw new DirectAdminUnknownResultError('lista'); };
        const started = await controller.start(4, NEW, 7).catch(e => e);
        expect(started).toMatchObject({ status: 503 });
        const ok = await (async () => { (deps.gateway as any).accountExists = async (a: string) => accounts.has(a); return controller.start(4, NEW, 7); })();
        (deps.gateway as any).accountExists = async () => { throw new DirectAdminUnknownResultError('Nie udało się odczytać listy skrzynek z serwera poczty.'); };
        const done = await controller.run(ok.id);
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('listy skrzynek');
        expect(calls).toEqual([]);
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

    it('R4 pkt 1: "Usuń stare konto" jest wyłączone: 409, zero zapisów i zero wywołań serwera poczty', async () => {
        const done = await go();
        calls.length = 0; copy.mockClear(); verify.mockClear();
        const before = JSON.stringify(changes);
        for (const user of [undefined, { enviId: 1 } as any])
            await expect(controller.requestCleanup(4, done!.id, user)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('wyłączone') });
        expect(calls).toEqual([]);
        expect(copy).not.toHaveBeenCalled();
        expect(verify).not.toHaveBeenCalled();
        expect(accounts.has(OLD)).toBe(true);
        expect(JSON.stringify(changes)).toBe(before);
        // kod usuwania nie jest już osiągalny z kontrolera
        expect((controller as any).runCleanup).toBeUndefined();
        expect((controller as any).cleanup).toBeUndefined();
    });

    it('R4 pkt 2: niepełny odczyt w kontroli kończy UNCLEAR od razu, bez ponawiania do skutku', async () => {
        verify.mockResolvedValue({ ok: false, incomplete: true, detail: 'Niepełny odczyt poczty: Serwer nie zwrócił listy folderów (brak INBOX).' });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('brak INBOX');
        expect(copy).toHaveBeenCalledTimes(1);
        expect(verify).toHaveBeenCalledTimes(1);
        expect(mailbox.address).toBe(OLD);
        // zwykła niezgodność dalej jest ponawiana
        verify.mockReset();
        verify.mockResolvedValueOnce({ ok: false, detail: 'brakuje 1' }).mockResolvedValue({ ok: true });
        expect((await controller.run(done!.id))!.statusCode).toBe('DONE');
    });

    it('R4 pkt 2: niepełny odczyt przy kopiowaniu = UNCLEAR, nie sukces', async () => {
        copy.mockResolvedValue({ ok: false, copied: 0, uidValidity: {}, detail: 'Niepełny odczyt poczty: Serwer nie podał liczby wiadomości folderu.' });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(verify).not.toHaveBeenCalled();
        expect(mailbox.address).toBe(OLD);
    });

    it('R4 pkt 2: wykaz folderów (copyState) jest scalany, nie zastępowany; folder znany z wcześniejszej kopii nie znika z kontroli', async () => {
        copy.mockResolvedValueOnce({ ok: true, copied: 1, uidValidity: { INBOX: '1', Drafts: '7' } });
        verify.mockResolvedValueOnce({ ok: false, incomplete: true, detail: 'przerwane' });
        const first = await go();
        expect(JSON.parse(changes[0].copyState!)).toEqual({ INBOX: '1', Drafts: '7' });
        // wznowienie: tym razem lista folderów źródła bez Drafts
        copy.mockResolvedValue({ ok: true, copied: 0, uidValidity: { INBOX: '1' } });
        verify.mockResolvedValue({ ok: true });
        await controller.run(first!.id);
        expect(verify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { INBOX: '1', Drafts: '7' });
        expect(JSON.parse(changes[0].copyState!)).toEqual({ INBOX: '1', Drafts: '7' });
    });

    it('R4 pkt 5: przekierowanie niepotwierdzone odczytem (bramka rzuca) = UNCLEAR, bez przełączenia adresu', async () => {
        (deps.gateway.redirectTo as jest.Mock<any>).mockRejectedValue(new DirectAdminUnknownResultError('Serwer poczty nie potwierdził przekierowania starego adresu na nowy.'));
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('nie potwierdził przekierowania');
        expect(calls).not.toContain('setAddress');
        expect(mailbox.address).toBe(OLD);
    });

    it('R4 pkt 5: przekierowanie znika przed przełączeniem = UNCLEAR, adres w PS bez zmiany', async () => {
        verify.mockImplementation(async () => { forwarders.clear(); return { ok: true }; });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('Przekierowanie starego adresu nie istnieje');
        expect(mailbox.address).toBe(OLD);
    });

    it('R4 pkt 6: po zmianie adresu (stare konto zachowane) kolejna zmiana A -> B -> C jest dozwolona i kończy się DONE', async () => {
        await go();
        expect(mailbox.address).toBe(NEW);
        const next = 'nysa.ik.2@envi.com.pl';
        const done = await go(next);
        expect(done!.statusCode).toBe('DONE');
        expect(mailbox.address).toBe(next);
        expect(accounts.has(OLD) && accounts.has(NEW)).toBe(true);
        expect(changes.map(c => [c.oldAddress, c.newAddress, c.statusCode])).toEqual([[OLD, NEW, 'DONE'], [NEW, next, 'DONE']]);
    });

    it('R4 pkt 6: błąd po osiągnięciu stanu końcowego (odczyt historii) nie zmienia DONE ani kroku SWITCHED w bazie', async () => {
        const original = deps.repo.change;
        (deps.repo as any).change = async (id: number, conn?: any) => { if (changes[0]?.statusCode === 'DONE') throw new Error('odczyt historii'); return original(id, conn); };
        const done = await go();
        expect(done).toMatchObject({ statusCode: 'DONE', step: 'SWITCHED' });
        expect(changes[0]).toMatchObject({ statusCode: 'DONE', step: 'SWITCHED', detail: null });
    });

    it('R5 B1: zmiana adresu odmawia startu (409), dopóki rotacja hasła jest w toku; po jej dokończeniu przechodzi', async () => {
        mailbox.passwordRotationTarget = 4;
        await expect(controller.start(4, NEW, 7)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('zmiana hasła') });
        expect(changes).toHaveLength(0);
        mailbox.passwordRotationTarget = null;
        await expect(controller.start(4, NEW, 7)).resolves.toMatchObject({ running: true });
    });

    it('R5 B2: wykaz folderów jest zapisany od razu po odczycie folderu, przed kopiowaniem; wznowienie dostaje zapisaną wiedzę', async () => {
        copy.mockImplementationOnce(async (_f: any, _t: any, _p: any, _k: any, found: any) => {
            await found('Drafts', '7');
            expect(JSON.parse(changes[0].copyState!)).toEqual({ Drafts: '7' }); // zapisane, zanim kopia się skończyła
            return { ok: false, copied: 0, uidValidity: {}, detail: 'Odczyt celu nie powiódł się.' };
        });
        const first = await go();
        expect(first!.statusCode).toBe('UNCLEAR');
        copy.mockResolvedValue({ ok: true, copied: 0, uidValidity: { INBOX: '1' } });
        await controller.run(first!.id);
        expect(copy).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), { Drafts: '7' }, expect.anything());
        expect(verify).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { Drafts: '7', INBOX: '1' });
    });

    it('R5 B2: zapisany folder, którego nie ma przy kopii albo kontroli (incomplete) = UNCLEAR bez ponawiania i bez przełączenia', async () => {
        verify.mockResolvedValue({ ok: false, incomplete: true, detail: 'Niepełny odczyt poczty: Znany folder nie występuje na starym koncie: Drafts.' });
        const done = await go();
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(verify).toHaveBeenCalledTimes(1);
        expect(mailbox.address).toBe(OLD);
    });

    it('R5 B3: utrata potwierdzenia COMMIT (transakcja zatwierdzona, wykonawca dostaje błąd) nie cofa DONE w bazie i nie zgłasza awarii', async () => {
        const run = deps.transaction;
        (deps as any).transaction = async (cb: any) => { const result = await run(cb); if (changes[0]?.statusCode === 'DONE') throw new Error('połączenie zerwane po COMMIT'); return result; };
        const done = await go();
        expect(done).toMatchObject({ statusCode: 'DONE', step: 'SWITCHED' });
        expect(changes[0]).toMatchObject({ statusCode: 'DONE', step: 'SWITCHED', detail: null });
        expect(reports).toEqual([]);
    });

    it('R5 B4: dawne przekierowanie A -> B zniknęło: przy zmianie B -> C zostaje odtworzone na C i potwierdzone odczytem', async () => {
        await go();
        forwarders.delete('nys.gws.01.kpo');
        const next = 'nysa.ik.2@envi.com.pl';
        calls.length = 0;
        const done = await go(next);
        expect(done!.statusCode).toBe('DONE');
        expect(calls).toContain(`redirect ${OLD}->${next}`);
        expect(forwarders.get('nys.gws.01.kpo')).toContain(next);
    });

    it('R5 B4: dawne przekierowanie dochodzi do nowego adresu łańcuchem A -> B -> C: nic nie odtwarzamy (bez zdublowanej dostawy)', async () => {
        await go();
        calls.length = 0;
        const done = await go('nysa.ik.2@envi.com.pl');
        expect(done!.statusCode).toBe('DONE');
        expect(calls.filter(c => c.startsWith('redirect'))).toEqual([`redirect ${NEW}->nysa.ik.2@envi.com.pl`]);
    });

    it('R5 B4: odtworzenie dawnego przekierowania niepotwierdzone odczytem = UNCLEAR, adres w PS bez zmiany', async () => {
        await go();
        forwarders.delete('nys.gws.01.kpo');
        const next = 'nysa.ik.2@envi.com.pl';
        (deps.gateway.redirectTo as jest.Mock<any>).mockImplementation(async (o: string, n: string) => { if (o !== OLD) forwarders.set(o.split('@')[0], [n]); });
        const done = await go(next);
        expect(done!.statusCode).toBe('UNCLEAR');
        expect(done!.detail).toContain('nie jest potwierdzone');
        expect(mailbox.address).toBe(NEW);
    });

    it('R4 pkt 3: zlecenie zmiany adresu trzyma blokadę adresu od przed transakcją do jej zatwierdzenia i zwalnia ją po COMMIT', async () => {
        const order: string[] = [];
        (deps as any).transaction = async (cb: any) => { order.push('begin'); const r = await cb({}); order.push('commit'); return r; };
        calls.length = 0;
        const origLock = deps.repo.acquireAddressLock, origUnlock = deps.repo.releaseAddressLock;
        (deps.repo as any).acquireAddressLock = async (a: string) => { order.push('lock'); return origLock(a); };
        (deps.repo as any).releaseAddressLock = async (c: any, a: string) => { order.push('unlock'); return origUnlock(c, a); };
        await controller.start(4, NEW, 7);
        expect(order).toEqual(['lock', 'begin', 'commit', 'unlock']);
    });

    it('R4 pkt 3: blokada zwolniona także po błędzie (wycofanie), a zajęta ponad limit = 409 bez zapisu', async () => {
        const unlocks: string[] = [];
        (deps.repo as any).releaseAddressLock = async () => { unlocks.push('unlock'); };
        accounts.add(NEW); // adres zajęty na serwerze: odmowa przed transakcją, blokady jeszcze nie ma
        await expect(controller.start(4, NEW, 7)).rejects.toMatchObject({ status: 409 });
        accounts.delete(NEW);
        (deps.repo as any).addressExists = async () => { throw new Error('baza'); };
        await expect(controller.start(4, NEW, 7)).rejects.toThrow('baza');
        expect(unlocks).toEqual(['unlock']);
        (deps.repo as any).acquireAddressLock = async () => null;
        await expect(controller.start(4, NEW, 7)).rejects.toMatchObject({ status: 409 });
        expect(changes).toHaveLength(0);
    });
});
