import { correspondenceFeed, feedAccess, feedLetter, reviewLetter } from './FeedController';
import { Request, Response } from 'express';
import { app } from '../../index';
import IncomingMail from './IncomingMail';
import IncomingMailsController from './IncomingMailsController';
import MailScansController from './MailScansController';
import { pipeline } from 'stream/promises';
import { sendCompressed } from '../../tools/sendCompressed';
import CorrespondenceController from './CorrespondenceController';
import CorrespondenceValidator from './CorrespondenceValidator';
import { requireStaffRole } from '../../setup/Sessions/requireUserManagementRole';
import { decideContact, suggestContacts } from '../mailContacts/ContactSuggestions';

/**
 * Rejestruje kopertę (mail przychodzący) albo oddaje tę, która już jest.
 *
 * Odpowiedź `{ isNew: false }` to pominięcie, nie sukces: ten mail był już przerobiony.
 * Rejestrację pisma wolno puścić dalej tylko wtedy, gdy koperta nie ma jeszcze pisma
 * (`mail._lettersCount === 0`) — to ścieżka reklasyfikacji z G-PRZ-5.
 */
app.post('/incomingMail', requireStaffRole, async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

        const item = new IncomingMail(req.parsedBody);
        const result = await IncomingMailsController.register(
            item,
            req.session.userData
        );
        res.send(result);
    } catch (error) {
        next(error);
    }
});

/**
 * Znacznik ostatniego skanu skrzynki: do kiedy przeskanowano, kiedy i kto odpalił.
 *
 * Pusta odpowiedź (`scan: null`) znaczy „tej skrzynki jeszcze nikt nie skanował", a nie
 * „przeskanowano i nic nie było" — wtedy głębokość pierwszego okna podaje owner świadomie.
 */
app.get('/mailScan', requireStaffRole, async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

        const [scan] = await MailScansController.find([
            {
                account: String(req.query.account ?? ''),
                mailbox: String(req.query.mailbox ?? ''),
            },
        ]);
        res.send({ scan: scan ?? null });
    } catch (error) {
        next(error);
    }
});

/** Przesuwa znacznik — wolno wołać dopiero po zakończonym przebiegu, patrz MailScansController. */
app.post('/mailScan', requireStaffRole, async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');

        const scan = await MailScansController.advance(
            req.parsedBody,
            req.session.userData
        );
        res.send({ scan });
    } catch (error) {
        next(error);
    }
});

/**
 * Synchronizacja poczty projektów (POCZTA_PROJEKTU-2): token agenta (globalne agentTokenAuth) albo sesja.
 * Osoba synchronizuje tylko skrzynki, które wolno jej czytać. Odpowiedź z `remaining` > 0 znaczy,
 * że budżet czasu się skończył i można wywołać ponownie.
 */
app.post('/correspondence/sync', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        res.send(await CorrespondenceController.sync(req.session.userData, req.parsedBody));
    } catch (error) {
        next(error);
    }
});

/** Stan synchronizacji skrzynek widocznych na ekranie (bez synchronizowania), niezależnie od wyników listy. */
app.post('/correspondence/status', async (req: Request, res: Response, next) => {
    try {
        if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
        res.send(await CorrespondenceController.status(req.session.userData, req.parsedBody));
    } catch (error) {
        next(error);
    }
});

const messageId = (req: Request) => CorrespondenceValidator.positiveInt(req.params.id, 'id');
const user = (req: Request) => {
    if (!req.session.userData) throw new Error('Użytkownik niezalogowany');
    return req.session.userData;
};

app.get('/correspondenceFeed/access', async (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { res.send(await feedAccess(user(req), req.projectScope)); }
    catch (error) { next(error); }
});

app.get('/correspondenceFeed/letters/:id', async (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { res.send(await feedLetter(user(req), req.projectScope, req.params.id)); }
    catch (error) { next(error); }
});

app.put('/correspondenceMessages/:id/confidential', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.shared.setConfidential(user(req), messageId(req), req.parsedBody?.confidential ?? req.body?.confidential));
    } catch (error) { next(error); }
});

app.post('/correspondenceMessages/:id/hide', async (req: Request, res: Response, next) => {
    try { res.send(await CorrespondenceController.shared.setHidden(user(req), messageId(req), true)); }
    catch (error) { next(error); }
});

app.post('/correspondenceMessages/:id/restore', async (req: Request, res: Response, next) => {
    try { res.send(await CorrespondenceController.shared.setHidden(user(req), messageId(req), false)); }
    catch (error) { next(error); }
});

/** „Przejrzane”: zdejmuje pozycję z „Do przejrzenia” wszystkim; `unreview` cofa. */
for (const [action, reviewed] of [['review', true], ['unreview', false]] as const) {
    app.post(`/correspondenceMessages/:id/${action}`, async (req: Request, res: Response, next) => {
        try { res.send(await CorrespondenceController.shared.setReviewed(user(req), messageId(req), reviewed)); }
        catch (error) { next(error); }
    });
    app.post(`/correspondenceFeed/letters/:id/${action}`, async (req: Request, res: Response, next) => {
        try { res.send(await reviewLetter(user(req), req.projectScope, req.params.id, reviewed)); }
        catch (error) { next(error); }
    });
}

app.post('/correspondenceFeed', async (req: Request, res: Response, next) => {
    try {
        await sendCompressed(req, res, await correspondenceFeed(user(req), req.projectScope, req.is('application/json') ? req.body : req.parsedBody));
    } catch (error) {
        next(error);
    }
});

/** Lista wątków wybranego folderu (Odebrane, Wysłane, Wymagające reakcji) z kryteriami w `orConditions`. */
app.post('/correspondenceMessages', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.list(user(req), req.projectScope, req.parsedBody));
    } catch (error) {
        next(error);
    }
});

app.get('/correspondenceMessages/:id', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.thread(user(req), req.projectScope, messageId(req), req.query.mailboxId));
    } catch (error) {
        next(error);
    }
});

/** Osoby z maila, których nie ma w kontaktach; książkę kontaktów prowadzi pracownik. */
app.get('/correspondenceMessages/:id/contacts', requireStaffRole, async (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { res.send(await suggestContacts(user(req), messageId(req))); }
    catch (error) { next(error); }
});

app.put('/correspondenceContacts', requireStaffRole, async (req: Request, res: Response, next) => {
    try { res.send(await decideContact(user(req), req.parsedBody)); }
    catch (error) { next(error); }
});

/**
 * Załącznik strumieniem z serwera poczty (nic nie leży w bazie). PDF i obrazy wolno pokazać w przeglądarce
 * (`inline`) tylko gdy bajty zgadzają się z typem; reszta zawsze jako pobranie. Odpowiedź nigdy nie jest HTML-em.
 * `?preview=1` (podgląd w ekranie): plik niezgodny z PDF albo obrazem dostaje 415 zamiast treści.
 */
app.get('/correspondenceMessages/:id/attachments/:part', async (req: Request, res: Response, next) => {
    let stream: Awaited<ReturnType<typeof CorrespondenceController.openAttachment>> | undefined;
    try {
        stream = await CorrespondenceController.openAttachment(user(req), messageId(req), req.params.part, req.query.preview === '1');
        const download = req.query.download === '1';
        const ascii = stream.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
        res.setHeader('Content-Type', stream.contentType);
        res.setHeader('Content-Disposition', `${download || !stream.inline ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(stream.filename)}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.on('close', () => void stream?.close());
        await pipeline(stream.content, res);
    } catch (error) {
        if (res.headersSent) res.destroy();
        else next(error);
    } finally {
        await stream?.close();
    }
});

app.put('/correspondenceMessages/:id/case', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.setCase(user(req), req.projectScope, messageId(req), req.parsedBody));
    } catch (error) {
        next(error);
    }
});

app.put('/correspondenceMessages/:id/letter', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.setLetter(user(req), req.projectScope, messageId(req), req.parsedBody));
    } catch (error) {
        next(error);
    }
});

app.post('/correspondenceMessages/:id/confirmSent', async (req: Request, res: Response, next) => {
    try {
        res.send(await CorrespondenceController.confirmSent(user(req), req.projectScope, messageId(req), req.parsedBody));
    } catch (error) {
        next(error);
    }
});
