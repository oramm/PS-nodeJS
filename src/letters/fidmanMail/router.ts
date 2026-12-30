import express, { ErrorRequestHandler } from 'express';
import { pipeline } from 'stream/promises';
import { fidmanAuth } from '../fidmanAuth';
import Controller from './FidmanMailController';
import Validator from './FidmanMailValidator';
import { DispatchError } from '../mailDispatches/dispatchRules';
import { CorrespondenceError } from '../incomingMails/CorrespondenceController';

// Oba limity są lokalne dla procesu. Jedno żądanie zajmuje tylko jedno miejsce,
// także przy odświeżaniu wspólnej skrzynki. Oczekujący nie pobierają połączenia SQL.
function slots(available: number) {
    const queue = new Set<() => void>();
    function release() {
        const [next] = queue;
        if (next) next();
        else available++;
    }
    return async () => {
        if (available > 0) {
            available--;
            return release;
        }
        if (queue.size >= 48) return null;
        return new Promise<typeof release | null>((resolve) => {
            const enter = () => {
                clearTimeout(timer);
                queue.delete(enter);
                resolve(release);
            };
            const timer = setTimeout(() => {
                queue.delete(enter);
                resolve(null);
            }, 3000);
            queue.add(enter);
        });
    };
}

const regular = slots(4);
const transfers = slots(2);
const slow = new Set(['refresh', 'attachment', 'draft/file', 'draft/files', 'draft/upload', 'draft/create', 'draft/save', 'draft/send']);

export const fidmanMail = express.Router({ strict: true, caseSensitive: true });
fidmanMail.use(fidmanAuth('FIDMAN_MAIL_TOKEN'));
for (const op of Validator.routes) {
    const limit = op === 'draft/upload' ? '34mb' : op === 'draft/save' ? '17mb' : '8kb';
    const acquire = slow.has(op) ? transfers : regular;
    const parse = express.json({ limit, inflate: false });
    fidmanMail.post('/' + op, async (req, res, next) => {
        const release = await acquire();
        if (!release) return void res.status(503).json({ error: 'UNAVAILABLE' });
        try {
            if (res.destroyed) return;
            // Limit przed zbuforowaniem pliku. Błąd parsera obsługuje wspólny handler 400/413.
            const error = await new Promise<unknown>((done) => parse(req, res, done));
            if (error) return next(error);
            if (res.destroyed) return;
            if (!req.is('application/json') || !Validator.valid(op, req.body))
                return void res.status(400).json({ error: 'INVALID' });
            const result = await Controller.execute(op, req.body);
            if (!('content' in result)) return void res.json(result);
            try {
                res.set('X-Content-Type-Options', 'nosniff');
                res.set('X-Inline', result.inline ? '1' : '0');
                res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(result.filename));
                res.set('Content-Type', result.inline ? result.contentType : 'application/octet-stream');
                if (Buffer.isBuffer(result.content)) res.end(result.content);
                else await pipeline(result.content, res);
            } finally {
                if ('close' in result) await result.close();
            }
        } catch (e) {
            if (res.headersSent) return res.destroy();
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
