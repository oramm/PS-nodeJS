import { NextFunction, Request, Response } from 'express';
import { app } from '../../index';
import LetterFilesController from './LetterFilesController';

const controller = new LetterFilesController();
const route =
    (run: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response, next: NextFunction) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            res.send(await run(req, res));
        } catch (error) {
            next(error);
        }
    };
const user = (req: Request) => {
    if (!req.session.userData)
        throw Object.assign(new Error('Użytkownik niezalogowany'), {
            status: 401,
        });
    return req.session.userData;
};

/** Wszystkie pliki pisma do czytania, także przychodzącego i podpisane. Lista do podpisu to osobna trasa `signableFiles`. */
app.get(
    '/letter/:id/files',
    route((req) => controller.list(user(req), req.projectScope, req.params.id)),
);

app.get(
    '/letter/:id/files/:gdFileId/content',
    route(async (req, res) => {
        const { name, contentType, bytes } = await controller.content(
            user(req),
            req.projectScope,
            req.params.id,
            req.params.gdFileId,
        );
        res.setHeader('Content-Type', contentType);
        res.setHeader(
            'Content-Disposition',
            `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return bytes;
    }),
);

app.get(
    '/letter/:id/comments',
    route((req) =>
        controller.comments(user(req), req.projectScope, req.params.id),
    ),
);
