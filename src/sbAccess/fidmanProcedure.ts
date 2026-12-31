import type { Request, Response } from 'express';
import { documentItem, documentPage, documentRequest, readDocumentBody } from './fidmanPilotDocuments';
import { enviRole, exactKeys } from './fidmanWorkspace';

const origin = 'https://nowy.fidman.eu';
const maxBytes = 262_144;
/** Odczyt Startu mieści procedurę, protokoły i propozycje, więc bywa większy niż pojedynczy zapis. */
const maxStartBytes = 1_048_576;
const proposalKinds: unknown[] = ['procedure', 'findings', 'protocol', 'securities', 'reportTerms', 'indicators'];

/** Start umowy: osobny wyłącznik. Które umowy i czy wolno proponować, rozstrzyga FIDman przy każdym żądaniu. */
export function procedureRoleEnabled(role?: string | null): boolean {
    return process.env.FIDMAN_PROCEDURE === '1' && enviRole(role);
}

interface Dependencies {
    enabled: (personId: number) => Promise<boolean>;
    target: () => { baseUrl?: string; token?: string };
    send: typeof fetch;
}
type Row = Record<string, unknown>;

const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const contextKeys = ['contractId', 'number', 'name'];

function draft(body: unknown) {
    if (!exactKeys(body, ['baseRevision', 'previousVersion', 'payload'])) return;
    const { baseRevision, previousVersion, payload } = body;
    if (!counter(baseRevision) || !counter(previousVersion) || !object(payload) ||
        !proposalKinds.includes(payload.kind)) return;
    return { baseRevision, previousVersion, kind: payload.kind, data: JSON.stringify(body) };
}
type Draft = NonNullable<ReturnType<typeof draft>>;

function checkedContext(row: unknown, id: number, keys: readonly string[]): Row {
    if (!exactKeys(row, [...contextKeys, ...keys]) || row.contractId !== id || typeof row.name !== 'string' ||
        (row.number !== null && typeof row.number !== 'string')) throw new Error('context');
    return row;
}

// Treść delivery, procedure i propozycji sprawdza FIDman; PS pilnuje umowy, pól i rozmiaru.
function startState(body: unknown, id: number) {
    const row = checkedContext(body, id, ['revision', 'canPropose', 'delivery', 'procedure', 'protocols', 'securities', 'proposals']);
    const { proposals } = row;
    if (!counter(row.revision) || typeof row.canPropose !== 'boolean' || !object(row.delivery) ||
        (row.procedure !== null && !object(row.procedure)) || !Array.isArray(row.protocols) || !row.protocols.every(object) || !object(row.securities) || !exactKeys(proposals, ['latest', 'approved']) ||
        ![proposals.latest, proposals.approved].every(v => v === null || object(v))) throw new Error('start');
    return row;
}

function startDocumentItem(input: unknown) {
    if (!exactKeys(input, ['fileId', 'version', 'name', 'mimeType', 'caseType', 'origin', 'readable'])) throw new Error('item');
    const { caseType, origin: source } = input;
    if ((caseType !== null && !counter(caseType)) ||
        (source !== null && (typeof source !== 'string' || source.length > 1024))) throw new Error('item');
    return { ...documentItem(input), caseType, origin: source };
}

function saved(row: unknown, id: number, sent: Draft) {
    if (!exactKeys(row, ['contractId', 'version', 'baseRevision', 'kind']) || row.contractId !== id ||
        !counter(row.version) || row.version <= sent.previousVersion ||
        row.baseRevision !== sent.baseRevision || row.kind !== sent.kind) throw new Error('saved');
    return row;
}

/** Powody odmowy z FIDmana: wyłącznie krótkie teksty. Nieczytelna treść nie zmienia samej odmowy. */
export async function refusalReasons(upstream: globalThis.Response): Promise<string[]> {
    try {
        const { reasons } = await readDocumentBody(upstream, maxBytes);
        if (!Array.isArray(reasons)) return [];
        return reasons.filter((r): r is string => typeof r === 'string')
            .map(r => Array.from(r.replace(/[\p{Cc}\p{Cs}]+/gu, ' ').trim()).slice(0, 300).join(''))
            .filter(Boolean).slice(0, 20);
    } catch {
        return [];
    }
}

export function fidmanProcedure(deps: Dependencies, area: 'start' | 'takeover' = 'start') {
    return async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const fail = (status: number, errorMessage: string, reasons?: string[]) =>
            res.status(status).send(reasons ? { errorMessage, reasons } : { errorMessage });
        const takeover = area === 'takeover';
        const deny = () => fail(403, takeover ? 'Brak dostępu do Odbiorów tej umowy.' : 'Brak dostępu do Startu tej umowy. Sprawdź konto, rolę i uprawnienia w PS i FIDmanie.');
        const who = req.session?.userData;
        const writing = req.method === 'POST';
        if ((!writing && req.method !== 'GET') || res.locals.authenticatedMachine !== true ||
            !req.headers['x-envi-sb-agent-key'] || who?.isPersonAgent !== true ||
            !(writing ? ['rw'] : ['ro', 'rw']).includes(who.personAgentPsDb ?? '') ||
            !procedureRoleEnabled(who.systemRoleName) || !Number.isSafeInteger(who.enviId) || who.enviId < 1)
            return deny();
        const { contractId, offset } = req.params;
        const id = Number(contractId);
        if (!/^[1-9]\d{0,9}$/.test(contractId) || id > 2147483647) return deny();
        const page = offset === undefined ? undefined : documentRequest(req.params);
        if (offset !== undefined && (writing || !page)) return deny();

        const sent = writing && req.is('application/json') ? draft(req.body) : undefined;
        if (sent && takeover && sent.kind !== 'procedure') return fail(422, 'Odbiory wymagają propozycji procedure.');
        if (writing && !sent)
            return fail(422, 'Sprawdź format propozycji: baseRevision, previousVersion i payload rodzaju procedure, findings, protocol, securities, reportTerms albo indicators.');
        if (sent && Buffer.byteLength(sent.data) > maxBytes) return fail(413, 'Propozycja przekracza 256 KiB.');

        try {
            if (!(await deps.enabled(who.enviId))) return deny();
            const { baseUrl, token } = deps.target();
            if (!token || baseUrl?.replace(/\/$/, '') !== origin) throw new Error('config');
            const upstream = await deps.send(
                origin + '/api/ps-sync/' + area + '/' + id + (sent ? '/proposals' : page?.path ?? ''), {
                    ...(sent ? { method: 'POST', body: sent.data } : { method: 'GET' }),
                    // Heroku ucina żądanie po 30 s; wcześniejsza odmowa zachowuje nasz komunikat o niepotwierdzonym zapisie.
                    redirect: 'error', signal: AbortSignal.timeout(25_000),
                    headers: {
                        Authorization: 'Bearer ' + token,
                        'X-PS-Person-Id': String(who.enviId),
                        'X-PS-System-Role': who.systemRoleName,
                        ...(sent ? { 'Content-Type': 'application/json' } : {}),
                    },
                });
            const { status } = upstream;
            if (page && status === 422) {
                const reasons = await refusalReasons(upstream);
                return fail(422, reasons.length ? 'Sprawdź powiązania dokumentów umowy w PS.' :
                    'Nie można odczytać tego dokumentu. Użyj fileId i version z listy dla readable=true.', reasons.length ? reasons : undefined);
            }
            if (!page && (status === 422 || (sent && status === 409))) {
                const reasons = await refusalReasons(upstream);
                if (status === 409)
                    return fail(409, 'Procedura albo propozycja zmieniły się. Odczytaj stan ponownie i porównaj przed kolejnym zapisem.', reasons);
                return fail(422, sent ? 'FIDman odrzucił propozycję. Popraw wskazane miejsca.' : 'FIDman nie może podać procedury tej umowy.', reasons);
            }
            if (status !== 200) {
                void upstream.body?.cancel().catch(() => undefined);
                // 404 = trasa wyłączona w FIDmanie.
                if (status === 403 || status === 404) return deny();
                if (page && status === 409) return fail(409, 'Lista albo wersja dokumentu zmieniła się. Pobierz listę ponownie od 0.');
                if (page && status === 400)
                    return fail(422, 'Nie można odczytać tego dokumentu. Użyj fileId i version z listy dla readable=true.');
                throw new Error('upstream');
            }
            if (page) {
                const row = checkedContext(await readDocumentBody(upstream), id, page.fileId
                    ? ['section', 'fileId', 'version', 'fileName', 'offset', 'total', 'next', 'text']
                    : ['section', 'offset', 'total', 'next', 'incomplete', 'skipped', 'items']);
                return res.send({ contractId: id, number: row.number, name: row.name, ...documentPage(page, row, startDocumentItem) });
            }
            const body = await readDocumentBody(upstream, sent ? maxBytes : maxStartBytes);
            if (takeover && !sent) {
                const row = checkedContext(body, id, ['revision', 'canPropose', 'procedure', 'proposals']);
                if (!counter(row.revision) || typeof row.canPropose !== 'boolean' ||
                    (row.procedure !== null && !object(row.procedure)) || !exactKeys(row.proposals, ['latest']) ||
                    (row.proposals.latest !== null && !object(row.proposals.latest))) throw new Error('takeover');
                return res.send(row);
            }
            return res.send(sent ? saved(body, id, sent) : startState(body, id));
        } catch {
            return fail(503, writing
                ? 'Nie można potwierdzić zapisu propozycji. Nie ponawiaj zapisu w ciemno: najpierw odczytaj procedurę i sprawdź proposals.latest.'
                : 'Nie udało się potwierdzić danych procedury z FIDmana. Zatrzymaj odczyt.');
        }
    };
}
