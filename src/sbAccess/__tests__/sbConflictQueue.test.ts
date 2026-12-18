import { describe, expect, it, jest } from '@jest/globals';
import SbConflictRepository from '../SbConflictRepository';
import SbConflictQueue from '../sbConflictQueue';
import { sanitizeSbSecretError } from '../sbSecretsHttp';

const mockExecute = jest.fn<(...args: unknown[]) => Promise<unknown[]>>();
jest.mock('../../tools/ToolsDb', () => ({
    pool: { execute: (...args: unknown[]) => mockExecute(...args) },
}));

const id = 'a'.repeat(64);
const owner = { personId: 5, deviceHash: 'b'.repeat(64) };
const item = { key: 'c'.repeat(32), mine: '12 maja', theirs: '15 maja', hint: 'Który termin?' };
const choice = { key: item.key, choice: 'mine' };

function fixture() {
    const store = {
        purgeRotated: jest.fn<SbConflictRepository['purgeRotated']>(async () => {}),
        open: jest.fn<SbConflictRepository['open']>(async () => {}),
        close: jest.fn<SbConflictRepository['close']>(async () => {}),
        own: jest.fn<SbConflictRepository['own']>(async (): Promise<{items:string|null;choices:string|null}> =>
            ({ items: JSON.stringify([item]), choices: null })),
        list: jest.fn<SbConflictRepository['list']>(async () => [{ id, personId: 5, createdAt: new Date(), items: JSON.stringify([item]), choices: null }]),
        decide: jest.fn<SbConflictRepository['decide']>(async () => true),
    };
    return { store, queue: new SbConflictQueue(store) };
}

describe('Kolejka konfliktów SB', () => {
    it('zapisuje tylko znane pola, przypina właściciela i urządzenie, ponowienie nie zmienia treści', async () => {
        const { store, queue } = fixture();
        const body = { id, action: 'open', items: [{ ...item, path: 'prywatne' }] };
        expect(await queue.device(owner, body)).toEqual({ state: 'pending' });
        expect(store.open).toHaveBeenCalledWith(id, owner, JSON.stringify([item]));
        await expect(queue.device(owner, { ...body, items: [{ ...item, mine: 'inne' }] })).rejects.toMatchObject({ status: 409 });
        expect(store.own).toHaveBeenCalledWith(id, owner);
    });

    it('odrzuca duplikaty, dodatkowe identyfikatory i przekroczenie limitów', async () => {
        const { store, queue } = fixture();
        for (const items of [[], [item, item], [{ ...item, key: 'oops' }], [{ ...item, mine: 'a'.repeat(1001) }]])
            await expect(queue.device(owner, { id, action: 'open', items })).rejects.toMatchObject({ status: 400 });
        expect(store.open).not.toHaveBeenCalled();
    });

    it('decyzja dotyczy całej, dokładnie tej wersji, wygrywa pierwszy zapis', async () => {
        const { store, queue } = fixture();
        for (const bad of [[], [choice, choice], [{ ...choice, choice: 'both' }], [{ ...choice, key: 'x' }]])
            await expect(queue.decide(id, 1, bad)).rejects.toMatchObject({ status: 400 });
        expect(store.decide).not.toHaveBeenCalled();
        expect(await queue.decide(id, 1, [choice])).toEqual({ state: 'decided' });
        expect(store.decide).toHaveBeenCalledWith(id, 1, JSON.stringify([choice]));
        store.decide.mockResolvedValueOnce(false);
        await expect(queue.decide(id, 1, [choice])).rejects.toMatchObject({ status: 409 });
    });

    it('urządzenie otrzymuje decyzję bez tekstu i zamyka sprawę', async () => {
        const { store, queue } = fixture();
        store.own.mockResolvedValueOnce({ items: 'secret', choices: JSON.stringify([choice]) });
        expect(await queue.device(owner, { id, action: 'poll' })).toEqual({ state: 'decided', choices: [choice] });
        store.own.mockResolvedValueOnce({ items: null, choices: JSON.stringify([choice]) });
        expect(await queue.device(owner, { id, action: 'close' })).toEqual({ state: 'closed' });
        expect(store.close).toHaveBeenCalledWith(id, owner);
    });

    it('nie raportuje fragmentów w razie błędu parsera', () => {
        const req = { path: '/sbAccess/me/conflicts', body: item, parsedBody: item } as any;
        const err = sanitizeSbSecretError(new Error(item.mine), req);
        expect(String(err)).not.toContain(item.mine);
        expect(req.body).toEqual({});
        expect(req.parsedBody).toEqual({});
    });
});

describe('Zmiana tokenu i prywatność zapytań', () => {
    it('nowy token otrzymuje missing, usuwa fragmenty tylko własnych starych zgłoszeń', async () => {
        mockExecute.mockReset().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([[]]);
        const queue = new SbConflictQueue();
        expect(await queue.device(owner, { id, action: 'poll' })).toEqual({ state: 'missing' });
        const [cleanup, lookup] = mockExecute.mock.calls;
        expect(cleanup[0]).toContain('SET c.Items=NULL, c.ClosedAt=NOW()');
        expect(cleanup[0]).toContain('c.ClosedAt IS NULL AND NOT (s.DeviceTokenHash <=> c.DeviceHash)');
        expect(cleanup[0]).toContain('AND c.PersonId=?');
        expect(cleanup[1]).toEqual([owner.personId]);
        expect(lookup[0]).toContain('s.DeviceTokenHash=c.DeviceHash');
        expect(lookup[1]).toEqual([id, owner.personId, owner.deviceHash]);
    });

    it('odczyt administratora usuwa osierocone fragmenty także bez powrotu komputera', async () => {
        mockExecute.mockReset().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([[]]);
        expect(await new SbConflictQueue().list()).toEqual({ conflicts: [] });
        expect(mockExecute.mock.calls[0][0]).toContain('NOT (s.DeviceTokenHash <=> c.DeviceHash)');
        expect(mockExecute.mock.calls[0][1]).toEqual([]);
    });

    it('błąd sterownika nie zawiera w odpowiedzi ani w logach fragmentu notatki', async () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            mockExecute.mockReset().mockRejectedValueOnce(Object.assign(new Error(item.mine), { sql: item.mine }));
            await expect(new SbConflictRepository().open(id, owner, item.mine)).rejects.toMatchObject({
                status: 503, message: 'Kolejka konfliktów jest chwilowo niedostępna.',
            });
            expect(mockExecute.mock.calls[0][0]).not.toContain(item.mine);
            expect(error).not.toHaveBeenCalled();
            expect(warn).not.toHaveBeenCalled();
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    });
});
