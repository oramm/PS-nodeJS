import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { readProgramFileVersion, registerSigningRoutes } from '../SigningRoutes';
import { SigningJobError } from '../SigningJobError';
import { MIN_PROGRAM_VERSION } from '../SigningJobsConfig';

type Handler = (req: any, res: any, next: any) => Promise<void> | void;

/** Zbiera trasy zarejestrowane na "aplikacji"; ostatni handler trasy to wlasciwa logika. */
function collect(controller: any, options?: { programExePath?: string }) {
    const routes: Record<string, Handler[]> = {};
    const app = {
        get: (path: string, ...handlers: Handler[]) => void (routes[`GET ${path}`] = handlers),
        post: (path: string, ...handlers: Handler[]) => void (routes[`POST ${path}`] = handlers),
    };
    registerSigningRoutes(app, controller, options);
    return routes;
}

function makeRes(locals: any = {}) {
    const res: any = Object.assign(new EventEmitter(), {
        locals, headers: {} as Record<string, string>, body: undefined, chunks: [] as string[],
    });
    res.setHeader = (k: string, v: string) => void (res.headers[k] = v);
    res.write = (chunk: string) => {
        res.headersSent = true;
        res.chunks.push(chunk);
    };
    res.end = (chunk: string) => res.chunks.push(chunk);
    res.send = (b: any) => {
        res.body = b;
        return res;
    };
    return res;
}

async function call(handlers: Handler[], req: any, res: any) {
    const next = jest.fn();
    await handlers[handlers.length - 1](req, res, next);
    return next;
}

const PERSON = { enviId: 125, userName: 'Marek', systemRoleName: 'ENVI_EMPLOYEE' };

/** Minimalny bufor z VS_FIXEDFILEINFO o wersji a.b.c.d (MS = a.b, LS = c.d). */
function versionedExe(a: number, b: number, c: number, d: number): Buffer {
    const buf = Buffer.alloc(64, 0x20);
    const at = 20;
    buf.writeUInt32LE(0xfeef04bd, at);
    buf.writeUInt32LE(0x00010000, at + 4);
    buf.writeUInt32LE(((a << 16) | b) >>> 0, at + 8);
    buf.writeUInt32LE(((c << 16) | d) >>> 0, at + 12);
    return buf;
}

describe('SigningRoutes', () => {
    let controller: any;
    let routes: Record<string, Handler[]>;

    beforeEach(() => {
        controller = {
            listSignableFiles: jest.fn().mockResolvedValue({ files: [] }),
            createJob: jest.fn().mockResolvedValue({ jobId: 1 }),
            getJobStatus: jest.fn().mockResolvedValue({ status: 'created' }),
            getPreview: jest.fn().mockResolvedValue({ bytes: Buffer.from('%PDF-x'), fileName: 'Żółć.pdf' }),
            cancelOwnJob: jest.fn().mockResolvedValue({ status: 'cancelled' }),
            uploadSigned: jest.fn().mockResolvedValue({ signedName: 'x' }),
            registerSignedFromDrive: jest.fn().mockResolvedValue({ signedName: 'z' }),
            listLetterSignatures: jest.fn().mockResolvedValue({ letterId: 7, signatures: [] }),
            summarizeLetterSignatures: jest.fn().mockResolvedValue({ summary: {} }),
            getJobForProgram: jest.fn().mockResolvedValue({ status: 'created' }),
            submitCertificate: jest.fn().mockResolvedValue({ files: [] }),
            submitSignatures: jest.fn().mockResolvedValue({ status: 'done' }),
            cancelByProgram: jest.fn().mockResolvedValue({ status: 'cancelled' }),
            listOfferSignableFiles: jest.fn().mockResolvedValue({ offerId: 55, files: [] }),
            locateOfferGraphicPlace: jest.fn().mockResolvedValue({ pages: [], candidates: [] }),
            renderOfferFilePage: jest.fn().mockResolvedValue(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
            uploadSignedToOffer: jest.fn().mockResolvedValue({ signedName: 'y' }),
            listOfferSignatures: jest.fn().mockResolvedValue({ offerId: 55, signatures: [] }),
            listContractSignableFiles: jest.fn().mockResolvedValue({ contractId: 55, files: [] }),
            locateContractGraphicPlace: jest.fn().mockResolvedValue({ pages: [], candidates: [] }),
            renderContractFilePage: jest.fn().mockResolvedValue(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
            uploadSignedToContract: jest.fn().mockResolvedValue({ signedName: 'y' }),
            listContractSignatures: jest.fn().mockResolvedValue({ contractId: 55, signatures: [] }),
        };
        routes = collect(controller);
    });

    const SESSION_ROUTES = [
        'GET /letter/:id/signableFiles',
        'POST /signingJob',
        'GET /signingJob/:id',
        'GET /signingJob/:id/file/:index/preview',
        'POST /signingJob/:id/cancel',
        'POST /letter/:id/signedPdf',
        'GET /letter/:id/signatures',
        'POST /letters/signatureSummary',
        'GET /offer/:id/signableFiles',
        'GET /offer/:id/signableFile/:gdFileId/graphicPlace',
        'GET /offer/:id/signableFile/:gdFileId/page/:page',
        'POST /offer/:id/signedPdf',
        'GET /offer/:id/signatures',
        'GET /contract/:id/signableFiles',
        'GET /contract/:id/signableFile/:gdFileId/graphicPlace',
        'GET /contract/:id/signableFile/:gdFileId/page/:page',
        'POST /contract/:id/signedPdf',
        'GET /contract/:id/signatures',
        'GET /signing/program/download',
        'GET /signing/program/info',
    ];
    const PROGRAM_ROUTES = [
        'GET /signing/jobs/:token',
        'POST /signing/jobs/:token/certificate',
        'POST /signing/jobs/:token/signatures',
        'POST /signing/jobs/:token/cancel',
    ];

    it('rejestruje dokladnie komplet tras sesyjnych (w tym po 5 tras oferty i umowy) i cztery trasy programu', () => {
        expect(Object.keys(routes).sort()).toEqual([...SESSION_ROUTES, ...PROGRAM_ROUTES].sort());
    });

    it.each(SESSION_ROUTES)('%s: bez sesji 401, z tozsamoscia maszynowa (agent) 403, kontroler nietkniety', async (key) => {
        const params = { id: '5', index: '0' };

        const anonymous = await call(routes[key], { params, body: {}, session: {} }, makeRes());
        const machine = await call(
            routes[key],
            { params, body: {}, session: { userData: PERSON } },
            makeRes({ authenticatedMachine: true })
        );

        expect(anonymous.mock.calls[0][0]).toBeInstanceOf(SigningJobError);
        expect(anonymous.mock.calls[0][0].status).toBe(401);
        expect(machine.mock.calls[0][0].status).toBe(403);
        for (const fn of Object.values(controller) as jest.Mock[]) expect(fn).not.toHaveBeenCalled();
    });

    describe('agent osoby (klucz agenta tej osoby, isPersonAgent)', () => {
        const AGENT = { ...PERSON, isPersonAgent: true };
        const LETTER_ROUTES = ['POST /letter/:id/signedPdf', 'GET /letter/:id/signatures', 'POST /letters/signatureSummary'];
        const INSTALLER_ROUTES = ['GET /signing/program/info', 'GET /signing/program/download'];
        const OPEN_FOR_AGENT = [...LETTER_ROUTES, ...INSTALLER_ROUTES];
        const agentReq = (extra: any = {}) => ({
            params: { id: '5', index: '0', gdFileId: 'abcdefghijklmnopqrstuvwxyz', page: '1' },
            body: { letterIds: [5] },
            session: { userData: AGENT },
            ...extra,
        });

        it('wchodzi na trzy trasy pisma, jako ta osoba i ze znakiem agenta', async () => {
            const scope = { projectOurIds: ['A'] };

            for (const key of LETTER_ROUTES) {
                const next = await call(routes[key], agentReq({ projectScope: scope }), makeRes({ authenticatedMachine: true }));
                expect(next).not.toHaveBeenCalled();
            }

            expect(controller.registerSignedFromDrive).toHaveBeenCalledWith(125, 5, { letterIds: [5] }, scope, true);
            expect(controller.listLetterSignatures).toHaveBeenCalledWith(5, scope);
            expect(controller.summarizeLetterSignatures).toHaveBeenCalledWith({ letterIds: [5] }, scope);
        });

        it.each(INSTALLER_ROUTES)('odmawia agentowi osoby zewnętrznej na %s', async (key) => {
            const req = agentReq({ session: { userData: { ...AGENT, systemRoleName: 'EXTERNAL_USER' } } });
            const next = await call(routes[key], req, makeRes({ authenticatedMachine: true }));
            expect(next.mock.calls[0][0]).toMatchObject({ status: 403 });
        });

        it('na wszystkich pozostałych trasach sesyjnych dostaje 403, a kontroler nie jest wołany', async () => {
            for (const key of SESSION_ROUTES.filter((route) => !OPEN_FOR_AGENT.includes(route))) {
                const next = jest.fn();
                // Trasy z plikiem mają strażnika przed multerem: pierwszy handler; reszta: ostatni.
                const handler = key.endsWith('/signedPdf') ? routes[key][0] : routes[key][routes[key].length - 1];
                await handler(agentReq(), makeRes({ authenticatedMachine: true }), next);
                expect(next.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
            }
            for (const fn of Object.values(controller)) expect(fn).not.toHaveBeenCalled();
        });

        it('wspólny token agenta (bez isPersonAgent) ma 403 również na trasach dostępnych agentowi osoby', async () => {
            for (const key of OPEN_FOR_AGENT) {
                const next = await call(
                    routes[key],
                    agentReq({ session: { userData: PERSON } }),
                    makeRes({ authenticatedMachine: true })
                );
                expect(next.mock.calls[0][0]).toMatchObject({ status: 403 });
            }
            for (const fn of Object.values(controller)) expect(fn).not.toHaveBeenCalled();
        });

        it('rola spoza pracowników ENVI nie przechodzi także jako agent', async () => {
            const next = await call(
                routes['GET /letter/:id/signatures'],
                agentReq({ session: { userData: { ...AGENT, systemRoleName: 'EXTERNAL_USER' } } }),
                makeRes({ authenticatedMachine: true })
            );

            expect(next.mock.calls[0][0]).toMatchObject({ status: 403 });
        });
    });

    it('POST /letter/:id/signedPdf: z plikiem (multipart) wgrywa, z ciałem JSON rejestruje plik z Dysku', async () => {
        const file = { buffer: Buffer.from('%PDF-1.4'), size: 8 };
        const body = { gdFileId: 'SIGNED_ELSEWHERE_0001', kind: 'LETTER_DOC' };

        await call(routes['POST /letter/:id/signedPdf'], { params: { id: '5' }, session: { userData: PERSON }, file, body: { kind: 'DRIVE_FILE' } }, makeRes());
        await call(routes['POST /letter/:id/signedPdf'], { params: { id: '5' }, session: { userData: PERSON }, body }, makeRes());
        await call(
            routes['POST /letter/:id/signedPdf'],
            { params: { id: '5' }, session: { userData: PERSON }, headers: { 'content-type': 'multipart/form-data; boundary=x' }, body: {} },
            makeRes()
        );

        expect(controller.uploadSigned).toHaveBeenNthCalledWith(1, 125, 5, file, undefined, false, 'DRIVE_FILE');
        expect(controller.registerSignedFromDrive).toHaveBeenCalledWith(125, 5, body, undefined, false);
        // multipart bez pliku zostaje po stronie wgrywania: "Nie otrzymano pliku"
        expect(controller.uploadSigned).toHaveBeenNthCalledWith(2, 125, 5, undefined, undefined, false, undefined);
    });

    it.each(['ENVI_COOPERATOR', 'EXTERNAL_USER', 'CONTRACT_WORKER', 'CLIENT', undefined])(
        'rola %s nie dochodzi do zadnej trasy sesyjnej (podpisuja tylko pracownicy ENVI)',
        async (systemRoleName) => {
            for (const key of SESSION_ROUTES) {
                const handlers = routes[key];
                const next = jest.fn();
                // Trasy z plikiem maja straznika przed multerem: wolamy pierwszy handler.
                await handlers[0](
                    { params: { id: '7', index: '0', gdFileId: 'abcdefghijklmnopqrstuvwxyz', page: '1' }, body: {}, session: { userData: { ...PERSON, systemRoleName } } },
                    makeRes(),
                    next
                );
                expect(next.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
            }
            for (const fn of Object.values(controller)) expect(fn).not.toHaveBeenCalled();
        }
    );

    it('trasa sesyjna przekazuje osobe z sesji, zakres projektow i id z adresu', async () => {
        const scope = { projectOurIds: ['A'] };
        const res = makeRes();

        await call(routes['POST /signingJob'], { body: { letterId: 7 }, session: { userData: PERSON }, projectScope: scope }, res);
        await call(routes['GET /letter/:id/signableFiles'], { params: { id: '7' }, session: { userData: PERSON }, projectScope: scope }, makeRes());

        expect(controller.createJob).toHaveBeenCalledWith(125, { letterId: 7 }, scope);
        expect(controller.listSignableFiles).toHaveBeenCalledWith(7, scope);
    });

    it('trasy oferty dostaja osobe, zakres, id, numer strony i gdFileId z adresu', async () => {
        const scope = { projectOurIds: ['A'] };
        const gdFileId = 'OFFER_FORM_ID_0001';

        await call(routes['GET /offer/:id/signableFiles'], { params: { id: '55' }, session: { userData: PERSON }, projectScope: scope }, makeRes());
        await call(routes['GET /offer/:id/signableFile/:gdFileId/graphicPlace'], { params: { id: '55', gdFileId }, session: { userData: PERSON }, projectScope: scope }, makeRes());
        await call(routes['GET /offer/:id/signatures'], { params: { id: '55' }, session: { userData: PERSON }, projectScope: scope }, makeRes());

        expect(controller.listOfferSignableFiles).toHaveBeenCalledWith(55, scope);
        expect(controller.locateOfferGraphicPlace).toHaveBeenCalledWith(55, gdFileId, scope);
        expect(controller.listOfferSignatures).toHaveBeenCalledWith(55, scope);
    });

    it('obraz strony oferty to PNG (Content-Type image/png) bez cache, z numerem strony z adresu', async () => {
        const res = makeRes();

        await call(
            routes['GET /offer/:id/signableFile/:gdFileId/page/:page'],
            { params: { id: '55', gdFileId: 'OFFER_FORM_ID_0001', page: '2' }, session: { userData: PERSON } },
            res
        );

        expect(controller.renderOfferFilePage).toHaveBeenCalledWith(55, 'OFFER_FORM_ID_0001', 2, undefined);
        expect(res.headers['Content-Type']).toBe('image/png');
        expect(res.headers['Cache-Control']).toBe('no-store');
        expect(res.body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });

    it('"Wgraj podpisany" dla oferty przekazuje req.file do uploadSignedToOffer razem z osoba i zakresem', async () => {
        const file = { buffer: Buffer.from('%PDF-1.4'), originalname: 'Formularz-sig.pdf', size: 8 };
        const scope = { projectOurIds: ['A'] };

        await call(
            routes['POST /offer/:id/signedPdf'],
            { params: { id: '55' }, session: { userData: PERSON }, file, projectScope: scope },
            makeRes()
        );

        expect(controller.uploadSignedToOffer).toHaveBeenCalledWith(125, 55, file, scope);
    });

    it('trasy umowy dostaja osobe, zakres, id, numer strony i gdFileId z adresu', async () => {
        const scope = { projectOurIds: ['A'] };
        const gdFileId = 'CONTRACT_DOC_ID_001';

        await call(routes['GET /contract/:id/signableFiles'], { params: { id: '55' }, session: { userData: PERSON }, projectScope: scope }, makeRes());
        await call(routes['GET /contract/:id/signableFile/:gdFileId/graphicPlace'], { params: { id: '55', gdFileId }, session: { userData: PERSON }, projectScope: scope }, makeRes());
        await call(routes['GET /contract/:id/signatures'], { params: { id: '55' }, session: { userData: PERSON }, projectScope: scope }, makeRes());

        expect(controller.listContractSignableFiles).toHaveBeenCalledWith(55, scope);
        expect(controller.locateContractGraphicPlace).toHaveBeenCalledWith(55, gdFileId, scope);
        expect(controller.listContractSignatures).toHaveBeenCalledWith(55, scope);
    });

    it('obraz strony umowy to PNG (Content-Type image/png) bez cache, z numerem strony z adresu', async () => {
        const res = makeRes();

        await call(
            routes['GET /contract/:id/signableFile/:gdFileId/page/:page'],
            { params: { id: '55', gdFileId: 'CONTRACT_DOC_ID_001', page: '2' }, session: { userData: PERSON } },
            res
        );

        expect(controller.renderContractFilePage).toHaveBeenCalledWith(55, 'CONTRACT_DOC_ID_001', 2, undefined);
        expect(res.headers['Content-Type']).toBe('image/png');
        expect(res.headers['Cache-Control']).toBe('no-store');
        expect(res.body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });

    it('"Wgraj podpisany" dla umowy przekazuje req.file do uploadSignedToContract razem z osoba i zakresem', async () => {
        const file = { buffer: Buffer.from('%PDF-1.4'), originalname: 'Formularz-sig.pdf', size: 8 };
        const scope = { projectOurIds: ['A'] };

        await call(
            routes['POST /contract/:id/signedPdf'],
            { params: { id: '55' }, session: { userData: PERSON }, file, projectScope: scope },
            makeRes()
        );

        expect(controller.uploadSignedToContract).toHaveBeenCalledWith(125, 55, file, scope);
    });

    it('lista podpisow pisma i zbiorcze plakietki dostaja osobe, zakres i dane z zadania', async () => {
        const scope = { projectOurIds: ['A'] };
        const one = makeRes();
        const many = makeRes();

        await call(routes['GET /letter/:id/signatures'], { params: { id: '7' }, session: { userData: PERSON }, projectScope: scope }, one);
        await call(routes['POST /letters/signatureSummary'], { body: { letterIds: [7, 8] }, session: { userData: PERSON }, projectScope: scope }, many);

        expect(controller.listLetterSignatures).toHaveBeenCalledWith(7, scope);
        expect(controller.summarizeLetterSignatures).toHaveBeenCalledWith({ letterIds: [7, 8] }, scope);
        expect(one.body).toEqual({ letterId: 7, signatures: [] });
        expect(many.body).toEqual({ summary: {} });
    });

    describe('pobranie instalatora ENVI Podpis', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envi-podpis-test-'));
        afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

        it.each(['ADMIN', 'ENVI_MANAGER', 'ENVI_EMPLOYEE'])('agent %s odczytuje wersję i pobiera instalator', async (systemRoleName) => {
            const exe = path.join(dir, 'agent.exe');
            const bytes = versionedExe(1, 4, 12, 0);
            fs.writeFileSync(exe, bytes);
            const withFile = collect(controller, { programExePath: exe });
            const req = { params: {}, session: { userData: { ...PERSON, systemRoleName, isPersonAgent: true } } };
            const info = makeRes({ authenticatedMachine: true });
            const download = makeRes({ authenticatedMachine: true });

            await call(withFile['GET /signing/program/info'], req, info);
            await call(withFile['GET /signing/program/download'], req, download);

            expect(info.body).toEqual({ available: true, version: '1.4.12' });
            expect(download.body).toEqual(bytes);
        });

        it('oddaje plik jako zalacznik EnviPodpis.exe, bez cache`owania posredniego', async () => {
            const exe = path.join(dir, 'EnviPodpis.exe');
            fs.writeFileSync(exe, Buffer.from('MZ-test-exe'));
            const withFile = collect(controller, { programExePath: exe });
            const res = makeRes();

            await call(withFile['GET /signing/program/download'], { params: {}, session: { userData: PERSON } }, res);

            expect(res.headers['Content-Disposition']).toBe('attachment; filename="EnviPodpis.exe"');
            expect(res.headers['Content-Type']).toBe('application/octet-stream');
            expect(res.headers['Cache-Control']).toBe('no-cache');
            expect(res.body.toString()).toBe('MZ-test-exe');
        });

        it('brak pliku na serwerze to czytelne 404, a nie awaria', async () => {
            const missing = collect(controller, { programExePath: path.join(dir, 'nie-ma.exe') });

            const next = await call(missing['GET /signing/program/download'], { params: {}, session: { userData: PERSON } }, makeRes());

            expect(next.mock.calls[0][0]).toBeInstanceOf(SigningJobError);
            expect(next.mock.calls[0][0].status).toBe(404);
            expect(next.mock.calls[0][0].message).toMatch(/Instalator programu ENVI Podpis/);
        });

        it('produkcyjna sciezka domyslna wskazuje plik, ktory naprawde lezy w repozytorium', () => {
            expect(fs.existsSync(path.resolve(process.cwd(), 'assets', 'signing', 'EnviPodpis.exe'))).toBe(true);
        });

        it('info: brak pliku -> available false, version null, bez cache`owania', async () => {
            const missing = collect(controller, { programExePath: path.join(dir, 'nie-ma.exe') });
            const res = makeRes();

            await call(missing['GET /signing/program/info'], { params: {}, session: { userData: PERSON } }, res);

            expect(res.body).toEqual({ available: false, version: null });
            expect(res.headers['Cache-Control']).toBe('no-cache');
        });

        it('info: plik z sygnatura -> available true i wersja z zasobu pliku', async () => {
            const exe = path.join(dir, 'versioned.exe');
            fs.writeFileSync(exe, versionedExe(1, 0, 0, 0));
            const withFile = collect(controller, { programExePath: exe });
            const res = makeRes();

            await call(withFile['GET /signing/program/info'], { params: {}, session: { userData: PERSON } }, res);

            expect(res.body).toEqual({ available: true, version: '1.0.0' });
        });
    });

    describe('readProgramFileVersion', () => {
        it('wersja opublikowanego instalatora mieści się między minimum PS a wersją źródeł', () => {
            const exe = fs.readFileSync(path.resolve(process.cwd(), 'assets', 'signing', 'EnviPodpis.exe'));
            const assemblyInfo = fs.readFileSync(
                path.resolve(process.cwd(), 'desktop', 'envi-podpis', 'src', 'AssemblyInfo.cs'),
                'utf8'
            );
            const sourceVersion = assemblyInfo.match(/AssemblyFileVersion\("(\d+\.\d+\.\d+)\.\d+"\)/)?.[1];
            const publishedVersion = readProgramFileVersion(exe);
            expect(sourceVersion).toBeDefined();
            expect(publishedVersion).not.toBeNull();
            const versions = new Intl.Collator('en', { numeric: true });
            expect(versions.compare(publishedVersion!, MIN_PROGRAM_VERSION)).toBeGreaterThanOrEqual(0);
            expect(versions.compare(publishedVersion!, sourceVersion!)).toBeLessThanOrEqual(0);
        });

        it('bez sygnatury VS_FIXEDFILEINFO wersja jest nieznana (null)', () => {
            expect(readProgramFileVersion(Buffer.from('MZ-bez-zasobu-wersji'))).toBeNull();
        });

        it('czyta dwie pierwsze czesci z MS i dwie z LS, czwarta pomija', () => {
            expect(readProgramFileVersion(versionedExe(1, 2, 3, 4))).toBe('1.2.3');
        });
    });

    it('podglad zwraca PDF inline bez cache', async () => {
        const res = makeRes();

        await call(routes['GET /signingJob/:id/file/:index/preview'], { params: { id: '3', index: '1' }, session: { userData: PERSON } }, res);

        expect(controller.getPreview).toHaveBeenCalledWith(3, 125, 1);
        expect(res.headers['Content-Type']).toBe('application/pdf');
        expect(res.headers['Cache-Control']).toBe('no-store');
        expect(res.headers['Content-Disposition']).toBe("inline; filename*=UTF-8''%C5%BB%C3%B3%C5%82%C4%87.pdf");
        expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('trasy programu dzialaja bez sesji, na samym tokenie, i nie cache`uja odpowiedzi', async () => {
        const token = 'A1b2C3d4E5f6G7h8I9j0K-L_mN';
        const res = makeRes();

        await call(routes['GET /signing/jobs/:token'], { params: { token }, session: {} }, res);
        await call(routes['POST /signing/jobs/:token/certificate'], { params: { token }, body: { chain: ['x'] }, session: {} }, makeRes());
        await call(routes['POST /signing/jobs/:token/signatures'], { params: { token }, body: { signatures: [] }, session: {} }, makeRes());
        await call(routes['POST /signing/jobs/:token/cancel'], { params: { token }, body: { reason: 'r' }, session: {} }, makeRes());

        expect(controller.getJobForProgram).toHaveBeenCalledWith(token);
        expect(controller.submitCertificate).toHaveBeenCalledWith(token, { chain: ['x'] }, undefined);
        expect(controller.submitSignatures).toHaveBeenCalledWith(token, { signatures: [] }, undefined);
        expect(controller.cancelByProgram).toHaveBeenCalledWith(token, { reason: 'r' });
        expect(res.headers['Cache-Control']).toBe('no-store');
    });

    it('blad kontrolera trafia do next (globalny handler mapuje status 4xx bez raportu awarii)', async () => {
        controller.getJobForProgram.mockRejectedValue(new SigningJobError('NOT_FOUND', 'Nie znaleziono', 404));

        const next = await call(routes['GET /signing/jobs/:token'], { params: { token: 'x' }, session: {} }, makeRes());

        expect(next.mock.calls[0][0].status).toBe(404);
    });

    it.each(['certificate', 'signatures'])('utrzymuje połączenie dla %s i kończy odpowiedź jednym JSON-em', async (step) => {
        jest.useFakeTimers();
        try {
            const result = step === 'certificate'
                ? { files: Array.from({ length: 20 }, (_, i) => ({ index: i })) }
                : { status: 'done' };
            const method = step === 'certificate' ? controller.submitCertificate : controller.submitSignatures;
            method.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(result), 35_000)));
            const res = makeRes();
            const finished = call(routes['POST /signing/jobs/:token/' + step], { params: { token: 'x' } }, res);

            await jest.advanceTimersByTimeAsync(29_000);
            expect(res.chunks.length).toBe(3);
            expect(res.chunks.join('').trim()).toBe('');
            expect(res.headers['Cache-Control']).toBe('no-store, no-transform');
            await jest.advanceTimersByTimeAsync(10_000);
            expect(await finished).not.toHaveBeenCalled();
            expect(JSON.parse(res.chunks.join(''))).toEqual(result);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('wysyła zdarzenia postępu i końcowy wynik do programu, który poprosił o strumień', async () => {
        controller.submitSignatures.mockImplementation(async (_token: string, _body: unknown, report: Function) => {
            report({ stage: 'verifying', index: 1, total: 3, name: 'Załącznik.pdf' });
            report({ stage: 'saved', index: 1, total: 3, name: 'Załącznik_pdp.pdf' });
            return { status: 'done' };
        });
        const res = makeRes();
        const ran = await call(routes['POST /signing/jobs/:token/signatures'], {
            params: { token: 'x' }, headers: { accept: 'application/x-ndjson, application/json' },
        }, res);

        expect(ran).not.toHaveBeenCalled();
        expect(res.headers['Content-Type']).toBe('application/x-ndjson; charset=utf-8');
        expect(res.chunks.flatMap((chunk: string) => chunk.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))).toEqual([
            { type: 'progress', stage: 'verifying', index: 1, total: 3, name: 'Załącznik.pdf' },
            { type: 'progress', stage: 'saved', index: 1, total: 3, name: 'Załącznik_pdp.pdf' },
            { type: 'result', value: { status: 'done' } },
        ]);
    });

    it('zachowuje status szybkiej odmowy i treść późnej odmowy po otwarciu odpowiedzi', async () => {
        const error = new SigningJobError('PREPARE_FAILED', 'Brak pliku', 422);
        const route = routes['POST /signing/jobs/:token/certificate'];
        const request = { params: { token: 'x' } };
        controller.submitCertificate.mockRejectedValueOnce(error);
        expect(await call(route, request, makeRes())).toHaveBeenCalledWith(error);

        jest.useFakeTimers();
        try {
            controller.submitCertificate.mockImplementationOnce(() => new Promise((_, reject) => {
                setTimeout(() => reject(error), 35_000);
            }));
            const res = makeRes();
            const finished = call(route, request, res);
            await jest.advanceTimersByTimeAsync(40_000);
            expect(await finished).not.toHaveBeenCalled();
            expect(JSON.parse(res.chunks.join(''))).toEqual({ errorMessage: error.message });
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
