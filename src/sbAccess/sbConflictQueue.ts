import SbConflictRepository, { ConflictOwner } from './SbConflictRepository';
import { SbAccessError } from './sbAccessPolicy';

type Item = { key: string; mine: string; theirs: string; hint: string };

function invalid(): never {
    throw new SbAccessError(400, 'Nieprawidłowe fragmenty lub decyzje konfliktu.');
}

function validateId(id: unknown): asserts id is string {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) invalid();
}

function excerpt(value: unknown): string {
    if (typeof value !== 'string' || value.length > 1000 || value.includes('\0')) invalid();
    return value;
}

function sanitizeItems(raw: unknown) {
    if (!Array.isArray(raw) || !raw.length || raw.length > 50) invalid();
    const seen = new Set<string>();
    const items = raw.map(item => {
        const key = item?.key;
        if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key) || seen.has(key)) invalid();
        seen.add(key);
        return { key, mine: excerpt(item.mine), theirs: excerpt(item.theirs), hint: excerpt(item.hint) };
    });
    const data = JSON.stringify(items);
    if (Buffer.byteLength(data) > 65536) invalid();
    return data;
}

function stale(): never {
    throw new SbAccessError(409, 'Konflikt zmienił się lub został rozstrzygnięty. Odśwież listę.');
}

export default class SbConflictQueue {
    constructor(private readonly store = new SbConflictRepository()) {}

    async device(owner: ConflictOwner, body: { id?: unknown; action?: unknown; items?: unknown }) {
        const id = body?.id;
        validateId(id);
        const { action, items } = body;
        if (action !== 'open' && action !== 'poll' && action !== 'close') invalid();
        const data = action === 'open' ? sanitizeItems(items) : undefined;
        if (data) await this.store.open(id, owner, data);
        if (action === 'close') await this.store.close(id, owner);
        await this.store.purgeRotated(owner.personId);
        const row = await this.store.own(id, owner);
        if (!row) return { state: 'missing' };
        if (row.items === null) return { state: 'closed' };
        if (data && row.items !== data) stale();
        if (row.choices) return { state: 'decided', choices: JSON.parse(row.choices) };
        return { state: 'pending' };
    }

    async list() {
        await this.store.purgeRotated();
        const rows = await this.store.list();
        return {
            conflicts: rows.map(({ id, personId, createdAt, items, choices }) => ({
                id, personId, createdAt, items: JSON.parse(items!), state: choices ? 'decided' : 'pending',
            })),
        };
    }

    async decide(id: string, admin: number, raw: unknown) {
        validateId(id);
        if (!Array.isArray(raw)) invalid();
        const [row] = await this.store.list(id);
        if (!row?.items || row.choices) stale();
        const remaining = new Set<string>((JSON.parse(row.items) as Item[]).map(item => item.key));
        const choices = raw.map(entry => {
            const { key, choice } = entry || {};
            if (!remaining.delete(key) || (choice !== 'mine' && choice !== 'theirs')) invalid();
            return { key, choice };
        });
        if (remaining.size) invalid();
        if (!(await this.store.decide(id, admin, JSON.stringify(choices)))) stale();
        return { state: 'decided' };
    }
}
