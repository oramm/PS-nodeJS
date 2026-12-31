import ToolsMail from '../../tools/ToolsMail';
import { SystemRoleName } from '../../types/sessionTypes';
import { context } from './FidmanMailController';
import Repo from './FidmanMailRepository';
import { escapeText } from './mailHtml';
import { ADDRESS } from '../mailDispatches/dispatchRules';

type Notice = { to: string; subject: string; text: string; html: string };

export async function collectNotices(ids: number[], origin: string, send: (notice: Notice) => Promise<void>) {
    const checked = new Set<string>();
    for (const pair of await Repo.recipients(ids)) {
        try {
            const { user, repo, mailboxId, project } = await context(pair);
            const key = pair.personId + '/' + mailboxId;
            if (
                checked.has(key) ||
                !ids.includes(mailboxId) ||
                user.systemRoleName !== SystemRoleName.ENVI_COOPERATOR ||
                !user.systemEmail ||
                !ADDRESS.test(user.systemEmail)
            )
                continue;
            checked.add(key);
            const [latest] = await repo.unread();
            if (!latest?.lastIncoming) continue;
            const target = (await repo.contracts()).find((c) => c.id === (latest.contractId ?? pair.contractId));
            if (!target || !(await repo.claimNotice(latest.lastIncoming))) continue;
            const fresh = await context({ ...pair, contractId: target.id, fidmanContractId: target.fidmanId });
            if (
                fresh.mailboxId !== mailboxId ||
                fresh.user.systemRoleName !== SystemRoleName.ENVI_COOPERATOR ||
                fresh.user.systemEmail !== user.systemEmail ||
                !(await fresh.repo.unread()).some(
                    (r) => r.lastIncoming === latest.lastIncoming && r.contractId === latest.contractId,
                )
            )
                continue;
            const url = origin + '/#/contract/' + target.fidmanId + '/poczta';
            const sentence = 'W skrzynce projektu ' + project + ' czeka nowa wiadomość.';
            await send({
                to: user.systemEmail,
                subject: 'Nowa wiadomość w projekcie',
                text: sentence + '\n' + url,
                html: '<p>' + escapeText(sentence) + '</p><a href="' + url + '">Otwórz pocztę w FIDmanie</a>',
            });
        } catch {
            console.warn('[FIDMAN_MAIL] Nie udało się sprawdzić lub wysłać powiadomienia.');
        }
    }
}

export async function notifyMail(ids: number[]) {
    if (process.env.NODE_ENV !== 'production' || process.env.FIDMAN_MAIL_NOTIFICATIONS !== 'true' || !ids.length) return;
    const url = new URL(process.env.FIDMAN_MAIL_WEB_URL ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.origin + '/' !== url.href)
        throw new Error('FIDMAN_MAIL_WEB_URL');
    await collectNotices(ids, url.origin, (notice) => ToolsMail.sendMail({ ...notice, footer: ' ' }));
}
