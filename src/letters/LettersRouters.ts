import { withDraftCounts } from './incomingMails/FeedController';
import express, { Request, Response } from 'express';
import LettersController from './LettersController';
import { app } from '../index';
import ToolsGapi from '../setup/Sessions/ToolsGapi';
import TestDocTools, { documentId } from '../documentTemplates/test';
import ToolsDocs from '../tools/ToolsDocs';
import { docs_v1 } from 'googleapis';
import OurLetter from './OurLetter';
import IncomingLetter from './IncomingLetter';
import LetterValidator from './LetterValidator';
import resolveRouteLetterId from './resolveRouteLetterId';
import {
    assertNewLetterInScope,
    assertTargetCasesInScope,
    pinEditorForPersonAgent,
    pinProjectFromDb,
} from './letterWriteGuards';
import multer from 'multer';
import { utf8FileNames } from '../tools/uploadedNames';
import ProjectScopeGuard from '../persons/projectAssignments/ProjectScopeGuard';
import CorrespondenceController from './incomingMails/CorrespondenceController';

// Middleware do parsowania plików
const uploadLetters = multer({ storage: multer.memoryStorage(), fileFilter: utf8FileNames });

app.post('/contractsLetters', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        const ids = req.parsedBody.draftCountIds;
        if (ids !== undefined) {
            if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
                res.status(400).send({ errorMessage: 'Nieprawidłowa lista pism.' });
                return;
            }
            const rows = [...new Set<number>(ids)].map(id => ({ id }));
            res.send(await withDraftCounts(rows, req.session.userData, req.projectScope));
            return;
        }
        const orConditions = req.parsedBody.orConditions;
        const result = await LettersController.find(
            orConditions,
            'CONTRACT',
            req.session.userData,
            req.projectScope
        );
        res.send(await withDraftCounts(result, req.session.userData, req.projectScope));
    } catch (error) {
        next(error);
    }
});

app.post('/offersLetters', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        const orConditions = req.parsedBody.orConditions;
        const result = await LettersController.find(
            orConditions,
            'OFFER',
            req.session.userData
        );
        res.send(result);
    } catch (error) {
        next(error);
    }
});

app.post(
    '/letters/incoming-number-check',
    async (req: Request, res: Response, next) => {
        try {
            if (!req.session.userData)
                throw new Error('Użytkownik niezalogowany');
            const number = req.parsedBody?.number ?? req.body?.number;
            const contractId =
                req.parsedBody?.contractId ?? req.body?.contractId;
            if (!number && contractId) {
                await assertNewLetterInScope(
                    { _contract: { id: contractId } },
                    req.projectScope
                );
                res.send({
                    hasConflicts: false,
                    suggestedNumber:
                        await LettersController.previewIncomingNumber(contractId),
                    conflicts: [],
                });
                return;
            }
            res.send(
                await LettersController.checkIncomingNumber(
                    number,
                    req.projectScope, req.session.userData
                )
            );
        } catch (error) {
            next(error);
        }
    }
);

app.post(
    '/testLetter/:mode',
    async (req: express.Request, res: express.Response) => {
        let response;
        try {
            switch (req.params.mode) {
                case 'init':
                    response = await ToolsGapi.gapiReguestHandler(
                        req,
                        res,
                        TestDocTools.init,
                        null,
                        null
                    );
                    break;
                case 'reset':
                    response = await ToolsGapi.gapiReguestHandler(
                        req,
                        res,
                        TestDocTools.resetTags,
                        null,
                        null
                    );
                    break;
                case 'update':
                    response = await ToolsGapi.gapiReguestHandler(
                        req,
                        res,
                        TestDocTools.update,
                        null,
                        null
                    );
                    break;
            }
            res.send(response);
        } catch (error) {
            if (error instanceof Error) {
                const document: docs_v1.Schema$Document = (
                    await ToolsGapi.gapiReguestHandler(
                        req,
                        res,
                        ToolsDocs.getDocument,
                        documentId,
                        null
                    )
                ).data;
                let paragraphElements: docs_v1.Schema$StructuralElement[] = [];
                if (document.body?.content) {
                    const content = document.body.content;
                    paragraphElements =
                        ToolsDocs.getAllParagraphElementsFromDocument(content);
                }
                res.status(500).send({
                    message: error.message,
                    paragraphs: paragraphElements.map((element) => {
                        delete element.paragraph?.paragraphStyle;
                        return element.paragraph;
                    }),
                    namedRanges: document.namedRanges,
                });
            }
            console.error(error);
        }
    }
);

app.post(
    '/letterReact',
    uploadLetters.array('file') as any,
    async (req: Request, res: Response, next) => {
        try {
            if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

            // Przy multipart/form-data, parsedBody może być pusty - parsuj req.body ręcznie
            let initParamsFromClient = req.parsedBody;
            if (!initParamsFromClient || Object.keys(initParamsFromClient).length === 0) {
                initParamsFromClient = {};
                for (const key in req.body) {
                    try {
                        initParamsFromClient[key] = JSON.parse(req.body[key]);
                    } catch {
                        initParamsFromClient[key] = req.body[key];
                    }
                }
            }

            await assertNewLetterInScope(
                initParamsFromClient,
                req.projectScope,
            );
            await CorrespondenceController.assertMailLinkAllowed(
                req.session.userData,
                initParamsFromClient.incomingMailId,
                undefined, initParamsFromClient.isOur !== false,
            );
            await pinProjectFromDb(
                initParamsFromClient._project,
                req.projectScope,
            );
            pinEditorForPersonAgent(initParamsFromClient, req.session.userData);

            if (initParamsFromClient.isOur === false) {
                await LettersController.prepareIncomingNumber(
                    initParamsFromClient
                );
            }

            const item = LettersController.createProperLetter(initParamsFromClient);

            // Konwersja req.files do File[]
            const files = Array.isArray(req.files) ? req.files : [];

            // Użyj odpowiedniej metody z LettersController w zależności od typu Letter
            if (item instanceof OurLetter) {
                await LettersController.addNewOurLetter(
                    item,
                    files,
                    req.session.userData
                );
            } else if (item instanceof IncomingLetter) {
                await LettersController.addNewIncomingLetter(
                    item,
                    files,
                    req.session.userData
                );
            } else {
                throw new Error('Unknown letter type');
            }

            res.send(await LettersController.responseFor(item, req.session.userData));
        } catch (error: any) {
            if (error?.code === 'ER_DUP_ENTRY' && /Unique Number/i.test(error.message))
                return void res.status(409).send({ errorMessage: 'Numer zajęty.' });
            next(error);
        }
    }
);

app.put(
    '/letter/:id',
    uploadLetters.array('file') as any,
    async (req: Request, res: Response, next) => {
        try {
            if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

            await ProjectScopeGuard.assertLetterInScope(
                Number(req.params.id),
                req.projectScope,
            );

            // Przy multipart/form-data, parsedBody może być pusty - parsuj req.body ręcznie
            let initParamsFromClient = req.parsedBody;
            if (!initParamsFromClient || Object.keys(initParamsFromClient).length === 0) {
                initParamsFromClient = {};
                for (const key in req.body) {
                    try {
                        initParamsFromClient[key] = JSON.parse(req.body[key]);
                    } catch {
                        initParamsFromClient[key] = req.body[key];
                    }
                }
            }

            // Id z adresu jest rozstrzygający; niezgodność w ciele żądania to błąd,
            // nie cicha korekta.
            initParamsFromClient.id = resolveRouteLetterId(
                req.params.id,
                initParamsFromClient.id
            );
            await assertTargetCasesInScope(
                initParamsFromClient._cases,
                req.projectScope,
            );
            await CorrespondenceController.assertLetterMailLinkAllowed(
                req.session.userData,
                Number(initParamsFromClient.id),
                initParamsFromClient.incomingMailId,
            );
            await pinProjectFromDb(
                initParamsFromClient._project,
                req.projectScope,
            );
            pinEditorForPersonAgent(initParamsFromClient, req.session.userData);

            const _fieldsToUpdate = initParamsFromClient._fieldsToUpdate;

            // Konwersja req.files do File[]
            const files = Array.isArray(req.files) ? req.files : [];

            const item = LettersController.createProperLetter(initParamsFromClient);

            // Użyj LettersController.editLetter z nowym API (withAuth)
            await LettersController.editLetter(
                item,
                files,
                req.session.userData,
                _fieldsToUpdate
            );
            res.send(await LettersController.responseFor(item, req.session.userData));
        } catch (error: any) {
            if (error?.code === 'ER_DUP_ENTRY' && /Unique Number/i.test(error.message))
                return void res.status(409).send({ errorMessage: 'Numer zajęty.' });
            next(error);
        }
    }
);

app.put(
    '/appendLetterAttachments/:id',
    async (req: Request, res: Response, next) => {
        try {
            if (!req.session.userData)
                throw new Error('Użytkownik niezalogowany');
            await ProjectScopeGuard.assertLetterInScope(
                Number(req.params.id),
                req.projectScope,
            );
            // Id z adresu jest rozstrzygający; niezgodność w ciele żądania to błąd,
            // nie cicha korekta.
            req.parsedBody.id = resolveRouteLetterId(
                req.params.id,
                req.parsedBody.id,
            );
            const item = LettersController.createProperLetter(req.parsedBody);
            if (
                !req.parsedBody._blobEnviObjects ||
                !Array.isArray(req.parsedBody._blobEnviObjects)
            )
                throw new Error(`No blobs to upload for Letter ${item.number}`);

            await LettersController.appendAttachments(
                item,
                req.parsedBody._blobEnviObjects
            );

            res.send(await LettersController.responseFor(item, req.session.userData));
        } catch (error) {
            next(error);
        }
    }
);

app.put('/exportOurLetterToPDF', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        // Ta trasa nie ma id w adresie - jedyny dostępny cel jest w ciele żądania.
        await ProjectScopeGuard.assertLetterInScope(
            Number(req.body?.id),
            req.projectScope,
        );
        const item = LettersController.createProperLetter(req.body);
        if (!(item instanceof OurLetter))
            throw new Error('Nie można wyeksportować listu otrzymanego do PDF');
        await LettersController.exportToPDF(item);
        res.send(await LettersController.responseFor(item, req.session.userData));
    } catch (error) {
        next(error);
    }
});

app.put('/approveOurLetter/:id', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        await ProjectScopeGuard.assertLetterInScope(
            Number(req.params.id),
            req.projectScope,
        );
        // Id z adresu jest rozstrzygający; niezgodność w ciele żądania to błąd,
        // nie cicha korekta.
        req.body.id = resolveRouteLetterId(req.params.id, req.body.id);
        const item = LettersController.createProperLetter(req.body);
        if (!(item instanceof OurLetter))
            throw new Error('Błąd przy zatwierdzaniu pisma');
        await LettersController.approveLetter(item, req.session.userData);
        res.send(await LettersController.responseFor(item, req.session.userData));
    } catch (error) {
        next(error);
    }
});

//autoApproveOurLetter
app.get('/autoApproveOurLetters', async (req: Request, res: Response, next) => {
    try {
        await LettersController.autoApprove();
        res.send('All our letters approved');
    } catch (error) {
        next(error);
    }
});

app.delete('/letter/:id', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        await ProjectScopeGuard.assertLetterInScope(
            Number(req.params.id),
            req.projectScope,
        );
        // Id z adresu jest rozstrzygający. Ta trasa kasuje pismo razem z jego folderem
        // na Dysku, a cel brała wyłącznie z ciała żądania — adres był dekoracją.
        req.body.id = resolveRouteLetterId(req.params.id, req.body.id);
        const item = await LettersController.deleteFromDto(req.body, undefined, req.session.userData);

        res.send(await LettersController.responseFor(item, req.session.userData));
    } catch (error) {
        next(error);
    }
});

const upload = multer({ storage: multer.memoryStorage(), fileFilter: utf8FileNames });

app.post(
  '/letters/analyze',
  ((req: Request, res: Response, next: any) => {
    // console.log('--- Incoming /letters/analyze ---');
    // console.log('headers:', req.headers);
    // console.log('content-length:', req.headers['content-length']);
    // console.log('socket bytesRead before:', req.socket.bytesRead);
    // req.on('aborted', () => console.log('req aborted. socket.bytesRead=', req.socket.bytesRead));
    // req.on('close', () => console.log('req close. socket.bytesRead=', req.socket.bytesRead));
    next();
  }) as any,
  upload.single('file') as any,
  async (req: Request, res: Response, next: any) => {
    try {
      //console.log('After multer, file present?:', !!req.file, 'bytesRead after multer:', req.socket.bytesRead);
      if (!req.file) throw new Error("Nie załączono pliku do analizy.");
      const analysisResult = await LettersController.analyzeDocument(req.file, req.session.userData?.enviId);
      res.send(analysisResult);
    } catch (error) {
      next(error);
    }
  }
);
