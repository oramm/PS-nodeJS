import type {Request,Response} from 'express';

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
        if (res.locals.authenticatedMachine !== true || req.method !== 'GET' || !who?.isPersonAgent || who.enviId !== 125 || !req.headers['x-envi-sb-agent-key']
            || !['ro','rw'].includes(who.personAgentPsDb ?? '') || !['ADMIN','ENVI_MANAGER','ENVI_EMPLOYEE'].includes(who.systemRoleName ?? '')
            || (id !== '186' && id !== '188')) return deny();
        try {
            if (!await deps.enabled(125)) return deny();
            const {baseUrl, token} = deps.target();
            if (!token || baseUrl?.replace(/\/$/,'') !== 'https://nowy.fidman.eu') throw new Error('config');
            const upstream = await deps.send('https://nowy.fidman.eu/api/ps-sync/pilot-context/'+id,{
                headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(6000),
            });
            if (upstream.status===403) return deny();
            if (upstream.status!==200) throw new Error('unavailable');
            const row = await upstream.json() as {contractId:number;number:string;name:string};
            const expected = id === '186' ? ['Test 0','Kontrakt testowy 0'] : ['Test 1','Test 1 02092026'];
            if (row.contractId!==Number(id) || row.number!==expected[0] || row.name!==expected[1]) return deny();
            return res.send({contractId:row.contractId,number:row.number,name:row.name});
        } catch {
            return res.status(503).send({errorMessage:'Nie udało się potwierdzić kontekstu testowego. Zatrzymaj próbę.'});
        }
    };
}
