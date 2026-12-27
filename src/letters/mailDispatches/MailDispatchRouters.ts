import { Request, Response } from 'express';
import { app } from '../../index';
import Controller, { Actor } from './MailDispatchController';
import { DispatchError } from './dispatchRules';
import DeliveryController from './DeliveryController';
import { sendCompressed } from '../../tools/sendCompressed';

const delivery = new DeliveryController();
const actor = (req: Request): Actor => {
    if (!req.session?.userData) throw new DispatchError('Wymagane logowanie.', 401);
    return { user: req.session.userData, scope: req.projectScope };
};
const route = (run: (req: Request, res: Response) => Promise<unknown>, status = 200) =>
    async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const data = await run(req, res);
            if (!res.headersSent) res.status(status).send(data);
        }
        catch (err) {
            if (err instanceof DispatchError) res.status(err.status).send({ errorMessage: err.message });
            else {
                console.error('[MailDispatch]', Number(req.params.id) || null, 'ERROR');
                res.status(500).send({ errorMessage: 'Nie udało się obsłużyć zlecenia.' });
            }
        }
    };
app.get('/mailDispatchBoxes', route(req => Controller.shared.senders(actor(req))));
app.get('/mailDispatchAddresses', route(async (req, res) => { await sendCompressed(req, res, await Controller.shared.addresses(actor(req))); }));
app.post('/mailDispatches', route(req => Controller.shared.list(actor(req), req.body)));
app.post('/mailDispatch', route(req => Controller.shared.createDraft(actor(req), req.body)));
app.get('/mailDispatches/:id', route(req => delivery.details(actor(req), req.params.id)));
app.put('/mailDispatches/:id', route(req => Controller.shared.save(actor(req), req.params.id, req.body)));
app.delete('/mailDispatches/:id', route(req => Controller.shared.remove(actor(req), req.params.id, req.query.version)));
app.get('/mailDispatches/:id/files', route(req => Controller.shared.files(actor(req), req.params.id)));
app.get('/mailDispatches/:id/attachments/:index/content', route(async (req, res) => {
    const file = await Controller.shared.preview(actor(req), req.params.id, req.params.index, req.query.version);
    if (req.query.preview === '1' && !file.inline) throw new DispatchError('Brak bezpiecznego podglądu.', 415);
    res.attachment(file.filename);
    if (file.inline && req.query.download !== '1') res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(file.inline ? file.contentType : 'application/octet-stream');
    return file.content;
}));
app.post('/mailDispatches/:id/restore', route(req => Controller.shared.restore(actor(req), req.params.id, req.body?.version)));
app.post('/mailDispatches/:id/send', route(req => delivery.send(actor(req), req.params.id, req.body), 202));
app.post('/mailDispatches/:id/resolve', route(req => delivery.resolve(actor(req), req.params.id, req.body)));
app.post('/mailDispatches/:id/copy', route(req => delivery.retryCopy(actor(req), req.params.id), 202));
