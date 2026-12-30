import express, { ErrorRequestHandler } from 'express';
import { pipeline } from 'stream/promises';
import { fidmanAuth } from '../fidmanAuth';
import Controller from './FidmanMailController';
import Validator from './FidmanMailValidator';
import { DispatchError } from '../mailDispatches/dispatchRules';
import { CorrespondenceError } from '../incomingMails/CorrespondenceController';

export const fidmanMail = express.Router({ strict: true, caseSensitive: true });
fidmanMail.use(fidmanAuth('FIDMAN_MAIL_TOKEN'));
for (const op of Validator.routes) {
    const limit = op === 'draft/upload' ? '34mb' : op === 'draft/save' ? '17mb' : '8kb';
    fidmanMail.post('/' + op, express.json({ limit, inflate: false }), async (req, res) => {
        if (!req.is('application/json') || !Validator.valid(op, req.body))
            return void res.status(400).json({ error: 'INVALID' });
        try {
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
