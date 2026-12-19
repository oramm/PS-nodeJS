import { documentPage, documentPilotEnabled, documentRequest, readDocumentBody } from './fidmanPilotDocuments';
import { draftBody, proposalState } from './fidmanPilotProposals';
import type {Request,Response} from 'express';

interface PilotContract {
    contractId: number;
    number: string;
    name: string;
}

// Jeden właściciel i dokładnie dwie umowy. Brak lub błąd konfiguracji zamyka cały pilot.
export function pilotContracts(personId?: number): PilotContract[] | undefined {
    if (!personId || !Number.isSafeInteger(personId) || personId < 1) return;
    try {
        const config = JSON.parse(process.env.FIDMAN_PILOT_JSON || 'null');
        if (config?.owner !== personId || !Array.isArray(config.contracts) || config.contracts.length !== 2) return;
        const rows: PilotContract[] = config.contracts;
        if (rows.some(row => !Number.isSafeInteger(row?.contractId) || row.contractId < 1 ||
            ![row.name, row.number].every(v => typeof v === 'string' && v.trim() && !/[|\r\n]/.test(v)))) return;
        if (rows[0].contractId !== rows[1].contractId) return rows;
    } catch {
        return;
    }
}

export function proposalsEnabled(personId: number) {
    if (!documentPilotEnabled(pilotContracts(personId),personId)) return false;
    return JSON.parse(process.env.FIDMAN_PILOT_JSON!).proposals === true;
}

interface PilotDependencies {
    enabled: (id: number) => Promise<boolean>;
    target: () => {baseUrl?:string;token?:string};
    send: typeof fetch;
}

export function fidmanPilot(deps: PilotDependencies, proposals = false) {
    return async (req:Request, res:Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const deny = () => res.status(403).send({errorMessage:'Próba jest dostępna tylko dla właściciela na dwóch uprawnionych kontraktach testowych. Sprawdź dostęp w PS i FIDmanie.'});
        const who = req.session?.userData;
        const id = req.params.contractId;
        const writing = proposals && req.method === 'POST';
        if (res.locals.authenticatedMachine !== true || (!writing && req.method !== 'GET') || (writing && who?.personAgentPsDb !== 'rw') || !who?.isPersonAgent || !req.headers['x-envi-sb-agent-key']
            || !['ro','rw'].includes(who.personAgentPsDb ?? '') || !['ADMIN','ENVI_MANAGER','ENVI_EMPLOYEE'].includes(who.systemRoleName ?? '')) return deny();
        const contracts = pilotContracts(who.enviId);
        const expected = contracts?.find(row => String(row.contractId) === id);
        const section = req.params.section;
        if (!expected || (section !== undefined && !Object.prototype.hasOwnProperty.call(pilotFields, section))) return deny();
        const documents = req.params.offset !== undefined || req.params.fileId !== undefined || req.params.version !== undefined;
        const page = documents ? documentRequest(req.params) : undefined;
        if (documents && (!page || section !== undefined || !documentPilotEnabled(contracts, who.enviId))) return deny();
        try {
            if (proposals && (!proposalsEnabled(who.enviId) || documents || section !== undefined)) return deny();
            const body = writing ? draftBody(req.body) : undefined;
            if (writing && !body) return res.status(422).send({errorMessage:'Sprawdź format propozycji i limit 64 KiB.'});
            if (!await deps.enabled(who.enviId)) return deny();
            const {baseUrl, token} = deps.target();
            if (!token || baseUrl?.replace(/\/$/,'') !== 'https://nowy.fidman.eu') throw new Error('config');
            const suffix = proposals ? '/proposals' : page?.path ?? (section ? '/'+section : '');
            const headers: Record<string,string> = {Authorization:'Bearer '+token};
            if (writing) headers['Content-Type'] = 'application/json';
            if (page || proposals) headers['X-PS-Person-Id'] = String(who.enviId);
            const upstream = await deps.send('https://nowy.fidman.eu/api/ps-sync/pilot-context/'+id+suffix,{
                ...(writing ? {method:'POST',body} : {}),
                headers, redirect:'error', signal:AbortSignal.timeout(page || proposals ? 30_000 : 6000),
            });
            if (proposals && upstream.status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                if (upstream.status === 409) return res.status(409).send({errorMessage:'Nieaktualna wersja. Sprawdź propozycję i źródła przed kolejnym zapisem.'});
                if ([400,422].includes(upstream.status)) return res.status(422).send({errorMessage:'FIDman odrzucił dane propozycji. Sprawdź pozycje i źródła.'});
            }
            if (page && upstream.status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                if (upstream.status === 409) return res.status(409).send({errorMessage:'Wersja dokumentu zmieniła się. Pobierz listę ponownie.'});
                if (upstream.status === 422) return res.status(422).send({errorMessage:'Nie można odczytać tekstu tego dokumentu.'});
            }
            if (upstream.status===403) return deny();
            if (upstream.status!==200) throw new Error('unavailable');
            const row = page || proposals ? await readDocumentBody(upstream) : await upstream.json() as Record<string,unknown>;
            if (row.contractId!==Number(id) || row.number!==expected.number || row.name!==expected.name) return deny();
            const context = {contractId:row.contractId,number:row.number,name:row.name};
            if (proposals) return res.send({...context,...proposalState(row,writing)});
            if (page) {
                if (page.fileId && row.fileId !== page.fileId) return deny();
                return res.send({...context, ...documentPage(page, row)});
            }
            if (section === undefined) return res.send(context);
            const summary = readSummary(section, row);
            return res.send({...context, ...summary});
        } catch {
            if (writing) return res.status(503).send({errorMessage:'Nie można potwierdzić zapisu. Sprawdź aktualną wersję bez ponawiania zapisu.'});
            return res.status(503).send({errorMessage:'Nie udało się potwierdzić kontekstu testowego. Zatrzymaj próbę.'});
        }
    };
}


const pilotFields: Record<string, readonly string[]> = {
    contract: ['number', 'name', 'project', 'settlement', 'signDate', 'startDate', 'endDate', 'period', 'protocolNumber', 'quantitiesLocked', 'contractValue', 'estimatedValue', 'minimumPspValue', 'delayPenaltyValue', 'conditionalAmount', 'annexCount', 'pspCount'],
    psp: ['kind', 'number', 'issuedOn', 'documentState', 'settledValue', 'periodCount', 'periodFrom', 'periodTo'],
    annexes: ['number', 'signDate', 'protocolCount'],
    prices: ['part', 'section', 'number', 'code', 'description', 'unit', 'reference', 'unitPrice', 'value'],
    quantities: ['part', 'section', 'number', 'code', 'description', 'unit', 'quantity', 'estimatedQuantity', 'completed'],
    materials: ['number', 'title', 'state', 'submittedAt', 'withRemarks', 'itemCount'],
};

function readSummary(section: string, response: unknown) {
    const {section: returned, total, items} = response as {section: string; total: number; items: unknown[]};
    if (section !== returned || !Number.isSafeInteger(total) || total < 0 ||
        !Array.isArray(items) || items.length !== Math.min(total, 30)) throw new Error('section');
    const filtered = items.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('row');
        const result: Record<string, unknown> = {};
        for (const field of pilotFields[section]) {
            if (!Object.prototype.hasOwnProperty.call(item, field)) throw new Error('field');
            const value = (item as Record<string, unknown>)[field];
            if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value) &&
                !(typeof value === 'string' && Array.from(value).length <= 250)) throw new Error('value');
            result[field] = value;
        }
        return result;
    });
    return {section, total, items: filtered};
}
