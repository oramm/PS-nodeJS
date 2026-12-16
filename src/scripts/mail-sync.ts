import { loadEnv } from '../setup/loadEnv';
import MailSyncController from '../letters/incomingMails/MailSyncController';

/**
 * Synchronizacja poczty projektów (POCZTA_PROJEKTU-2) dla Heroku Scheduler:
 * `node build/scripts/mail-sync.js` na jednorazowym dynie, bez limitu 30 s żądania HTTP.
 * Skrypt nie importuje routerów ani index.ts, więc serwer HTTP nie startuje.
 * `MAIL_SYNC_MAILBOX_IDS` (numery skrzynek po przecinku) zawęża przebieg, np. do skrzynki testowej.
 * Lokalnie: `yarn mail:sync` (NODE_ENV=development, baza lokalna).
 */
export async function main(): Promise<void> {
    loadEnv();
    const budgetMs = Number(process.env.MAIL_SYNC_BUDGET_MS) || 8 * 60 * 1000;
    const deadline = Date.now() + budgetMs;
    const mailboxIds = (process.env.MAIL_SYNC_MAILBOX_IDS ?? '').split(',').map((v) => Number(v.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
    const { default: DeliveryController } = await import('../letters/mailDispatches/DeliveryController');
    await new DeliveryController().retryCopies(mailboxIds, deadline);
    let remaining = 0;
    do {
        const report = await MailSyncController.run({ mailboxIds: mailboxIds.length ? mailboxIds : undefined, budgetMs: Math.max(1000, deadline - Date.now()) });
        // Skrzynka z UID-em nieoddanym przez serwer nie jest gotowa; ponowienie od razu nic nie da - czeka na następne uruchomienie.
        remaining = report.remaining - report.held;
        for (const m of report.mailboxes)
            console.log(`[MAILSYNC] ${m.address}: ${m.error ? `BŁĄD: ${m.error}` : m.busy ? 'zajęta (inny przebieg)' : 'ok'}`);
        console.log(`[MAILSYNC] do dokończenia: ${remaining}, z wiadomościami nieoddanymi przez serwer: ${report.held}`);
    } while (remaining > 0 && Date.now() < deadline);
}

if (require.main === module)
    main()
        .then(() => process.exit(0))
        .catch((error) => {
            // Surowy błąd bazy lub poczty może zawierać poświadczenia; nie trafia do logu.
            console.error('[MAILSYNC] Przebieg przerwany:', error instanceof Error ? error.name : 'błąd');
            process.exit(1);
        });
