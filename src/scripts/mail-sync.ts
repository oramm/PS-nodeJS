import { loadEnv } from '../setup/loadEnv';
import MailSyncController from '../letters/incomingMails/MailSyncController';
import MailboxRepository from '../mailboxes/MailboxRepository';

/**
 * Synchronizacja poczty projektów (POCZTA_PROJEKTU-2) dla Heroku Scheduler:
 * `node build/scripts/mail-sync.js` na jednorazowym dynie, bez limitu 30 s żądania HTTP.
 * Skrypt nie importuje routerów ani index.ts, więc serwer HTTP nie startuje.
 * Pobiera tylko skrzynki z `Mailboxes.AutoSync = 1` (przełącznik na ekranie „Pisma”).
 * Lokalnie: `yarn mail:sync` (NODE_ENV=development, baza lokalna).
 */
export async function main(): Promise<void> {
    loadEnv();
    const budgetMs = Number(process.env.MAIL_SYNC_BUDGET_MS) || 8 * 60 * 1000;
    const deadline = Date.now() + budgetMs;
    const mailboxIds = await new MailboxRepository().autoSyncIds();
    if (!mailboxIds.length) return console.log('[MAILSYNC] Żadna skrzynka nie ma włączonego automatycznego pobierania.');
    const { default: DeliveryController } = await import('../letters/mailDispatches/DeliveryController');
    await new DeliveryController().retryCopies(mailboxIds, deadline);
    let remaining = 0;
    do {
        const report = await MailSyncController.run({ mailboxIds, budgetMs: Math.max(1000, deadline - Date.now()) });
        // Skrzynka z UID-em nieoddanym przez serwer nie jest gotowa; ponowienie od razu nic nie da - czeka na następne uruchomienie.
        remaining = report.remaining - report.held;
        for (const m of report.mailboxes)
            console.log(`[MAILSYNC] ${m.address}: ${m.error ? `BŁĄD: ${m.error}` : m.busy ? 'zajęta (inny przebieg)' : 'ok'}`);
        console.log(`[MAILSYNC] do dokończenia: ${remaining}, z wiadomościami nieoddanymi przez serwer: ${report.held}`);
    } while (remaining > 0 && Date.now() < deadline);
    if (process.env.FIDMAN_MAIL_NOTIFICATIONS === 'true') {
        const { notifyMail } = await import('../letters/fidmanMail/notifications');
        await notifyMail(mailboxIds);
    }
    const { contactsFromMails } = await import('../letters/mailContacts/MailContacts');
    await contactsFromMails(deadline);
}

if (require.main === module)
    main()
        .then(() => process.exit(0))
        .catch((error) => {
            // Surowy błąd bazy lub poczty może zawierać poświadczenia; nie trafia do logu.
            console.error('[MAILSYNC] Przebieg przerwany:', error instanceof Error ? error.name : 'błąd');
            process.exit(1);
        });
