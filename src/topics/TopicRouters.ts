import { canReadConfidential } from '../mailboxes/mailboxAccessPolicy';
import { NextFunction, Request, Response } from 'express';
import { app } from '../index';
import MailboxController from '../mailboxes/MailboxController';
import { AGENT_SYSTEM_EMAIL } from '../setup/Sessions/agentSystemIdentity';
import TopicController, { Actor } from './TopicController';
import PlanningRepository from './PlanningRepository';
import { topicMeetings } from './topicMeetings';
import { TopicError } from './topicTypes';
import { id } from './TopicValidator';

/** Osobę i to, czy pisze agent, bierzemy wyłącznie z sesji. */
function actorOf(req: Request): Actor {
    const user = req.session?.userData;
    if (!user?.enviId || !canReadConfidential(user.systemRoleName)) throw new TopicError(403, 'Brak uprawnień do tego zasobu.');
    return { personId: user.enviId, isByAgent: user.isPersonAgent === true || user.systemEmail === AGENT_SYSTEM_EMAIL };
}

export const route = (run: (req: Request, actor: Actor, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response, next: NextFunction) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            res.send(await run(req, actorOf(req), res));
        } catch (error) {
            // Błędy użytkownika niosą dodatek dla ekranu i agenta; reszta idzie do wspólnej obsługi.
            if (error instanceof TopicError) res.status(error.status).send({ errorMessage: error.message, ...error.extra });
            else next(error);
        }
    };

app.get('/v2/topics/board', route((req) => TopicController.board(req.query)));
app.get('/v2/planning', route(() => PlanningRepository.load()));
app.put('/v2/planning', route((req, actor) => TopicController.review(actor, req.body)));
app.get('/v2/topics/:id', route((req) => TopicController.details(id(req.params.id))));
app.get('/v2/topics/:id/meetings', route((req) => topicMeetings(id(req.params.id))));
app.post('/v2/topics', route((req, actor) => TopicController.createTopic(actor, req.body)));
app.put('/v2/topics/:id', route((req, actor) => TopicController.updateTopic(actor, id(req.params.id), req.body)));
app.put('/v2/topics/:id/items', route((req, actor) => TopicController.setItem(actor, id(req.params.id), req.body, () => MailboxController.readableMailboxIds(req.session.userData))));
app.post('/v2/topics/:id/close', route((req, actor) => TopicController.closeTopic(actor, id(req.params.id), req.body)));
app.post('/v2/topics/:id/reopen', route((req, actor) => TopicController.reopenTopic(actor, id(req.params.id), req.body)));
app.post('/v2/topic-steps', route((req, actor) => TopicController.createStep(actor, req.body)));
app.put('/v2/topic-steps/:id', route((req, actor) => TopicController.updateStep(actor, id(req.params.id), req.body)));
