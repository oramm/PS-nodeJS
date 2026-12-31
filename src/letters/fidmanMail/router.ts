import express, { ErrorRequestHandler } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { fidmanAuth } from '../fidmanAuth';
import Controller from './FidmanMailController';
import Validator from './FidmanMailValidator';
import { DispatchError } from '../mailDispatches/dispatchRules';
import { CorrespondenceError } from '../incomingMails/CorrespondenceController';
import { slots } from './slots';

// Do trzech operacji (w tym kontrole dostępu przed refresh), dwóch transferów
// i dwóch wspólnych synchronizacji. Domyślna pula PS ma osiem połączeń.
// Zapisy mogą czekać na blokadę tej samej skrzynki. Zostaw przynajmniej jedno miejsce dla odczytu.
const regular = slots(3, 2);
const writes = new Set(['read', 'assign', 'draft/remove', 'draft/save', 'draft/send', 'draft/create']);
// Miniatury zostawiają jedno miejsce na pobranie lub wgranie pliku przez użytkownika.
const transfers = slots(2, 1);
const files = new Set(['attachment', 'draft/file', 'draft/files', 'draft/upload']);

export const fidmanMail = express.Router({ strict: true, caseSensitive: true });
fidmanMail.use(fidmanAuth('FIDMAN_MAIL_TOKEN'));
for (const op of Validator.routes) {
    const limit = op === 'draft/upload' ? '34mb' : op === 'draft/save' ? '17mb' : '8kb';
    const acquire = files.has(op) ? transfers : regular;
    const parse = express.json({ limit, inflate: false });
    fidmanMail.post('/' + op, async (req, res, next) => {
        const client = new AbortController();
        res.once('close', () => client.abort());
        const thumbnail = (op === 'attachment' || op === 'draft/file') && req.get('X-Mail-Thumb') === '1';
        const release = await acquire(writes.has(op) || thumbnail, client.signal);
        if (!release && client.signal.aborted) return;
        if (!release) return void res.status(503).json({ error: 'UNAVAILABLE' });
        try {
            if (res.destroyed) return;
            // Limit przed zbuforowaniem pliku. Błąd parsera obsługuje wspólny handler 400/413.
            const error = await new Promise<unknown>((done) => parse(req, res, done));
            if (error) return next(error);
            if (res.destroyed) return;
            if (!req.is('application/json') || !Validator.valid(op, req.body))
                return void res.status(400).json({ error: 'INVALID' });
            const result = await Controller.execute(op, req.body, release, client.signal);
            if (!('content' in result)) return void res.json(result);
            try {
                if (res.destroyed) return;
                // Brak postępu na gnieździe, nie całkowity czas pobierania.
                res.setTimeout(30_000, () => res.destroy());
                res.once('close', release);
                res.set('X-Content-Type-Options', 'nosniff');
                res.set('X-Inline', result.inline ? '1' : '0');
                res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(result.filename));
                res.set('Content-Type', result.inline ? result.contentType : 'application/octet-stream');
                const source = Buffer.isBuffer(result.content) ? Readable.from([result.content]) : result.content;
                await pipeline(source, res);
            } finally {
                release();
                if ('close' in result) await result.close();
            }
        } catch (e) {
            if (res.destroyed || res.headersSent) return res.destroy();
            const known = e instanceof DispatchError || e instanceof CorrespondenceError;
            const status = known ? e.status : 503;
            const error =
                status === 404
                    ? known && e.message === 'NO_MAILBOX'
                        ? 'NO_MAILBOX'
                        : 'NOT_FOUND'
                    : status === 403
                      ? 'FORBIDDEN'
                      : status === 409
                        ? 'CONFLICT'
                        : status === 400
                          ? 'INVALID'
                          : 'UNAVAILABLE';
            res.status(status).json({ error });
        } finally {
            release();
        }
    });
}
fidmanMail.use((_req, res) => {
    res.status(404).end();
});
const invalid: ErrorRequestHandler = (e, _req, res, _next) => {
    res.status(e.status === 413 ? 413 : 400).json({ error: 'INVALID' });
};
fidmanMail.use(invalid);
