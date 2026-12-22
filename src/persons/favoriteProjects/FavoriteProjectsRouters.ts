import { NextFunction, Request, Response } from 'express';
import { app } from '../../index';
import { ForbiddenError } from '../projectAssignments/ProjectScopeGuard';
import FavoriteProjectRepository from './FavoriteProjectRepository';

/** Osobę bierzemy wyłącznie z sesji: nikt nie czyta ani nie zmienia cudzych ulubionych. */
const personOf = (req: Request): number => {
    const id = req.session?.userData?.enviId;
    if (!id) throw new ForbiddenError();
    return id;
};

/** Każda trasa oddaje aktualną listę ulubionych zalogowanej osoby, w kolejności dodania. */
const answer = (change?: (req: Request, personId: number) => Promise<void>) =>
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const personId = personOf(req);
            await change?.(req, personId);
            res.send(await FavoriteProjectRepository.find(personId, req.projectScope));
        } catch (error) {
            next(error);
        }
    };

app.get('/v2/favorite-projects', answer());
app.put('/v2/favorite-projects/:projectOurId', answer((req, personId) =>
    FavoriteProjectRepository.add(personId, req.params.projectOurId, req.projectScope)));
app.delete('/v2/favorite-projects/:projectOurId', answer((req, personId) =>
    FavoriteProjectRepository.remove(personId, req.params.projectOurId)));
