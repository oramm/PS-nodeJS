import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../index', () => ({ app: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn(), use: jest.fn() } }));

import MailboxAddressService, { AddressChangeDeps } from '../MailboxAddressService';
import MailboxController from '../MailboxController';
import { DirectAdminUnknownResultError } from '../directAdminGateway';
import { AddressChange, MailboxRecord } from '../MailboxRepository';

const OLD = 'nys.gws.01.kpo@envi.com.pl';
const NEW = 'nysa.ik@envi.com.pl';

describe('zmiana adresu skrzynki', () => {
    let mailbox: MailboxRecord;
    let changes: AddressChange[];
    let accounts: Set<string>;
    let forwarders: Map<string, string>;
    let calls: string[];
    let transferResults: { ok: boolean; detail?: string }[];
    let clock: number;
    let service: MailboxAddressService;
    let deps: AddressChangeDeps;

    beforeEach(() => {
        jest.spyOn(MailboxController, 'report').mockResolvedValue();
        mailbox = { id: 4, code: 'nys-gws-01-kpo', address: OLD, projectId: 114, contractId: null, statusCode: 'ACTIVE',
            agentCopyStatus: 'NONE', agentCopyLastError: null, passwordVersion: 3 };
        changes = [];
        accounts = new Set([OLD]);
        forwarders = new Map();
        calls = [];
        transferResults = [{ ok: true }, { ok: true }];
        clock = Date.now();
        deps = {
            now: () => clock,
            password: (code, version) => `pw-${code}-${version}`,
            repo: {
                get: async () => ({ ...mailbox }),
                openChange: async () => changes.find(c => c.statusCode !== 'DONE'),
                change: async (id: number) => changes.find(c => c.id === id),
                addressTaken: async (address: string) => address === mailbox.address || changes.some(c => c.oldAddress === address),
                startChange: async (mailboxId: number, oldAddress: string, newAddress: string, personId: number | null) => {
                    changes.push({ id: changes.length + 1, mailboxId, oldAddress, newAddress, statusCode: 'IN_PROGRESS', detail: null,
                        requestedByPersonId: personId, startedAt: new Date(clock), updatedAt: new Date(clock), finishedAt: null });
                    return changes.length;
                },
                setChangeState: async (id: number, statusCode: any, detail: string | null) => {
                    Object.assign(changes.find(c => c.id === id)!, { statusCode, detail, updatedAt: new Date(clock) });
                },
                finishChange: async (change: AddressChange) => {
                    mailbox.address = change.newAddress;
                    Object.assign(changes.find(c => c.id === change.id)!, { statusCode: 'DONE' });
                    calls.push('finish');
                },
            } as any,
            gateway: {
                accountExists: async (a: string) => accounts.has(a),
                forwarderExists: async (a: string) => forwarders.has(a),
                accountQuota: async () => '100',
                create: jest.fn(async (a: string, pw: string, q?: string) => { calls.push(`create ${a} ${pw} ${q}`); accounts.add(a); }),
                deleteAccount: jest.fn(async (a: string) => { calls.push(`delete ${a}`); accounts.delete(a); }),
                redirectTo: jest.fn(async (o: string, n: string) => { calls.push(`redirect ${o}->${n}`); forwarders.set(o, n); }),
            } as any,
            transfer: (async (from: any, to: any) => {
                calls.push(`transfer ${from.address}->${to.address} ${from.password === to.password}`);
                return { folders: [], ...transferResults.shift()! };
            }) as any,
        };
        service = new MailboxAddressService(deps);
    });

    it('kolejność: nowe konto z tym samym hasłem i pojemnością, kopia (2 przebiegi), usunięcie starego, przekierowanie, zapis w PS', async () => {
        const started = await service.start(4, NEW, 7);
        const done = await service.run(started.id);
        expect(done.statusCode).toBe('DONE');
        expect(calls).toEqual([
            `create ${NEW} pw-nys-gws-01-kpo-3 100`,
            `transfer ${OLD}->${NEW} true`, `transfer ${OLD}->${NEW} true`,
            `delete ${OLD}`, `redirect ${OLD}->${NEW}`, 'finish',
        ]);
        expect(mailbox).toMatchObject({ address: NEW, code: 'nys-gws-01-kpo', passwordVersion: 3, id: 4 });
        expect(changes[0]).toMatchObject({ oldAddress: OLD, newAddress: NEW, requestedByPersonId: 7 });
    });

    it('niezgodność kopii: STOP, nic nie skasowane, stan do wyjaśnienia, nowe konto zostaje', async () => {
        transferResults = [{ ok: true }, { ok: false, detail: 'Niezgodność w INBOX.' }];
        const done = await service.run((await service.start(4, NEW, 7)).id);
        expect(done.statusCode).toBe('UNCLEAR');
        expect(done.detail).toContain('Niezgodność w INBOX.');
        expect(calls.some(c => c.startsWith('delete') || c.startsWith('redirect') || c === 'finish')).toBe(false);
        expect(accounts.has(OLD) && accounts.has(NEW)).toBe(true);
        expect(mailbox.address).toBe(OLD);
    });

    it('stare konto nie istnieje (Nysa): tylko nowe konto i przekierowanie, bez kopii i usuwania', async () => {
        accounts.clear();
        const done = await service.run((await service.start(4, NEW, null)).id);
        expect(done.statusCode).toBe('DONE');
        expect(calls).toEqual([`create ${NEW} pw-nys-gws-01-kpo-3 undefined`, `redirect ${OLD}->${NEW}`, 'finish']);
    });

    it('ponowienie po przerwaniu wznawia bez dublowania: konto już założone, kopia dobiera, stan DONE', async () => {
        const started = await service.start(4, NEW, 7);
        deps.gateway.deleteAccount = (async () => { throw new DirectAdminUnknownResultError('?'); }) as any;
        const first = await service.run(started.id);
        expect(first.statusCode).toBe('UNCLEAR'); // konto stare nadal istnieje
        deps.gateway.deleteAccount = jest.fn(async (a: string) => { accounts.delete(a); }) as any;
        transferResults = [{ ok: true }, { ok: true }];
        clock += 1;
        const again = await service.start(4, NEW, 7);
        expect(again.id).toBe(started.id);
        expect((await service.run(again.id)).statusCode).toBe('DONE');
        expect(calls.filter(c => c.startsWith('create'))).toHaveLength(1);
    });

    it('walidacja: obca domena, ten sam adres, adres z historii, adres zajęty na serwerze, brak hasła zarządzanego', async () => {
        await expect(service.start(4, 'ktos@example.com', 1)).rejects.toMatchObject({ status: 400 });
        await expect(service.start(4, OLD, 1)).rejects.toMatchObject({ status: 400 });
        changes.push({ id: 9, mailboxId: 99, oldAddress: 'dawny@envi.com.pl', newAddress: 'x@envi.com.pl', statusCode: 'DONE' } as any);
        await expect(service.start(4, 'dawny@envi.com.pl', 1)).rejects.toMatchObject({ status: 400 });
        changes.length = 0;
        accounts.add(NEW);
        await expect(service.start(4, NEW, 1)).rejects.toMatchObject({ status: 409 });
        accounts.delete(NEW);
        mailbox.passwordVersion = null;
        await expect(service.start(4, NEW, 1)).rejects.toMatchObject({ status: 409 });
    });

    it('trwająca zmiana blokuje drugą (inny adres albo świeża) i nie dubluje zlecenia', async () => {
        await service.start(4, NEW, 1);
        await expect(service.start(4, 'inny@envi.com.pl', 1)).rejects.toMatchObject({ status: 409 });
        await expect(service.start(4, NEW, 1)).rejects.toMatchObject({ status: 409 });
        expect(changes).toHaveLength(1);
        clock += 6 * 60 * 1000; // przerwana: można wznowić
        await expect(service.start(4, NEW, 1)).resolves.toMatchObject({ id: 1 });
    });
});
