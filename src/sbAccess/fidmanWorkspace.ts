import type { Request, Response } from 'express';
import { readDocumentBody } from './fidmanPilotDocuments';

const fields: Record<string, readonly string[]> = {
    directory: ['id', 'number', 'name', 'project'],
    contract: ['number', 'name', 'project', 'settlement', 'signDate', 'startDate', 'endDate', 'period', 'protocolNumber', 'quantitiesLocked', 'contractValue', 'estimatedValue', 'minimumPspValue', 'delayPenaltyValue', 'conditionalAmount', 'annexCount', 'pspCount'],
    psp: ['kind', 'number', 'issuedOn', 'documentState', 'settledValue', 'periodCount', 'periodFrom', 'periodTo'],
    annexes: ['number', 'signDate', 'protocolCount'],
    prices: ['part', 'section', 'number', 'code', 'description', 'unit', 'reference', 'unitPrice', 'value'],
    quantities: ['part', 'section', 'number', 'code', 'description', 'unit', 'quantity', 'estimatedQuantity', 'completed'],
    materials: ['number', 'title', 'state', 'submittedAt', 'withRemarks', 'itemCount'],
    objects: ['id', 'kind', 'name', 'code'],
    materialList: ['number', 'name', 'state'],
    subcontractors: ['name', 'state'],
    cards: ['itemId', 'cardNum', 'versionNum', 'state'],
    takeover: ['name', 'kind', 'party', 'status', 'actual'],
    reports: ['id', 'month', 'number', 'state', 'acceptedOn'],
    tender: ['reference', 'name', 'state', 'projectNumber'],
    report: ['row', 'part', 'subject', 'field', 'value', 'source'],
};

export function enviRole(role?: string | null): boolean {
    return role === 'ADMIN' || role === 'ENVI_MANAGER' || role === 'ENVI_EMPLOYEE';
}

export function workspaceRoleEnabled(role?: string | null): boolean {
    return process.env.FIDMAN_WORKSPACE_READ === '1' && enviRole(role);
}

interface Dependencies {
    enabled: (personId: number) => Promise<boolean>;
    /** Raporty o postępie: dodatkowo nieodebrane EAG. */
    eagEnabled: (personId: number) => Promise<boolean>;
    target: () => { baseUrl?: string; token?: string };
    send: typeof fetch;
}

export function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function checkedPage(body: unknown, kind: string, id: number, section: string, offset: number) {
    if (!exactKeys(body, ['kind', 'id', 'section', 'offset', 'total', 'items']) ||
        body.kind !== kind || body.id !== id || body.section !== section || body.offset !== offset)
        throw new Error('context');
    const { total, items } = body;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
        !Array.isArray(items) || items.length !== Math.max(0, Math.min(30, total - offset)))
        throw new Error('page');
    const keys = fields[section];
    for (const row of items) {
        if (!exactKeys(row, keys)) throw new Error('fields');
        for (const key of keys) {
            const value = row[key];
            if (section === 'directory') {
                if (key === 'id') {
                    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647)
                        throw new Error('directory id');
                } else if (value !== null && typeof value !== 'string') throw new Error('directory text');
            }
            if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value) &&
                !(typeof value === 'string' && Array.from(value).length <= 250)) throw new Error('value');
        }
    }
    return { kind, id, section, offset, total, items };
}

export function fidmanWorkspace(deps: Dependencies) {
    return async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const deny = () => res.status(403).send({
            errorMessage: 'Brak dostępu do tych danych FIDmana. Sprawdź konto, rolę i uprawnienia do wybranego kontraktu lub przetargu.',
        });
        const who = req.session?.userData;
        if (req.method !== 'GET' || res.locals.authenticatedMachine !== true || !req.headers['x-envi-sb-agent-key'] ||
            who?.isPersonAgent !== true || !['ro', 'rw'].includes(who.personAgentPsDb ?? '') ||
            !workspaceRoleEnabled(who.systemRoleName) || !Number.isSafeInteger(who.enviId) || who.enviId < 1)
            return deny();
        const { kind, id, section, offset } = req.params;
        const validId = section === 'directory'
            ? kind === 'contract' && id === '0'
            : /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647;
        if (!validId ||
            !/^(0|[1-9]\d{0,9})$/.test(offset) || Number(offset) > 2147483647 ||
            !Object.prototype.hasOwnProperty.call(fields, section) ||
            !(section === 'tender' || section === 'report' ? kind === section : kind === 'contract')) return deny();
        try {
            const enabled = section === 'report' || section === 'reports' ? deps.eagEnabled : deps.enabled;
            if (!(await enabled(who.enviId))) return deny();
            const { baseUrl, token } = deps.target();
            const origin = 'https://nowy.fidman.eu';
            if (!token || baseUrl?.replace(/\/$/, '') !== origin) throw new Error('config');
            const upstream = await deps.send(origin + '/api/ps-sync/workspace/' + [kind, id, section, offset].join('/'), {
                method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
                headers: {
                    Authorization: 'Bearer ' + token,
                    'X-PS-Person-Id': String(who.enviId),
                    'X-PS-System-Role': who.systemRoleName,
                },
            });
            if (upstream.status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                if (upstream.status === 403 || upstream.status === 404) return deny();
                throw new Error('upstream');
            }
            return res.send(checkedPage(await readDocumentBody(upstream), kind, Number(id), section, Number(offset)));
        } catch {
            return res.status(503).send({ errorMessage: 'Nie udało się potwierdzić danych FIDmana. Zatrzymaj odczyt.' });
        }
    };
}
