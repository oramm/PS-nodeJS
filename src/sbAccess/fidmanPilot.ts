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

interface PilotDependencies {
    enabled: (id: number) => Promise<boolean>;
    target: () => {baseUrl?:string;token?:string};
    send: typeof fetch;
}

export function fidmanPilot(deps: PilotDependencies) {
    return async (req:Request, res:Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const deny = () => res.status(403).send({errorMessage:'Próba jest dostępna tylko dla właściciela na dwóch uprawnionych kontraktach testowych. Sprawdź dostęp w PS i FIDmanie.'});
        const who = req.session?.userData;
        const id = req.params.contractId;
        if (res.locals.authenticatedMachine !== true || req.method !== 'GET' || !who?.isPersonAgent || !req.headers['x-envi-sb-agent-key']
            || !['ro','rw'].includes(who.personAgentPsDb ?? '') || !['ADMIN','ENVI_MANAGER','ENVI_EMPLOYEE'].includes(who.systemRoleName ?? '')) return deny();
        const expected = pilotContracts(who.enviId)?.find(row => String(row.contractId) === id);
        if (!expected) return deny();
        try {
            if (!await deps.enabled(who.enviId)) return deny();
            const {baseUrl, token} = deps.target();
            if (!token || baseUrl?.replace(/\/$/,'') !== 'https://nowy.fidman.eu') throw new Error('config');
            const upstream = await deps.send('https://nowy.fidman.eu/api/ps-sync/pilot-context/'+id,{
                headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(6000),
            });
            if (upstream.status===403) return deny();
            if (upstream.status!==200) throw new Error('unavailable');
            const row = await upstream.json() as {contractId:number;number:string;name:string};
            if (row.contractId!==Number(id) || row.number!==expected.number || row.name!==expected.name) return deny();
            return res.send({contractId:row.contractId,number:row.number,name:row.name});
        } catch {
            return res.status(503).send({errorMessage:'Nie udało się potwierdzić kontekstu testowego. Zatrzymaj próbę.'});
        }
    };
}
