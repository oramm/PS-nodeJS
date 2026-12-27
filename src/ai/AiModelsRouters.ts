import { NextFunction, Request, Response } from 'express';
import { app } from '../index';
import { aiOverview, chooseModel } from './aiTasks';

// Rolę sprawdza bramka całego prefiksu /admin (adminPanelGuard).
app.get('/admin/ai-models', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        res.send(await aiOverview());
    } catch (error) {
        next(error);
    }
});

app.put('/admin/ai-models/:task', async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!(await chooseModel(req.params.task, req.body?.model, req.session.userData!.enviId)))
            return void res.status(400).send({ errorMessage: 'Nie ma takiej czynności albo modelu.' });
        res.send(await aiOverview());
    } catch (error) {
        next(error);
    }
});
