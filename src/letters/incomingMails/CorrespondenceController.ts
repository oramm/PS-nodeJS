import MailboxController from '../../mailboxes/MailboxController';
import { AGENT_SYSTEM_EMAIL } from '../../setup/Sessions/agentSystemIdentity';
import { UserData } from '../../types/sessionTypes';
import CorrespondenceValidator from './CorrespondenceValidator';
import MailSyncController from './MailSyncController';

/** Budżet synchronizacji z ekranu: limit żądania Heroku to 30 s. */
const SCREEN_SYNC_BUDGET_MS = 20_000;

export default class CorrespondenceController {
    /** Skrzynki, które wolno zsynchronizować: agent tokenem wszystkie, osoba tylko czytelne. */
    private static async syncScope(user: UserData | undefined, requested?: number[]): Promise<number[] | undefined> {
        if (user?.systemEmail === AGENT_SYSTEM_EMAIL && !user.isPersonAgent) return requested;
        const readable = new Set(await MailboxController.readableMailboxIds(user));
        return (requested ?? [...readable]).filter((id) => readable.has(id));
    }

    static async sync(user: UserData | undefined, body: unknown) {
        const { mailboxIds } = CorrespondenceValidator.syncRequest(body);
        const scope = await this.syncScope(user, mailboxIds);
        return MailSyncController.run({ mailboxIds: scope, budgetMs: SCREEN_SYNC_BUDGET_MS });
    }
}
