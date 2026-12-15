import ToolsDb from '../tools/ToolsDb';
import SbAccessController from '../sbAccess/SbAccessController';
import { UserData } from '../types/sessionTypes';
import MailboxRepository, { ADDRESS_CHANGE_STEPS, AddressChange, AddressChangeStep } from './MailboxRepository';
import DirectAdminGateway, { DirectAdminRejectionError, DirectAdminUnknownResultError } from './directAdminGateway';
import { mailboxPassword } from './MailboxPasswordService';
import MailboxController, { MailboxError, validateMailboxAddress } from './MailboxController';
import { mailOps, MailOps } from './mailTransfer';

export interface AddressChangeDeps {
    repo: Pick<MailboxRepository, 'get' | 'openChange' | 'change' | 'history' | 'addressExists' | 'insertChange' | 'updateChange' | 'setAddress'
        | 'acquireRunLock' | 'releaseRunLock' | 'isRunning'>;
    gateway: Pick<typeof DirectAdminGateway, 'accountExists' | 'forwarderExists' | 'forwarderTargets' | 'create' | 'accountQuota' | 'deleteAccount' | 'redirectTo'>;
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

    /** Zapis zlecenia pod blokadą wiersza skrzynki albo podjęcie otwartego zlecenia tego samego adresu; sam przebieg robi run. */
    async start(mailboxId: number, rawAddress: unknown, personId: number | null): Promise<AddressChange & { running: boolean }> {
        const { repo, gateway } = this.deps;
        const { address } = validateMailboxAddress(rawAddress);
        const peek = await repo.get(mailboxId);
        if (!peek) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        const open = await repo.openChange(mailboxId);
        // Odczyty serwera poczty przed transakcją: bez trzymania blokady wiersza na czas zapytań sieciowych.
        if (!open && address !== peek.address && (await gateway.accountExists(address) || await gateway.forwarderExists(address)))
            throw new MailboxError('Ten adres istnieje już na serwerze poczty (skrzynka albo przekierowanie spoza tej zmiany). Wybierz inny adres.', 409);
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
            if (await repo.addressExists(address, null, conn))
                throw new MailboxError('Ten adres jest już zajęty w PS (aktualny, dawny albo oczekujący adres skrzynki). Wybierz inny.', 400);
            try {
                const id = await repo.insertChange(mailboxId, mailbox.address, address, personId, mailbox.passwordVersion, conn);
                return (await repo.change(id, conn))!;
            } catch (error) {
                if ((error as any)?.code === 'ER_DUP_ENTRY') throw new MailboxError('Ten adres jest już zajęty w PS (aktualny, dawny albo oczekujący adres skrzynki). Wybierz inny.', 400);
                throw error;
            }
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
        const { repo } = this.deps;
        const found = await repo.change(changeId);
        if (!found || found.statusCode === 'DONE') return found;
        const lock = await repo.acquireRunLock(found.mailboxId);
        if (!lock) return found;
        try { return await this.execute(changeId); }
        finally { await repo.releaseRunLock(lock, found.mailboxId).catch(() => undefined); }
    }

    private async execute(changeId: number): Promise<AddressChange | undefined> {
        const { repo, gateway, mail } = this.deps;
        const change = (await repo.change(changeId))!;
        if (change.statusCode === 'DONE') return change;
        await repo.updateChange(changeId, { statusCode: 'IN_PROGRESS', detail: null });
        let step = change.step;
        const reached = (s: AddressChangeStep) => ADDRESS_CHANGE_STEPS.indexOf(step) >= ADDRESS_CHANGE_STEPS.indexOf(s);
        const mark = async (s: AddressChangeStep) => { step = s; await repo.updateChange(changeId, { step: s }); };
        try {
            const mailbox = await repo.get(change.mailboxId);
            if (!mailbox || mailbox.passwordVersion == null || mailbox.passwordVersion !== change.passwordVersion)
                throw new Unclear('Hasło skrzynki zmieniło się od zlecenia zmiany adresu.');
            const password = this.deps.password(mailbox.code, change.passwordVersion!);
            const oldLogin = { address: change.oldAddress, password };
            const newLogin = { address: change.newAddress, password };
            const oldExists = await gateway.accountExists(change.oldAddress);
            const hadOld = !reached('OLD_DELETED');
            if (hadOld && !oldExists && ADDRESS_CHANGE_STEPS.indexOf(step) >= ADDRESS_CHANGE_STEPS.indexOf('REDIRECTED'))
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
                // Stare konto nie istnieje (np. Nysa): nie ma czego kopiować ani usuwać.
                await mark(oldExists ? 'REDIRECTED' : 'OLD_DELETED');
            }
            // 3. Kopia po UID (pomija wiadomości już obecne w nowym koncie).
            if (!reached('COPIED')) {
                const copy = await mail.copyMissing(oldLogin, newLogin, () => repo.updateChange(changeId, {}));
                if (!copy.ok) throw new Unclear(copy.detail ?? 'Kopiowanie poczty nie powiodło się.');
                await repo.updateChange(changeId, { copyState: JSON.stringify(copy.uidValidity), step: 'COPIED' });
                step = 'COPIED';
            }
            // 4. Kontrola każdej wiadomości starego konta w nowym.
            if (!reached('VERIFIED')) {
                const check = await mail.verifyCopied(oldLogin, newLogin, JSON.parse((await repo.change(changeId))!.copyState ?? '{}'));
                if (!check.ok) throw new Unclear(check.detail ?? 'Kontrola kopii nie powiodła się.');
                await mark('VERIFIED');
            }
            // 5. Usunięcie starego konta dopiero po zgodnej kontroli; przekierowanie zostaje (sprawdzone na serwerze 2026-12-16).
            if (!reached('OLD_DELETED')) {
                try { await gateway.deleteAccount(change.oldAddress); }
                catch (error) { if (!(error instanceof DirectAdminUnknownResultError)) throw error; }
                if (await gateway.accountExists(change.oldAddress))
                    throw new Unclear('Serwer poczty nie potwierdził usunięcia starego konta.');
                if (!(await gateway.forwarderTargets(change.oldAddress)).includes(change.newAddress)) {
                    await gateway.redirectTo(change.oldAddress, change.newAddress);
                    await this.deps.report(`Po usunięciu konta ${change.oldAddress} przekierowanie zniknęło i zostało odtworzone na ${change.newAddress}.`);
                }
                await mark('OLD_DELETED');
            }
            // 6. Zapis w PS pod blokadą wiersza; wersja hasła musi być ta ze zlecenia.
            if (!(await gateway.forwarderTargets(change.oldAddress)).includes(change.newAddress))
                throw new Unclear('Przekierowanie starego adresu nie istnieje na serwerze poczty.');
            await this.deps.transaction(async (conn) => {
                const locked = await repo.get(change.mailboxId, conn, true);
                if (!locked || locked.passwordVersion !== change.passwordVersion)
                    throw new Unclear('Hasło skrzynki zmieniło się przed zapisem nowego adresu w PS.');
                await repo.setAddress(change.mailboxId, change.newAddress, conn);
                await repo.updateChange(changeId, { statusCode: 'DONE', detail: null, finished: true }, conn);
            });
            return await repo.change(changeId);
        } catch (error) {
            const text = `${safeMessage(error)} Ostatni potwierdzony krok: ${STEP_LABEL[step]}. ${await this.accountsState(change)}`.slice(0, 950);
            if (!(error instanceof Unclear)) console.error('[MBX] Zmiana adresu przerwana:', safeMessage(error));
            try { await this.deps.report(`Zmiana adresu skrzynki ${change.oldAddress} -> ${change.newAddress} do wyjaśnienia: ${text}`); } catch { /* zgłoszenie jest dodatkiem */ }
            await repo.updateChange(changeId, { statusCode: 'UNCLEAR', detail: text });
            return await repo.change(changeId);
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
