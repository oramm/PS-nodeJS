import { randomBytes } from 'crypto';
import ToolsDb from '../tools/ToolsDb';
import SbAccessController from '../sbAccess/SbAccessController';
import { UserData } from '../types/sessionTypes';
import MailboxRepository, { ADDRESS_CHANGE_STEPS, AddressChange, AddressChangeStep } from './MailboxRepository';
import DirectAdminGateway, { DirectAdminRejectionError, DirectAdminUnknownResultError } from './directAdminGateway';
import { mailboxPassword } from './MailboxPasswordService';
import MailboxController, { MailboxError, validateMailboxAddress } from './MailboxController';
import { mailOps, MailOps, MailLogin } from './mailTransfer';

export interface AddressChangeDeps {
    repo: Pick<MailboxRepository, 'get' | 'openChange' | 'change' | 'history' | 'addressExists' | 'insertChange' | 'updateChange' | 'setAddress'
        | 'acquireRunLock' | 'releaseRunLock' | 'isRunning' | 'holdsRunLock' | 'lockAddress' | 'unlockAddress' | 'openCleanup'>;
    gateway: Pick<typeof DirectAdminGateway, 'accountExists' | 'forwarderExists' | 'forwarderTargets' | 'create' | 'accountQuota' | 'deleteAccount' | 'redirectTo' | 'changePassword'>;
    mail: MailOps;
    password: (code: string, version: number) => string;
    transaction: typeof ToolsDb.transaction;
    report: (message: string) => Promise<void>;
    canManage: (user?: UserData) => Promise<boolean>;
}

export const defaultDeps = (): AddressChangeDeps => ({
    repo: new MailboxRepository(), gateway: DirectAdminGateway, mail: mailOps, password: mailboxPassword,
    transaction: ToolsDb.transaction.bind(ToolsDb), report: (message) => MailboxController.report(message),
    canManage: (user) => SbAccessController.canManage(user),
});

/** Zatrzymanie z opisem; opis zawiera wyłącznie własne, bezpieczne komunikaty. */
class Unclear extends Error {}

/** Do historii i logów trafiają tylko własne komunikaty; tekst wyjątku IMAP/HTTP/SQL może zawierać dane logowania. */
export function safeMessage(error: unknown): string {
    if (error instanceof Unclear || error instanceof MailboxError || error instanceof DirectAdminRejectionError
        || error instanceof DirectAdminUnknownResultError) return error.message;
    return 'Nieoczekiwany błąd PS przy zmianie adresu; szczegóły są tylko w logu serwera.';
}

/** Pojemność nowego konta: bez limitu zostaje bez limitu, liczba w MB zostaje; inaczej domyślna z konfiguracji. */
export function quotaForNewAccount(oldQuota: string | undefined): string | undefined {
    if (oldQuota === 'unlimited') return '0';
    return oldQuota && /^[1-9]\d*$/.test(oldQuota) ? oldQuota : undefined;
}

const STEP_LABEL: Record<AddressChangeStep, string> = {
    REQUESTED: 'zlecenie zapisane', CREATING: 'zakładanie nowego konta', ACCOUNT_CREATED: 'nowe konto utworzone przez PS',
    REDIRECTED: 'przekierowanie starego adresu ustawione', COPIED: 'poczta skopiowana', VERIFIED: 'kopia sprawdzona',
    SWITCHED: 'adres w PS przełączony, stare konto zachowane', OLD_LOCKED: 'logowanie na stare konto zablokowane',
    OLD_DELETED: 'stare konto usunięte',
};

/**
 * Zmiana adresu skrzynki (Controller: steruje przebiegiem i transakcjami). Serwer poczty nie ma zmiany nazwy konta, więc:
 * 1 nowe konto z hasłem zarządzanym, 2 przekierowanie stary -> nowy przy wciąż istniejącym starym koncie (nowa poczta idzie do obu),
 * 3 kopia starej poczty po UID, 4 kontrola każdej wiadomości (Message-ID + SHA-256 treści, z krotnością), 5 usunięcie starego
 * konta, 6 zapis w PS. Każdy zakończony krok jest zapisany w historii; wznowienie zaczyna od pierwszego niezakończonego.
 * Wykonawca trzyma blokadę GET_LOCK na czas całego przebiegu, więc działa najwyżej jeden.
 */
export default class MailboxAddressController {
    constructor(private readonly deps: AddressChangeDeps = defaultDeps()) {}

    /** Prawo zmiany adresu ma ten, kto zarządza skrzynkami (nie samo prawo odczytu), i tylko dla skrzynek projektu albo kontraktu. */
    async request(mailboxId: number, rawAddress: unknown, user?: UserData): Promise<AddressChange & { running: boolean }> {
        if (!await this.deps.canManage(user)) throw new MailboxError('Adres skrzynki zmienia administrator skrzynek (Dostępy SB).', 403);
        return this.start(mailboxId, rawAddress, user?.enviId ?? null);
    }

    /** Zapis zlecenia pod blokadą wiersza skrzynki i blokadą adresu albo podjęcie otwartego zlecenia tego samego adresu; przebieg robi run. */
    async start(mailboxId: number, rawAddress: unknown, personId: number | null): Promise<AddressChange & { running: boolean }> {
        const { repo, gateway } = this.deps;
        const { address } = validateMailboxAddress(rawAddress);
        const peek = await repo.get(mailboxId);
        if (!peek) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        const open = await repo.openChange(mailboxId);
        // Odczyty serwera poczty przed transakcją: bez trzymania blokady wiersza na czas zapytań sieciowych.
        try {
            if (!open && address !== peek.address && (await gateway.accountExists(address) || await gateway.forwarderExists(address)))
                throw new MailboxError('Ten adres istnieje już na serwerze poczty (skrzynka albo przekierowanie spoza tej zmiany). Wybierz inny adres.', 409);
        } catch (error) {
            if (error instanceof DirectAdminUnknownResultError) throw new MailboxError('Serwer poczty nie odpowiedział jednoznacznie. Spróbuj ponownie za chwilę.', 503);
            throw error;
        }
        const taken = new MailboxError('Ten adres jest już zajęty w PS (aktualny, dawny albo oczekujący adres skrzynki). Wybierz inny.', 400);
        const change = await this.deps.transaction<AddressChange>(async (conn) => {
            const mailbox = await repo.get(mailboxId, conn, true);
            if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
            if (mailbox.projectId == null && mailbox.contractId == null)
                throw new MailboxError('Adres zmienia się tylko skrzynkom projektu albo kontraktu.', 409);
            if (mailbox.statusCode !== 'ACTIVE') throw new MailboxError('Najpierw załóż skrzynkę przyciskiem „Ponów”.', 409);
            if (mailbox.passwordVersion == null)
                throw new MailboxError('PS nie zna hasła tej skrzynki, więc nie przeniesie jej poczty. Najpierw PS musi przejąć hasło skrzynki.', 409);
            const current = await repo.openChange(mailboxId, conn);
            if (current) {
                if (current.newAddress !== address)
                    throw new MailboxError(`Zmiana adresu na ${current.newAddress} nie jest zakończona. Dokończ ją albo wyjaśnij z administratorem.`, 409);
                return current;
            }
            if (address === mailbox.address) throw new MailboxError('To już jest adres tej skrzynki.', 400);
            // Ta sama blokada adresu co przy zakładaniu skrzynki (MailboxController.create): sprawdzenie i zapis nie rozjadą się.
            if (!await repo.lockAddress(address, conn)) throw new MailboxError('Ten adres jest właśnie rezerwowany. Spróbuj za chwilę.', 409);
            try {
                if (await repo.addressExists(address, null, conn)) throw taken;
                try {
                    const id = await repo.insertChange(mailboxId, mailbox.address, address, personId, mailbox.passwordVersion, conn);
                    return (await repo.change(id, conn))!;
                } catch (error) {
                    if ((error as any)?.code === 'ER_DUP_ENTRY') throw taken;
                    throw error;
                }
            } finally { await repo.unlockAddress(address, conn); }
        });
        if (open && await repo.isRunning(mailboxId)) throw new MailboxError('Zmiana adresu tej skrzynki trwa. Poczekaj na jej koniec.', 409);
        return { ...change, running: true };
    }

    /** Historia zmian adresu i to, czy wykonawca właśnie pracuje (blokada zajęta). */
    async history(mailboxId: number): Promise<{ changes: AddressChange[]; running: boolean }> {
        return { changes: await this.deps.repo.history(mailboxId), running: await this.deps.repo.isRunning(mailboxId) };
    }

    /** Wykonuje albo wznawia zmianę; gdy inny wykonawca ją prowadzi (blokada zajęta), nie robi nic. Nie rzuca. */
    async run(changeId: number): Promise<AddressChange | undefined> {
        return this.withRunLock(changeId, (lock) => this.execute(changeId, lock));
    }

    /** Osobna czynność "Usuń stare konto" (po przełączeniu). Prawo: tylko zarządzający skrzynkami. */
    async requestCleanup(mailboxId: number, changeId: number, user?: UserData): Promise<AddressChange & { running: boolean }> {
        const { repo } = this.deps;
        if (!await this.deps.canManage(user)) throw new MailboxError('Stare konto usuwa administrator skrzynek (Dostępy SB).', 403);
        const change = await repo.change(changeId);
        if (!change || change.mailboxId !== mailboxId) throw new MailboxError('Nie znaleziono zmiany adresu tej skrzynki.', 404);
        if (change.statusCode !== 'DONE' || !['SWITCHED', 'OLD_LOCKED'].includes(change.step) || change.cleanupStatus === 'DONE')
            throw new MailboxError('Tej zmiany adresu nie da się teraz oczyścić: stare konto jest już usunięte albo zmiana nie jest zakończona.', 409);
        if (await repo.isRunning(mailboxId)) throw new MailboxError('Dla tej skrzynki trwa już operacja na poczcie. Poczekaj na jej koniec.', 409);
        await repo.updateChange(changeId, { cleanupStatus: 'IN_PROGRESS', cleanupDetail: null, cleanupRequestedByPersonId: user?.enviId ?? null });
        return { ...(await repo.change(changeId))!, running: true };
    }

    async runCleanup(changeId: number): Promise<AddressChange | undefined> {
        return this.withRunLock(changeId, (lock) => this.cleanup(changeId, lock));
    }

    private async withRunLock(changeId: number, work: (lock: any) => Promise<AddressChange | undefined>): Promise<AddressChange | undefined> {
        const { repo } = this.deps;
        const found = await repo.change(changeId);
        if (!found || (found.statusCode === 'DONE' && found.cleanupStatus !== 'IN_PROGRESS')) return found;
        const lock = await repo.acquireRunLock(found.mailboxId);
        if (!lock) return found;
        try { return await work(lock); }
        finally { await repo.releaseRunLock(lock, found.mailboxId).catch(() => undefined); }
    }

    /**
     * Kopia brakujących wiadomości i kontrola, do 3 prób; wznowienie zawsze zaczyna od kopii, nigdy od samej kontroli.
     * Zwraca opis niepowodzenia albo undefined.
     */
    private async syncOld(changeId: number, from: MailLogin, to: MailLogin): Promise<void> {
        const { repo, mail } = this.deps;
        let detail = 'Kontrola kopii nie powiodła się.';
        for (let attempt = 1; attempt <= 3; attempt++) {
            const copy = await mail.copyMissing(from, to, () => repo.updateChange(changeId, {}));
            if (!copy.ok) throw new Unclear(copy.detail ?? 'Kopiowanie poczty nie powiodło się.');
            await repo.updateChange(changeId, { copyState: JSON.stringify(copy.uidValidity) });
            const check = await mail.verifyCopied(from, to, copy.uidValidity);
            if (check.ok) return;
            detail = check.detail ?? detail;
        }
        throw new Unclear(`${detail} (po 3 próbach dokopiowania)`);
    }

    private async execute(changeId: number, lock: any): Promise<AddressChange | undefined> {
        const { repo, gateway, mail } = this.deps;
        const change = (await repo.change(changeId))!;
        if (change.statusCode === 'DONE') return change;
        await repo.updateChange(changeId, { statusCode: 'IN_PROGRESS', detail: null });
        let step = change.step;
        let committed = false;
        const reached = (s: AddressChangeStep) => ADDRESS_CHANGE_STEPS.indexOf(step) >= ADDRESS_CHANGE_STEPS.indexOf(s);
        const mark = async (s: AddressChangeStep) => { step = s; await repo.updateChange(changeId, { step: s }); };
        try {
            const mailbox = await repo.get(change.mailboxId);
            if (!mailbox || mailbox.passwordVersion == null || mailbox.passwordVersion !== change.passwordVersion)
                throw new Unclear('Hasło skrzynki zmieniło się od zlecenia zmiany adresu.');
            const password = this.deps.password(mailbox.code, change.passwordVersion!);
            const oldLogin = { address: change.oldAddress, password };
            const newLogin = { address: change.newAddress, password };
            // accountExists rzuca przy niepewnej odpowiedzi panelu (UNCLEAR), więc "false" to potwierdzony brak.
            const oldExists = await gateway.accountExists(change.oldAddress);
            if (!oldExists && ADDRESS_CHANGE_STEPS.indexOf(step) >= ADDRESS_CHANGE_STEPS.indexOf('REDIRECTED'))
                throw new Unclear('Stare konto zniknęło w trakcie zmiany adresu, a poczta nie jest potwierdzona w nowym.');

            // 1. Nowe konto: PS musi je założyć sam; obce istniejące konto zatrzymuje zmianę.
            const newExists = await gateway.accountExists(change.newAddress);
            if (!reached('ACCOUNT_CREATED')) {
                if (newExists && step === 'REQUESTED')
                    throw new Unclear('Adres docelowy istnieje już na serwerze poczty, a historia nie mówi, że założył go PS.');
                if (!newExists) {
                    await mark('CREATING');
                    const quota = quotaForNewAccount(oldExists ? await gateway.accountQuota(change.oldAddress) : undefined);
                    try { await gateway.create(change.newAddress, password, quota); }
                    catch (error) {
                        if (!(error instanceof DirectAdminUnknownResultError)) throw error;
                        throw new Unclear('Serwer poczty nie potwierdził założenia nowego konta. Nie ponawiam; ponowienie sprawdzi, czy konto powstało.');
                    }
                }
                if (!await mail.canLogin(newLogin)) throw new Unclear('Nowe konto nie przyjmuje zarządzanego hasła PS.');
                await mark('ACCOUNT_CREATED');
            } else if (!newExists || !await mail.canLogin(newLogin)) {
                throw new Unclear('Nowe konto zniknęło albo nie przyjmuje zarządzanego hasła PS.');
            }

            // 2. Przekierowanie przy wciąż istniejącym starym koncie: od tej chwili nowa poczta idzie do obu skrzynek.
            if (!reached('REDIRECTED')) {
                await gateway.redirectTo(change.oldAddress, change.newAddress);
                if (!(await gateway.forwarderTargets(change.oldAddress)).includes(change.newAddress))
                    throw new Unclear('Serwer poczty nie potwierdził przekierowania starego adresu na nowy.');
                // Stare konto nie istnieje (np. Nysa): nie ma czego kopiować.
                await mark(oldExists ? 'REDIRECTED' : 'VERIFIED');
            }
            // 3-4. Kopia po UID i kontrola każdej wiadomości (klucz: Message-ID, SHA-256 treści, Subject, Date); przy wznowieniu zawsze od kopii.
            if (oldExists) {
                await this.syncOld(changeId, oldLogin, newLogin);
                await mark('VERIFIED');
            }
            // 5. Zapis w PS pod blokadą wiersza: nowy adres, krok SWITCHED, DONE. Stare konto zostaje (usuwa je osobna czynność).
            if (!(await gateway.forwarderTargets(change.oldAddress)).includes(change.newAddress))
                throw new Unclear('Przekierowanie starego adresu nie istnieje na serwerze poczty.');
            await this.deps.transaction(async (conn) => {
                const locked = await repo.get(change.mailboxId, conn, true);
                if (!locked || locked.passwordVersion !== change.passwordVersion)
                    throw new Unclear('Hasło skrzynki zmieniło się przed zapisem nowego adresu w PS.');
                await repo.setAddress(change.mailboxId, change.newAddress, conn);
                await repo.updateChange(changeId, { statusCode: 'DONE', step: 'SWITCHED', detail: null, finished: true }, conn);
            });
            committed = true;
            step = 'SWITCHED';
            return await repo.change(changeId);
        } catch (error) {
            // Po zatwierdzeniu zapisu końcowego żaden późniejszy błąd nie może cofnąć DONE.
            if (committed) { console.error('[MBX] Błąd po zapisie wyniku zmiany adresu:', safeMessage(error)); return { ...change, statusCode: 'DONE', step: 'SWITCHED' }; }
            const text = `${safeMessage(error)} Ostatni potwierdzony krok: ${STEP_LABEL[step]}. ${await this.accountsState(change)}`.slice(0, 950);
            if (!(error instanceof Unclear)) console.error('[MBX] Zmiana adresu przerwana:', safeMessage(error));
            try { await this.deps.report(`Zmiana adresu skrzynki ${change.oldAddress} -> ${change.newAddress} do wyjaśnienia: ${text}`); } catch { /* zgłoszenie jest dodatkiem */ }
            await repo.updateChange(changeId, { statusCode: 'UNCLEAR', detail: text });
            return await repo.change(changeId);
        }
    }

    /**
     * Usunięcie starego konta: blokada logowania -> dokopiowanie brakujących wiadomości -> kontrola (do 3 prób) -> sprawdzenie, że
     * blokada wykonawcy nadal jest nasza -> usunięcie -> kontrola przekierowania. Wznowienie zawsze zaczyna od blokady, kopii i kontroli.
     * shortcut: sesja IMAP otwarta przed zmianą hasła może jeszcze zapisać wiadomość w ciągu sekund przed usunięciem (hosting nie daje
     * zerwania cudzych sesji ani zawieszenia konta); takie zapisy wykryje tylko następna kontrola, więc ryzyko zostaje do czasu
     * zawieszania kont po stronie hostingu.
     */
    private async cleanup(changeId: number, lock: any): Promise<AddressChange | undefined> {
        const { repo, gateway, mail } = this.deps;
        const change = (await repo.change(changeId))!;
        let step = change.step;
        const fail = async (error: unknown) => {
            const text = `${safeMessage(error)} Ostatni potwierdzony krok: ${STEP_LABEL[step]}. ${await this.accountsState(change)}`.slice(0, 950);
            if (!(error instanceof Unclear)) console.error('[MBX] Usuwanie starego konta przerwane:', safeMessage(error));
            try { await this.deps.report(`Usuwanie starego konta ${change.oldAddress} do wyjaśnienia: ${text}`); } catch { /* dodatek */ }
            await repo.updateChange(changeId, { cleanupStatus: 'UNCLEAR', cleanupDetail: text });
            return await repo.change(changeId);
        };
        try {
            await repo.updateChange(changeId, { cleanupStatus: 'IN_PROGRESS', cleanupDetail: null });
            const mailbox = await repo.get(change.mailboxId);
            if (!mailbox || mailbox.address !== change.newAddress || mailbox.passwordVersion == null)
                throw new Unclear('Adres skrzynki w PS jest już inny niż nowy adres tej zmiany.');
            const done = async (detail: string | null) => {
                if (!(await gateway.forwarderTargets(change.oldAddress)).includes(change.newAddress)) {
                    await gateway.redirectTo(change.oldAddress, change.newAddress);
                    await this.deps.report(`Po usunięciu konta ${change.oldAddress} przekierowanie zniknęło i zostało odtworzone na ${change.newAddress}.`);
                }
                step = 'OLD_DELETED';
                await repo.updateChange(changeId, { step: 'OLD_DELETED', cleanupStatus: 'DONE', cleanupDetail: detail });
                return await repo.change(changeId);
            };
            if (!await gateway.accountExists(change.oldAddress)) return await done('Stare konto usunięte przed zapisem wyniku.');

            // a) Blokada logowania: losowe hasło tylko w pamięci tego przebiegu (nigdzie niezapisane).
            const blocked = { address: change.oldAddress, password: randomBytes(24).toString('hex') };
            await gateway.changePassword(change.oldAddress, blocked.password);
            await repo.updateChange(changeId, { step: 'OLD_LOCKED' });
            step = 'OLD_LOCKED';
            const newLogin = { address: change.newAddress, password: this.deps.password(mailbox.code, mailbox.passwordVersion) };
            if (!await mail.canLogin(newLogin)) throw new Unclear('Nowe konto nie przyjmuje zarządzanego hasła PS.');
            // b-d) Dokopiowanie brakujących wiadomości i kontrola (do 3 prób).
            await this.syncOld(changeId, blocked, newLogin);
            // e) Blokada wykonawcy musi nadal należeć do tego przebiegu.
            if (!await repo.holdsRunLock(lock, change.mailboxId)) throw new Unclear('Utracono blokadę wykonawcy; nie usuwam konta.');
            // f) Usunięcie.
            try { await gateway.deleteAccount(change.oldAddress); }
            catch (error) { if (!(error instanceof DirectAdminUnknownResultError)) throw error; }
            if (await gateway.accountExists(change.oldAddress)) throw new Unclear('Serwer poczty nie potwierdził usunięcia starego konta.');
            // g-h) Przekierowanie i zapis kroku.
            return await done(null);
        } catch (error) {
            return await fail(error);
        }
    }

    /** Faktyczny stan obu kont w chwili zatrzymania (odczyt, bez zmian). */
    private async accountsState(change: AddressChange): Promise<string> {
        try {
            const { gateway } = this.deps;
            const [oldExists, newExists, targets] = await Promise.all([
                gateway.accountExists(change.oldAddress), gateway.accountExists(change.newAddress), gateway.forwarderTargets(change.oldAddress)]);
            return `Stan serwera poczty: stare konto ${oldExists ? 'istnieje' : 'usunięte'}, nowe konto ${newExists ? 'istnieje' : 'nie istnieje'}, `
                + `przekierowanie starego adresu na nowy ${targets.includes(change.newAddress) ? 'jest' : 'brak'}.`;
        } catch { return 'Stanu serwera poczty nie udało się odczytać.'; }
    }
}
