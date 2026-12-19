import type { Request, Response } from 'express';
import { readDocumentBody } from './fidmanPilotDocuments';

export function nysaStartMode(personId: number) {
    const mode = process.env.FIDMAN_NYSA_START;
    return personId === 125 && (mode === 'apply' || mode === 'preview') ? mode : undefined;
}

interface Dependencies {
    enabled: (id: number) => Promise<boolean>;
    linked: () => Promise<boolean>;
    target: () => { baseUrl?: string; token?: string };
    send: typeof fetch;
}

const sections = ['prices', 'register', 'materials', 'tender'];

export function fidmanStart(deps: Dependencies) {
    return async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const deny = () => res.status(403).send({ errorMessage: 'Brak dostępu do uruchomienia kontraktu Nysy. Sprawdź konto i uprawnienia w PS i FIDmanie.' });
        const who = req.session?.userData;
        const permission = who && nysaStartMode(who.enviId);
        const post = req.method === 'POST';
        if (!who || !permission || (!post && req.method !== 'GET') || !who.isPersonAgent ||
            res.locals.authenticatedMachine !== true || !req.headers['x-envi-sb-agent-key'] ||
            !['ADMIN','ENVI_MANAGER','ENVI_EMPLOYEE'].includes(who.systemRoleName ?? '') ||
            !['ro','rw'].includes(who.personAgentPsDb ?? '') || (post && who.personAgentPsDb !== 'rw')) return deny();

        let body: string | undefined;
        if (post) {
            const b = req.body;
            if (!req.is('application/json') || !b || Object.keys(b).sort().join(',') !== 'data,mode,section' ||
                !sections.includes(b.section) || !['preview','apply'].includes(b.mode) || b.data == null)
                return res.status(422).send({ errorMessage: 'Sprawdź sekcję, tryb oraz dane do importu.' });
            if (b.mode === 'apply' && permission !== 'apply') return deny();
            body = JSON.stringify(b);
            if (Buffer.byteLength(body) > 2 * 1024 * 1024)
                return res.status(413).send({ errorMessage: 'Dane przekraczają 2 MiB.' });
        }
        try {
            if (!await deps.enabled(who.enviId) || !await deps.linked()) return deny();
            const { baseUrl, token } = deps.target();
            if (!token || baseUrl?.replace(/\/$/, '') !== 'https://nowy.fidman.eu') throw new Error('config');
            const upstream = await deps.send('https://nowy.fidman.eu/api/ps-sync/start/207', {
                method: req.method, body, redirect: 'error', signal: AbortSignal.timeout(25_000),
                headers: { Authorization: 'Bearer ' + token, 'X-PS-Person-Id': String(who.enviId),
                    ...(post ? { 'Content-Type': 'application/json' } : {}) },
            });
            if (upstream.status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                if (upstream.status === 403) return deny();
                if (upstream.status === 409) return res.status(409).send({ errorMessage: 'Konflikt danych. Sprawdź stan kontraktu przed dalszą pracą.' });
                if ([400,413,422].includes(upstream.status)) return res.status(upstream.status).send({ errorMessage: 'FIDman odrzucił dane. Sprawdź format i zakres importu.' });
                throw new Error('upstream');
            }
            const { contractId, psContractId, mode, section, result } = await readDocumentBody(upstream);
            if (contractId !== 207 || psContractId !== 2029 || mode !== (post ? req.body.mode : 'status') ||
                section !== (post ? req.body.section : 'all')) return deny();
            if (!result || typeof result !== 'object' || Array.isArray(result) ||
                !Object.values(result).every(v => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)))
                throw new Error('invalid response');
            return res.send({ contractId, psContractId, mode, section, result });
        } catch {
            return res.status(502).send({ errorMessage: 'Brak potwierdzenia z FIDmana. Sprawdź stan kontraktu, nie ponawiaj zapisu automatycznie.' });
        }
    };
}
