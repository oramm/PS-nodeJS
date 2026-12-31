import { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { utf8FileNames } from '../../tools/uploadedNames';
import { signingAssetsDir } from '../SigningAssets';
import SigningJobsController, { SigningProgress } from './SigningJobsController';
import SigningJobValidator from './SigningJobValidator';
import { SigningJobError } from './SigningJobError';
import { MAX_UPLOAD_BYTES } from './SigningJobsConfig';
import { SystemRoleName } from '../../types/sessionTypes';

/**
 * Trasy zlecen podpisu (SIG-2). Dwa rodzaje, ktorych nie wolno mylic:
 *
 * A. Trasy SESYJNE (strona PS) - za bramka sesji i roli pracownika ENVI;
 *    zlecenie musi nalezec do zalogowanej osoby:
 *      GET  /letter/:id/signableFiles
 *      POST /signingJob                       { letterId | offerId | contractId, files:[{kind, gdFileId?, withGraphic, placement?}] }
 *      GET  /signingJob/:id                   (odpytywanie stanu)
 *      GET  /signingJob/:id/file/:index/preview
 *      POST /signingJob/:id/cancel            { reason? }
 *      POST /letter/:id/signedPdf             (multipart, pola "file" i "kind") - "Wgraj podpisany"; albo JSON
 *                                             { gdFileId, kind: LETTER_DOC | DRIVE_FILE } - rejestracja podpisanego
 *                                             PDF-a, ktory juz lezy w folderze pisma (nic nie wgrywa)
 *      GET  /letter/:id/signatures            podpisane pliki pisma (okno podpisu, plakietka)
 *      POST /letters/signatureSummary         { letterIds } - plakietki calej listy pism jednym zapytaniem
 *      GET  /offer/:id/signableFiles          pliki z folderu "Oferta" oferty zewnetrznej
 *      GET  /offer/:id/signableFile/:gdFileId/graphicPlace   miejsca na podpis w pliku + rozmiary stron
 *      GET  /offer/:id/signableFile/:gdFileId/page/:page     obraz strony (PNG) do wskazania miejsca grafiki
 *      POST /offer/:id/signedPdf              (multipart, pole "file") - "Wgraj podpisany" dla oferty
 *      GET  /offer/:id/signatures             podpisane pliki oferty
 *      GET  /contract/:id/signableFiles       dokumenty umowy ENVI
 *      GET  /contract/:id/signableFile/:gdFileId/graphicPlace   miejsca na podpis w dokumencie umowy
 *      GET  /contract/:id/signableFile/:gdFileId/page/:page     obraz strony (PNG)
 *      POST /contract/:id/signedPdf           (multipart, pole "file") - "Wgraj podpisany" dla umowy
 *      GET  /contract/:id/signatures          podpisane dokumenty umowy
 *    Zadna trasa podpisu nie jest na allowliscie rol zakresowych (projectScopedPolicy): te role dostaja 403.
 *    Agent osoby (isPersonAgent) może odczytać wersję i pobrać instalator oraz korzystać z trzech tras pisma:
 *    signedPdf, signatures i signatureSummary. Zlecenia podpisu nadal wymagają sesji człowieka.
 *    Wspolny token agenta (bez isPersonAgent) nie wchodzi nigdzie.
 *      GET  /signing/program/download         instalator ENVI Podpis (assets/signing/EnviPodpis.exe)
 *      GET  /signing/program/info             { available, version } - wersja tego instalatora
 *
 * B. Trasy PROGRAMU ENVI Podpis - BEZ sesji (wyjatek w requireSession). Jedynym poswiadczeniem
 *    jest token w adresie; kontrakt z programem: desktop/envi-podpis/src/ApiClient.cs.
 *      GET  /signing/jobs/:token
 *      POST /signing/jobs/:token/certificate  { chain:[base64 DER, lisc pierwszy] }
 *      POST /signing/jobs/:token/signatures   { signatures:[{index, signature}] }
 *      POST /signing/jobs/:token/cancel       { reason }
 *
 * Logika jest w SigningJobsController; trasa tylko tlumaczy HTTP.
 */
export interface RouteApp {
    get(path: string, ...handlers: any[]): unknown;
    post(path: string, ...handlers: any[]): unknown;
}

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

const forbidden = () =>
    new SigningJobError('FORBIDDEN', 'Brak uprawnień do podpisywania.', 403);

const SIGNING_ROLES: ReadonlySet<SystemRoleName> = new Set([
    SystemRoleName.ADMIN,
    SystemRoleName.ENVI_MANAGER,
    SystemRoleName.ENVI_EMPLOYEE,
]);

/**
 * Zwraca osobe z sesji. Tozsamosc maszynowa nie podpisuje: karta jest czlowieka. Wyjatek tylko tam,
 * gdzie `allowPersonAgent`: agent osoby (jej klucz, nie wspolny token) pobiera instalator,
 * sprawdza wersję lub obsługuje podpisy pism. O certyfikacie rozstrzyga kontroler.
 */
function requirePerson(req: Request, res: Response, allowPersonAgent = false): number {
    const userData = req.session?.userData;
    if (!userData) {
        throw new SigningJobError('FORBIDDEN', 'Użytkownik niezalogowany', 401);
    }
    if (
        res.locals?.authenticatedMachine === true &&
        !(allowPersonAgent && userData.isPersonAgent === true)
    )
        throw forbidden();
    // Podpisuja tylko pracownicy ENVI. Role zakresowe odcina juz projectScopedPolicy, ale
    // wspolpracownik i uzytkownik zewnetrzny przechodza przez nia bez ograniczen - stad lista tutaj.
    if (!SIGNING_ROLES.has(userData.systemRoleName)) throw forbidden();
    return userData.enviId;
}

function wrap(handler: Handler): Handler {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (error) {
            next(error);
        }
    };
}

async function sendSigningResult(
    req: Request,
    res: Response,
    run: (onProgress?: (progress: SigningProgress) => void) => Promise<unknown>
): Promise<void> {
    res.setHeader('Cache-Control', 'no-store, no-transform');
    const stream = (req.headers?.accept ?? '').includes('application/x-ndjson');
    const write = (chunk: string) => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent)
            res.setHeader('Content-Type', stream ? 'application/x-ndjson; charset=utf-8' : 'application/json; charset=utf-8');
        res.write(chunk);
    };
    const report = stream ? (progress: SigningProgress) =>
        write(JSON.stringify({ type: 'progress', ...progress }) + '\n') : undefined;
    let response: unknown;
    // Heroku times out before a long operation returns its first bytes.
    const heartbeat = setInterval(() => write(' \n'), 8_000);
    const stop = () => clearInterval(heartbeat);
    res.once('close', stop);
    try {
        response = await run(report);
    } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) throw error;
        if (!(error instanceof SigningJobError))
            console.error('[Signing] Nieoczekiwany błąd podczas wykonywania zlecenia.');
        response = {
            errorMessage: error instanceof SigningJobError
                ? error.message
                : 'Nie udało się wykonać zlecenia podpisu. Sprawdź jego stan w PS.',
        };
    } finally {
        stop();
        res.off('close', stop);
    }
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.end(JSON.stringify(stream ? { type: 'result', value: response } : response) + '\n');
    else res.send(response);
}

/** Nazwa pliku instalatora w assets/signing oraz nazwa, pod jaka go pobiera uzytkownik. */
export const PROGRAM_EXE_NAME = 'EnviPodpis.exe';

/** Sygnatura VS_FIXEDFILEINFO (0xFEEF04BD) zapisana little-endian. */
const VS_FIXEDFILEINFO_SIGNATURE = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);

/**
 * Wersja pliku PE z zasobu VS_FIXEDFILEINFO: dwFileVersionMS spod sygnatury +8, LS +12.
 * Zwraca trzy czesci ("1.0.0"), czwarta jest pomijana. Brak sygnatury lub obciety bufor = null.
 */
export function readProgramFileVersion(exe: Buffer): string | null {
    const at = exe.indexOf(VS_FIXEDFILEINFO_SIGNATURE);
    if (at < 0 || at + 16 > exe.length) return null;
    const ms = exe.readUInt32LE(at + 8);
    const ls = exe.readUInt32LE(at + 12);
    return `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}`;
}

export interface SigningRoutesOptions {
    /** Tylko testy: inny plik instalatora niz assets/signing/EnviPodpis.exe. */
    programExePath?: string;
}

export function registerSigningRoutes(
    app: RouteApp,
    controller: SigningJobsController,
    options: SigningRoutesOptions = {}
): void {
    const programExePath =
        options.programExePath ?? path.join(signingAssetsDir(), PROGRAM_EXE_NAME);
    const uploadMiddleware = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
        fileFilter: utf8FileNames,
    }).single('file');

    // ---------------------------------------------------------------- A. sesja

    app.get(
        '/letter/:id/signableFiles',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.send(
                await controller.listSignableFiles(Number(req.params.id), req.projectScope)
            );
        })
    );

    app.post(
        '/signingJob',
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            res.send(await controller.createJob(personId, req.body, req.projectScope));
        })
    );

    app.get(
        '/signingJob/:id',
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            res.send(await controller.getJobStatus(Number(req.params.id), personId));
        })
    );

    app.get(
        '/signingJob/:id/file/:index/preview',
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            const { bytes, fileName } = await controller.getPreview(
                Number(req.params.id),
                personId,
                SigningJobValidator.parseFileIndex(req.params.index)
            );
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader(
                'Content-Disposition',
                `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
            );
            res.setHeader('Cache-Control', 'no-store');
            res.send(bytes);
        })
    );

    app.post(
        '/signingJob/:id/cancel',
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            res.send(
                await controller.cancelOwnJob(
                    Number(req.params.id),
                    personId,
                    SigningJobValidator.parseCancelReason(req.body)
                )
            );
        })
    );

    // Autoryzacja przed odczytem pliku, zeby anonim nie zmuszal serwera do buforowania.
    const receiveUpload = (allowPersonAgent: boolean) => (req: Request, res: Response, next: NextFunction) => {
        try {
            requirePerson(req, res, allowPersonAgent);
        } catch (error) {
            return next(error);
        }
        uploadMiddleware(req, res, (error: unknown) => {
            if (!error) return next();
            if ((error as any)?.code === 'LIMIT_FILE_SIZE')
                return next(
                    new SigningJobError('BAD_REQUEST', 'Plik jest za duży (limit 10 MB).', 400)
                );
            next(error);
        });
    };

    app.post(
        '/letter/:id/signedPdf',
        receiveUpload(true),
        wrap(async (req, res) => {
            const personId = requirePerson(req, res, true);
            const byAgent = req.session.userData?.isPersonAgent === true;
            // Bez pliku w multipart: rejestracja pliku, ktory juz lezy na Dysku (ciało JSON).
            const isMultipart = String(req.headers?.['content-type'] ?? '').toLowerCase().startsWith('multipart/');
            res.send(
                req.file || isMultipart
                    ? await controller.uploadSigned(
                          personId,
                          Number(req.params.id),
                          req.file,
                          req.projectScope,
                          byAgent,
                          req.body?.kind
                      )
                    : await controller.registerSignedFromDrive(
                          personId,
                          Number(req.params.id),
                          req.body,
                          req.projectScope,
                          byAgent
                      )
            );
        })
    );

    app.get(
        '/letter/:id/signatures',
        wrap(async (req, res) => {
            requirePerson(req, res, true);
            res.send(
                await controller.listLetterSignatures(Number(req.params.id), req.projectScope)
            );
        })
    );

    app.post(
        '/letters/signatureSummary',
        wrap(async (req, res) => {
            requirePerson(req, res, true);
            res.send(await controller.summarizeLetterSignatures(req.body, req.projectScope));
        })
    );

    // ---------------------------------------------------------------- A. sesja: oferta

    app.get(
        '/offer/:id/signableFiles',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.send(
                await controller.listOfferSignableFiles(Number(req.params.id), req.projectScope)
            );
        })
    );

    app.get(
        '/offer/:id/signableFile/:gdFileId/graphicPlace',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.setHeader('Cache-Control', 'no-store');
            res.send(
                await controller.locateOfferGraphicPlace(
                    Number(req.params.id),
                    req.params.gdFileId,
                    req.projectScope
                )
            );
        })
    );

    app.get(
        '/offer/:id/signableFile/:gdFileId/page/:page',
        wrap(async (req, res) => {
            requirePerson(req, res);
            const png = await controller.renderOfferFilePage(
                Number(req.params.id),
                req.params.gdFileId,
                Number(req.params.page),
                req.projectScope
            );
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'no-store');
            res.send(png);
        })
    );

    app.post(
        '/offer/:id/signedPdf',
        receiveUpload(false),
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            res.send(
                await controller.uploadSignedToOffer(
                    personId,
                    Number(req.params.id),
                    req.file,
                    req.projectScope
                )
            );
        })
    );

    app.get(
        '/offer/:id/signatures',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.send(
                await controller.listOfferSignatures(Number(req.params.id), req.projectScope)
            );
        })
    );

    // ---------------------------------------------------------------- A. sesja: umowa ENVI

    app.get(
        '/contract/:id/signableFiles',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.send(
                await controller.listContractSignableFiles(Number(req.params.id), req.projectScope)
            );
        })
    );

    app.get(
        '/contract/:id/signableFile/:gdFileId/graphicPlace',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.setHeader('Cache-Control', 'no-store');
            res.send(
                await controller.locateContractGraphicPlace(
                    Number(req.params.id),
                    req.params.gdFileId,
                    req.projectScope
                )
            );
        })
    );

    app.get(
        '/contract/:id/signableFile/:gdFileId/page/:page',
        wrap(async (req, res) => {
            requirePerson(req, res);
            const png = await controller.renderContractFilePage(
                Number(req.params.id),
                req.params.gdFileId,
                Number(req.params.page),
                req.projectScope
            );
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'no-store');
            res.send(png);
        })
    );

    app.post(
        '/contract/:id/signedPdf',
        receiveUpload(false),
        wrap(async (req, res) => {
            const personId = requirePerson(req, res);
            res.send(
                await controller.uploadSignedToContract(
                    personId,
                    Number(req.params.id),
                    req.file,
                    req.projectScope
                )
            );
        })
    );

    app.get(
        '/contract/:id/signatures',
        wrap(async (req, res) => {
            requirePerson(req, res);
            res.send(
                await controller.listContractSignatures(Number(req.params.id), req.projectScope)
            );
        })
    );

    app.get(
        '/signing/program/download',
        wrap(async (req, res) => {
            requirePerson(req, res, true);
            if (!fs.existsSync(programExePath))
                throw new SigningJobError(
                    'NOT_FOUND',
                    'Instalator programu ENVI Podpis nie jest teraz dostępny. Zgłoś to administratorowi.',
                    404
                );
            const bytes = fs.readFileSync(programExePath);
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${PROGRAM_EXE_NAME}"`
            );
            res.setHeader('Cache-Control', 'no-cache');
            res.send(bytes);
        })
    );

    app.get(
        '/signing/program/info',
        wrap(async (req, res) => {
            requirePerson(req, res, true);
            res.setHeader('Cache-Control', 'no-cache');
            if (!fs.existsSync(programExePath)) {
                res.send({ available: false, version: null });
                return;
            }
            res.send({
                available: true,
                version: readProgramFileVersion(fs.readFileSync(programExePath)),
            });
        })
    );

    // ---------------------------------------------------------------- B. program (token)

    app.get(
        '/signing/jobs/:token',
        wrap(async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            res.send(await controller.getJobForProgram(req.params.token));
        })
    );

    app.post(
        '/signing/jobs/:token/certificate',
        wrap(async (req, res) => {
            await sendSigningResult(req, res, (report) => controller.submitCertificate(req.params.token, req.body, report));
        })
    );

    app.post(
        '/signing/jobs/:token/signatures',
        wrap(async (req, res) => {
            await sendSigningResult(req, res, (report) => controller.submitSignatures(req.params.token, req.body, report));
        })
    );

    app.post(
        '/signing/jobs/:token/cancel',
        wrap(async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            res.send(await controller.cancelByProgram(req.params.token, req.body));
        })
    );
}
