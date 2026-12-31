import { salesInvoiceAccess } from './salesInvoiceScope';
import InvoicesController from './InvoicesController';
import { KsefController } from './KSeF';
import { app } from '../index';
import { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { utf8FileNames } from '../tools/uploadedNames';

// Middleware do parsowania plików
const upload = multer({ storage: multer.memoryStorage(), fileFilter: utf8FileNames });
const uploadSingleFile = upload.single('file') as unknown as RequestHandler;

app.post('/invoices', salesInvoiceAccess('list'), async (req: Request, res: Response, next) => {
    try {
        const orConditions = req.parsedBody.orConditions;
        const result = await InvoicesController.find(orConditions, true, req.salesInvoiceScope);
        res.send(result);
    } catch (error) {
        next(error);
    }
});

app.post('/invoice/nextNumber', async (req: Request, res: Response, next) => {
    try {
        const rawYear = req.parsedBody?.year ?? req.body?.year;
        const parsedYear =
            rawYear === undefined || rawYear === null || rawYear === ''
                ? undefined
                : Number(rawYear);

        if (
            parsedYear !== undefined &&
            (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 9999)
        ) {
            return res.status(400).json({ error: 'Nieprawidłowy rok' });
        }

        const number = await InvoicesController.getNextIndexedNumber(parsedYear);
        res.json({ number });
    } catch (error) {
        next(error);
    }
});

app.post('/invoice', salesInvoiceAccess('newInvoice'), async (req: Request, res: Response, next) => {
    try {
        const item = await InvoicesController.add(req.body);
        res.send(item);
    } catch (error) {
        next(error);
    }
});

app.post('/invoiceSeries/preview', salesInvoiceAccess('series'), async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) return res.status(401).json({ error: 'Użytkownik niezalogowany' });
        res.json(await InvoicesController.previewSeries(req.body));
    } catch (error) {
        next(error);
    }
});

app.post('/invoiceSeries', salesInvoiceAccess('series'), async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) return res.status(401).json({ error: 'Użytkownik niezalogowany' });
        res.json(await InvoicesController.createSeries(req.body, req.session.userData));
    } catch (error) {
        next(error);
    }
});

app.post('/copyInvoice', salesInvoiceAccess('copyInvoice'), async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

        const copy = await InvoicesController.copy(
            req.body,
            req.session.userData
        );
        res.send(copy);
    } catch (error) {
        next(error);
    }
});

app.put('/invoice/:id', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        //nie ma validacji przy edycji bo jest zbędna - jest w edycji pozycji
        const fieldsToUpdate = req.parsedBody._fieldsToUpdate;

        // ✅ PRZYWRÓCONA logika warunkowa - auth tylko gdy trzeba usunąć plik GD
        if (
            req.body.gdId &&
            req.body.status?.match(/Na później|Do zrobienia/i)
        ) {
            const item = await InvoicesController.edit(
                req.parsedBody,
                fieldsToUpdate,
                'FETCH_TOKEN'
            );
            res.send(item);
        } else {
            const item = await InvoicesController.edit(
                req.parsedBody,
                fieldsToUpdate
            );
            res.send(item);
        }
    } catch (error) {
        next(error);
    }
});

app.put(
    '/setAsToMakeInvoice/:id',
    salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
        try {
            const item = await InvoicesController.updateStatus(
                req.parsedBody,
                'Do zrobienia',
                req.session.userData
            );
            res.send(item);
        } catch (error) {
            next(error);
        }
    }
);

app.put(
    '/issueInvoice/:id',
    upload.single('file') as any,
    salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
        try {
            const invoiceFile = req.file;

            // Przy multipart/form-data, parsedBody może być pusty - parsuj req.body ręcznie
            let itemFromClient = req.parsedBody;
            if (!itemFromClient || Object.keys(itemFromClient).length === 0) {
                itemFromClient = {};
                for (const key in req.body) {
                    try {
                        itemFromClient[key] = JSON.parse(req.body[key]);
                    } catch {
                        itemFromClient[key] = req.body[key];
                    }
                }
            }
            
            // Upewnij się że id jest ustawione (z URL jeśli brakuje w body)
            if (!itemFromClient.id && req.params.id) {
                itemFromClient.id = parseInt(req.params.id, 10);
            }

            const item = await InvoicesController.issue(
                itemFromClient,
                invoiceFile,
                'FETCH_TOKEN'
            );
            res.send(item);
        } catch (error) {
            next(error);
        }
    }
);

app.put('/setAsSentInvoice/:id', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const item = await InvoicesController.updateStatus(
            req.parsedBody,
            'Wysłana'
        );
        res.send(item);
    } catch (error) {
        next(error);
    }
});

app.put('/setAsPaidInvoice/:id', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const item = await InvoicesController.markAsPaid(Number(req.params.id));
        res.send(item);
    } catch (error) {
        next(error);
    }
});

app.delete('/invoice/:id', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const result = await InvoicesController.delete(req.body, 'FETCH_TOKEN');
        res.send(result);
    } catch (error) {
        next(error);
    }
});

app.patch('/invoices/:id/payment', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });

        const { paymentStatus, paidAmount, paymentDate } = req.body;
        if (!paymentStatus) return res.status(400).json({ error: 'paymentStatus jest wymagany' });

        const result = await InvoicesController.updatePayment(id, {
            paymentStatus,
            paidAmount: paidAmount !== undefined ? Number(paidAmount) : undefined,
            paymentDate,
        });
        res.json(result);
    } catch (error: any) {
        if (error.message?.startsWith('Faktura')) {
            return res.status(404).json({ error: error.message });
        }
        next(error);
    }
});

// ==================== KSeF API ====================

/**
 * POST /invoice/:id/ksef/send
 * Wysyła fakturę do KSeF
 * 
 * Response: { invoiceId, referenceNumber, status, message }
 */
app.post('/invoice/:id/ksef/send', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const result = await KsefController.submitInvoiceById(
            invoiceId,
            req.session.userData
        );
        res.json(result);
    } catch (error: any) {
        console.error('[KSeF] Błąd wysyłki faktury:', error.message);
        if (error.validationErrors) {
            return res.status(400).json({ 
                error: 'Walidacja nie powiodła się', 
                details: error.validationErrors 
            });
        }
        next(error);
    }
});

// ==================== CORRECTION INVOICE ====================

/**
 * POST /invoice/:id/correction
 * Tworzy fakturę korygującą (w bazie danych)
 * 
 * Body: { 
 *   correctionType: 'zero' | 'custom',    // WYMAGANE - typ korekty
 *   correctionReason: string,             // WYMAGANE - przyczyna korekty
 *   issueDate?: string,                   // OPCJONALNE - data sprzedaży korekty (YYYY-MM-DD), domyślnie jak w oryginalnej
 *   sentDate?: string,                    // OPCJONALNE - data wysłania korekty (YYYY-MM-DD), domyślnie dziś
 *   customItems?: Array<{                 // OPCJONALNE - tylko dla typu 'custom'
 *     description: string,
 *     quantity: number,
 *     unitPrice: number,                  // Ujemne = korekta in minus
 *     vatTax: number
 *   }>
 * }
 * Response: { correctionInvoice, message }
 */
app.post('/invoice/:id/correction', uploadSingleFile, salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const originalInvoiceId = parseInt(req.params.id, 10);
        if (isNaN(originalInvoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const { correctionType, correctionReason, issueDate, sentDate } = req.body;
        
        // Parsuj customItems - może być stringiem JSON (z FormData) lub obiektem
        let customItems = req.body.customItems;
        if (typeof customItems === 'string' && customItems.trim()) {
            try {
                customItems = JSON.parse(customItems);
            } catch (e) {
                return res.status(400).json({ error: 'Nieprawidłowy format customItems (JSON)' });
            }
        }
        
        // Obsługa pliku załącznika (multipart/form-data przez multer)
        const invoiceFile = req.file;
        
        if (!correctionType || !['zero', 'custom'].includes(correctionType)) {
            return res.status(400).json({ 
                error: 'Nieprawidłowy typ korekty. Dozwolone wartości: "zero", "custom"' 
            });
        }
        
        if (!correctionReason) {
            return res.status(400).json({ error: 'Brak przyczyny korekty (correctionReason)' });
        }

        if (issueDate && !/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) {
            return res.status(400).json({ error: 'Nieprawidłowy format issueDate (wymagany YYYY-MM-DD)' });
        }

        if (sentDate && !/^\d{4}-\d{2}-\d{2}$/.test(sentDate)) {
            return res.status(400).json({ error: 'Nieprawidłowy format sentDate (wymagany YYYY-MM-DD)' });
        }
        
        // Walidacja customItems tylko dla typu 'custom'
        const parsedCustomItems = Array.isArray(customItems) ? customItems : undefined;
        if (correctionType === 'custom' && (!parsedCustomItems || parsedCustomItems.length === 0)) {
            return res.status(400).json({ 
                error: 'Dla typu "custom" wymagane są pozycje korekty (customItems)' 
            });
        }
        
        if (!req.session.userData) {
            return res.status(401).json({ error: 'Brak danych użytkownika w sesji' });
        }
        
        const correctionInvoice = await InvoicesController.createCorrectionInvoice(
            originalInvoiceId,
            correctionType,
            correctionReason,
            req.session.userData,
            parsedCustomItems,
            invoiceFile,
            {
                issueDate,
                sentDate,
            }
        );
        
        // Upewnij się, że id jest ustawione przed zwróceniem odpowiedzi
        if (!correctionInvoice.id) {
            console.error('[Correction] BŁĄD: Korekta nie ma ID po utworzeniu!', correctionInvoice);
            return res.status(500).json({ error: 'Błąd wewnętrzny: korekta nie otrzymała ID' });
        }
        
        console.log(`[Correction] Zwracam korektę id=${correctionInvoice.id}, number=${correctionInvoice.number}`);
        
        res.json({ 
            correctionInvoice,
            message: `Faktura korygująca ${correctionInvoice.id} została utworzona. ` +
                     `Użyj POST /invoice/${correctionInvoice.id}/ksef/correction aby wysłać do KSeF.`
        });
    } catch (error: any) {
        console.error('[Correction] Błąd tworzenia korekty:', error.message);
        next(error);
    }
});

/**
 * POST /invoice/:id/ksef/correction
 * Wysyła fakturę korygującą do KSeF (schemat FA(3))
 * 
 * Body: { 
 *   originalKsefNumber: string,           // WYMAGANE - numer KSeF oryginalnej faktury
 *   originalInvoiceNumber?: string,       // opcjonalne - numer wewnętrzny oryginalnej faktury
 *   originalIssueDate?: string,           // opcjonalne - data wystawienia oryginalnej (YYYY-MM-DD)
 *   correctionReason?: string,            // opcjonalne - przyczyna korekty (domyślnie: "Korekta faktury")
 *   correctionType?: 1 | 2 | 3            // opcjonalne - typ korekty: 1=data oryg., 2=data korekty, 3=inna
 * }
 * Response: { invoiceId, referenceNumber, status, originalKsefNumber, message }
 */
app.post('/invoice/:id/ksef/correction', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const { 
            originalKsefNumber, 
            originalInvoiceNumber, 
            originalIssueDate, 
            correctionReason, 
            correctionType 
        } = req.body;
        
        if (!originalKsefNumber) {
            return res.status(400).json({ error: 'Brak originalKsefNumber w body' });
        }
        
        let parsedCorrectionType: 1 | 2 | 3 | undefined;
        if (
            correctionType !== undefined &&
            correctionType !== null &&
            correctionType !== ''
        ) {
            const numericCorrectionType = Number(correctionType);
            if (![1, 2, 3].includes(numericCorrectionType)) {
                return res.status(400).json({
                    error: 'Nieprawidłowy correctionType. Dozwolone wartości: 1, 2, 3',
                });
            }
            parsedCorrectionType = numericCorrectionType as 1 | 2 | 3;
        }

        const result = await KsefController.submitCorrectionById(
            invoiceId,
            originalKsefNumber,
            {
                originalInvoiceNumber,
                originalIssueDate,
                correctionReason,
                correctionType: parsedCorrectionType,
            },
            req.session.userData
        );
        res.json(result);
    } catch (error: any) {
        console.error('[KSeF] Błąd wysyłki korekty:', error.message);
        if (error.validationErrors) {
            return res.status(400).json({ 
                error: 'Walidacja nie powiodła się', 
                details: error.validationErrors 
            });
        }
        next(error);
    }
});

/**
 * GET /invoice/:id/ksef/status
 * Sprawdza status faktury w KSeF
 * 
 * Response: { invoiceId, referenceNumber, ksefNumber, status, ... }
 */
app.get('/invoice/:id/ksef/status', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const result = await KsefController.checkStatusByInvoiceId(invoiceId);
        res.json(result);
    } catch (error: any) {
        console.error('[KSeF] Błąd sprawdzania statusu:', error.message);
        next(error);
    }
});

/**
 * GET /invoice/:id/ksef/upo
 * Pobiera UPO (Urzędowe Poświadczenie Odbioru)
 * 
 */
app.get('/invoice/:id/ksef/upo', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const upoBuffer = await KsefController.downloadUpoByInvoiceId(invoiceId);
        
        res.setHeader('Content-Type', 'application/xml');
        res.setHeader('Content-Disposition', `inline; filename="UPO_faktura_${invoiceId}.xml"`);
        res.send(upoBuffer);
    } catch (error: any) {
        console.error('[KSeF] Błąd pobierania UPO:', error.message);
        next(error);
    }
});

/**
 * GET /invoice/:id/ksef/xml
 * Pobiera XML faktury z KSeF
 * 
 * Response: XML faktury
 */
app.get('/invoice/:id/ksef/xml', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }
        
        const xml = await KsefController.getInvoiceXmlByInvoiceId(invoiceId);
        
        res.setHeader('Content-Type', 'application/xml');
        res.send(xml);
    } catch (error: any) {
        console.error('[KSeF] Błąd pobierania XML:', error.message);
        next(error);
    }
});

/**
 * GET /invoice/:id/ksef/xml-preview
 * Generuje XML KSeF na podstawie bieżących danych faktury (bez wysyłki do KSeF)
 */
app.get('/invoice/:id/ksef/xml-preview', salesInvoiceAccess('invoice'), async (req: Request, res: Response, next) => {
    try {
        const invoiceId = parseInt(req.params.id, 10);
        if (isNaN(invoiceId)) {
            return res.status(400).json({ error: 'Nieprawidłowe ID faktury' });
        }

        const rawCorrectionType = req.query.correctionType;
        let correctionType: 1 | 2 | 3 | undefined;
        if (rawCorrectionType !== undefined) {
            const parsed = Number(rawCorrectionType);
            if (![1, 2, 3].includes(parsed)) {
                return res.status(400).json({
                    error: 'Nieprawidłowy correctionType. Dozwolone wartości: 1, 2, 3',
                });
            }
            correctionType = parsed as 1 | 2 | 3;
        }

        const xml = await KsefController.generatePreviewXmlByInvoiceId(
            invoiceId,
            correctionType,
        );
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            `inline; filename="invoice_${invoiceId}_preview.xml"`,
        );
        res.send(xml);
    } catch (error: any) {
        console.error('[KSeF] Błąd generowania XML podglądu:', error.message);
        if (error.validationErrors) {
            return res.status(400).json({
                error: 'Walidacja nie powiodła się',
                details: error.validationErrors,
            });
        }
        next(error);
    }
});
