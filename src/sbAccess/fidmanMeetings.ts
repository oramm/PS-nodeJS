import type { Request, Response } from 'express';
import { readDocumentBody } from './fidmanPilotDocuments';
import { refusalReasons } from './fidmanProcedure';
import { enviRole, exactKeys } from './fidmanWorkspace';

const origin = 'https://nowy.fidman.eu';
const maxSent = 262_144;
/** Spotkanie z brudnopisem, punktami i wcześniejszymi ustaleniami. */
const maxRead = 2_097_152;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VIEW = ['contractId', 'meetingId', 'title', 'startsAt', 'state', 'scratch', 'scratchVersion', 'participants', 'points', 'matters', 'openProposals'];

/** Spotkania: osobny wyłącznik. Prawo do umowy i treść propozycji sprawdza FIDman przy każdym żądaniu. */
export function meetingsRoleEnabled(role?: string | null): boolean {
    return process.env.FIDMAN_MEETINGS === '1' && enviRole(role);
}

interface Dependencies {
    enabled: (personId: number) => Promise<boolean>;
    target: () => { baseUrl?: string; token?: string };
    send: typeof fetch;
}

export function fidmanMeetings(deps: Dependencies) {
    return async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const fail = (status: number, errorMessage: string, reasons?: string[]) => res.status(status).send(reasons ? { errorMessage, reasons } : { errorMessage });
        const deny = () => fail(403, 'Brak dostępu do spotkań tej umowy. Sprawdź konto, rolę i uprawnienia w PS i FIDmanie.');
        const who = req.session?.userData;
        const writing = req.method === 'POST';
        const { contractId, meetingId } = req.params;
        const id = Number(contractId);
        if ((!writing && req.method !== 'GET') || res.locals.authenticatedMachine !== true || !req.headers['x-envi-sb-agent-key'] || who?.isPersonAgent !== true ||
            !(writing ? ['rw'] : ['ro', 'rw']).includes(who.personAgentPsDb ?? '') || !meetingsRoleEnabled(who.systemRoleName) ||
            !Number.isSafeInteger(who.enviId) || who.enviId < 1 || !/^[1-9]\d{0,9}$/.test(contractId) || id > 2147483647 ||
            (meetingId === undefined ? writing : !UUID.test(meetingId))) return deny();
        if (writing && !(req.is('application/json') && exactKeys(req.body, ['scratchVersion', 'items'])))
            return fail(422, 'Wyślij JSON {scratchVersion, items}.');
        const sent = writing ? JSON.stringify(req.body) : undefined;
        if (sent && Buffer.byteLength(sent) > maxSent) return fail(413, 'Propozycje przekraczają 256 KiB.');
        try {
            if (!(await deps.enabled(who.enviId))) return deny();
            const { baseUrl, token } = deps.target();
            if (!token || baseUrl?.replace(/\/$/, '') !== origin) throw new Error('config');
            const upstream = await deps.send(`${origin}/api/ps-sync/meetings/${id}${meetingId ? '/' + meetingId : ''}`, {
                ...(sent ? { method: 'POST', body: sent } : { method: 'GET' }),
                redirect: 'error', signal: AbortSignal.timeout(25_000),
                headers: {
                    Authorization: 'Bearer ' + token, 'X-PS-Person-Id': String(who.enviId), 'X-PS-System-Role': who.systemRoleName,
                    ...(sent ? { 'Content-Type': 'application/json' } : {}),
                },
            });
            if (upstream.status === 409) return fail(409, 'Spotkanie zmieniło się w tym czasie. Odczytaj je ponownie, zanim zapiszesz propozycje.', await refusalReasons(upstream));
            if (upstream.status === 422) return fail(422, 'FIDman odrzucił propozycje. Popraw wskazane miejsca.', await refusalReasons(upstream));
            if (upstream.status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                // 404 = starszy FIDman bez spotkań.
                if (upstream.status === 403 || upstream.status === 404) return deny();
                throw new Error('upstream');
            }
            const row = await readDocumentBody(upstream, maxRead);
            const keys = writing ? ['contractId', 'meetingId', 'saved'] : meetingId ? VIEW : ['contractId', 'meetings'];
            if (!exactKeys(row, keys) || row.contractId !== id || (meetingId && row.meetingId !== meetingId)) throw new Error('context');
            return res.send(row);
        } catch {
            return fail(503, writing ? 'Nie można potwierdzić zapisu propozycji. Najpierw odczytaj spotkanie i sprawdź openProposals.' : 'Nie udało się odczytać spotkania z FIDmana.');
        }
    };
}
