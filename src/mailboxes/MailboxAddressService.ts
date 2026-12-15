import MailboxRepository, { AddressChange } from './MailboxRepository';
import DirectAdminGateway, { DirectAdminUnknownResultError } from './directAdminGateway';
import { mailboxPassword } from './MailboxPasswordService';
import MailboxController, { MailboxError, validateMailboxAddress } from './MailboxController';
import { transferMail } from './mailTransfer';

/** Zmiana trwająca dłużej bez śladu życia uchodzi za przerwaną i może być wznowiona ponowieniem. */
const STALE_MS = 5 * 60 * 1000;

export interface AddressChangeDeps {
    repo: Pick<MailboxRepository, 'get' | 'openChange' | 'change' | 'addressTaken' | 'startChange' | 'setChangeState' | 'finishChange'>;
    gateway: Pick<typeof DirectAdminGateway, 'accountExists' | 'forwarderExists' | 'create' | 'accountQuota' | 'deleteAccount' | 'redirectTo'>;
    transfer: typeof transferMail;
    password: (code: string, version: number) => string;
    now: () => number;
}

const defaults = (): AddressChangeDeps => ({
    repo: new MailboxRepository(), gateway: DirectAdminGateway, transfer: transferMail, password: mailboxPassword, now: Date.now,
});

/**
 * Zmiana adresu skrzynki: serwer poczty nie ma zmiany nazwy konta, więc: nowe konto (to samo hasło zarządzane) ->
 * kopia poczty po UID z kontrolą liczby i rozmiarów -> dopiero po zgodności usunięcie starego konta i przekierowanie
 * starego adresu na nowy -> zapis w PS. Każdy krok sprawdza stan serwera, więc ponowienie wznawia, nie dubluje.
 * Niezgodność albo niejasny wynik = UNCLEAR: nic się nie kasuje, nowe konto zostaje.
 */
export default class MailboxAddressService {
    constructor(private readonly deps: AddressChangeDeps = defaults()) {}

    /** Walidacja i zapis zlecenia (albo podjęcie przerwanego tej samej zmiany); sam przebieg robi run. */
    async start(mailboxId: number, rawAddress: unknown, personId: number | null): Promise<AddressChange> {
        const { repo, gateway } = this.deps;
        const mailbox = await repo.get(mailboxId);
        if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        if (mailbox.statusCode !== 'ACTIVE') throw new MailboxError('Najpierw załóż skrzynkę przyciskiem „Ponów”.', 409);
        if (mailbox.passwordVersion == null)
            throw new MailboxError('PS nie zna hasła tej skrzynki, więc nie przeniesie jej poczty. Najpierw PS musi przejąć hasło skrzynki.', 409);
        const { address } = validateMailboxAddress(rawAddress);
        const open = await repo.openChange(mailboxId);
        if (open) {
            if (open.newAddress !== address)
                throw new MailboxError(`Zmiana adresu na ${open.newAddress} nie jest zakończona. Dokończ ją albo wyjaśnij z administratorem.`, 409);
            if (open.statusCode === 'IN_PROGRESS' && this.deps.now() - new Date(open.updatedAt).getTime() < STALE_MS)
                throw new MailboxError('Zmiana adresu tej skrzynki trwa. Poczekaj na jej koniec.', 409);
            await repo.setChangeState(open.id, 'IN_PROGRESS', null);
            return { ...open, statusCode: 'IN_PROGRESS', detail: null };
        }
        if (address === mailbox.address) throw new MailboxError('To już jest adres tej skrzynki.', 400);
        if (await repo.addressTaken(address, mailboxId))
            throw new MailboxError('Ten adres jest już zajęty w PS (aktualny albo dawny adres skrzynki). Wybierz inny.', 400);
        if (await gateway.accountExists(address) || await gateway.forwarderExists(address))
            throw new MailboxError('Ten adres istnieje już na serwerze poczty (skrzynka albo przekierowanie spoza tej zmiany). Wybierz inny adres.', 409);
        const id = await repo.startChange(mailboxId, mailbox.address, address, personId);
        return (await repo.change(id))!;
    }

    /** Wykonuje albo wznawia zmianę. Nie rzuca: błąd = UNCLEAR z opisem (bez haseł). */
    async run(changeId: number): Promise<AddressChange> {
        const { repo, gateway, transfer } = this.deps;
        const change = await repo.change(changeId);
        if (!change || change.statusCode === 'DONE') return change!;
        const unclear = async (detail: string) => {
            const text = detail.slice(0, 900);
            await repo.setChangeState(changeId, 'UNCLEAR', text);
            return { ...change, statusCode: 'UNCLEAR' as const, detail: text };
        };
        try {
            const mailbox = await repo.get(change.mailboxId);
            if (!mailbox || mailbox.passwordVersion == null) return await unclear('Skrzynka nie ma hasła zarządzanego przez PS.');
            const password = this.deps.password(mailbox.code, mailbox.passwordVersion);
            const oldLogin = { address: change.oldAddress, password };
            const newLogin = { address: change.newAddress, password };

            const oldExists = await gateway.accountExists(change.oldAddress);
            if (!await gateway.accountExists(change.newAddress)) {
                const quota = oldExists ? await gateway.accountQuota(change.oldAddress) : undefined;
                try { await gateway.create(change.newAddress, password, quota && /^[1-9]\d*$/.test(quota) ? quota : undefined); }
                catch (error) {
                    // Wynik niejasny: jeśli konta nie ma, nie ponawiamy na ślepo.
                    if (!(error instanceof DirectAdminUnknownResultError) || !await gateway.accountExists(change.newAddress)) throw error;
                }
            }
            if (oldExists) {
                // Dwa przebiegi: drugi dobiera pocztę, która przyszła w trakcie pierwszego, tuż przed usunięciem.
                for (let pass = 0; pass < 2; pass++) {
                    const result = await transfer(oldLogin, newLogin);
                    if (!result.ok) return await unclear(`${result.detail} Nic nie skasowano, nowe konto zostaje.`);
                }
                try { await gateway.deleteAccount(change.oldAddress); }
                catch (error) {
                    if (!(error instanceof DirectAdminUnknownResultError) || await gateway.accountExists(change.oldAddress)) throw error;
                }
                if (await gateway.accountExists(change.oldAddress))
                    return await unclear('Serwer poczty nie potwierdził usunięcia starego konta. Poczta jest skopiowana; sprawdź konto ręcznie.');
            }
            await gateway.redirectTo(change.oldAddress, change.newAddress);
            await repo.finishChange(change);
            return { ...change, statusCode: 'DONE', detail: null };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Nieznany błąd.';
            await MailboxController.report(`Zmiana adresu skrzynki ${change.oldAddress} -> ${change.newAddress} do wyjaśnienia: ${message}`);
            return await unclear(`${message} Powtórzenie zmiany wznowi ją bez dublowania poczty.`);
        }
    }
}
