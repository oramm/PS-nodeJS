import crypto from 'crypto';
import ToolsDb from '../tools/ToolsDb';
import ToolsMail from '../tools/ToolsMail';
import SbAccessController from '../sbAccess/SbAccessController';
import SbAccessRepository from '../sbAccess/SbAccessRepository';
import { SB_MAILBOX_PATTERN } from '../sbAccess/sbAccessTypes';
import { SystemRoleName, UserData } from '../types/sessionTypes';
import MailboxRepository, { MailboxRecord } from './MailboxRepository';
import DirectAdminGateway, { DirectAdminRejectionError, DirectAdminUnknownResultError } from './directAdminGateway';
import type { MembershipEdge } from '../persons/projectAssignments/projectMembership';
import { mailboxAssigneeRows, canReadConfidential, NO_PROJECT_MAIL_ROLES, personMailboxes } from './mailboxAccessPolicy';
import { PROJECT_SCOPED_ROLES } from '../setup/Sessions/projectScopedPolicy';
import MailboxPasswordService, { mailboxPassword, passwordsManaged } from './MailboxPasswordService';

export class MailboxError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
}

export type MailboxSelection = { mode: 'project' | 'separate' | 'none'; address?: string };
export type MailboxCreationResult = { _mailbox?: MailboxRecord; _mailboxCreated?: boolean; _mailboxError?: string };

/** Jedyny właściciel propozycji i walidacji adresu skrzynki. */
export function mailboxAddress(code: string): string {
    return `${typeof code === 'string' ? code.toLowerCase().replace(/[^a-z0-9.-]/g, '') : ''}@envi.com.pl`;
}

export function validateMailboxAddress(value: unknown): { address: string; code: string } {
    if (typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]{0,38}[a-z0-9])?@envi\.com\.pl$/.test(value) || value.includes('..'))
        throw new MailboxError('Podaj adres @envi.com.pl: od 1 do 40 małych liter, cyfr, kropek lub myślników, z literą lub cyfrą na początku i końcu.', 400);
    const code = value.split('@')[0].replace(/\./g, '-');
    if (code === 'sb-agent' || value === process.env.DIRECTADMIN_AGENT_COPY_ADDRESS?.trim().toLowerCase())
        throw new MailboxError('Ten adres jest zarezerwowany dla konta technicznego poczty agenta.', 400);
    if (!SB_MAILBOX_PATTERN.test(code)) throw new MailboxError('Nieprawidłowe oznaczenie skrzynki.', 400);
    return { address: value, code };
}

export default class MailboxController {
    private static repository = new MailboxRepository();

    static parseSelection(raw: unknown, isProject = false): MailboxSelection {
        if (raw === undefined) return { mode: 'project' };
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new MailboxError('Wybierz sposób założenia skrzynki.', 400);
        const { mode, address } = raw as Record<string, unknown>;
        if (mode !== 'none' && mode !== 'project' && (mode !== 'separate' || isProject))
            throw new MailboxError('Wybierz sposób założenia skrzynki.', 400);
        if (address !== undefined && typeof address !== 'string') throw new MailboxError('Podaj poprawny adres skrzynki.', 400);
        if (mode === 'none') {
            if (isProject) throw new MailboxError('Każdy projekt musi mieć skrzynkę e-mail.', 400);
            return { mode };
        }
        if (address) validateMailboxAddress(address);
        return { mode, ...(address ? { address: address as string } : {}) };
    }

    static async checkAddress(address: string): Promise<void> {
        const valid = validateMailboxAddress(address);
        if (await this.repository.addressExists(valid.address, valid.code))
            throw new MailboxError('Ten adres lub jego oznaczenie jest już zajęte w PS. Wybierz inny adres.', 400);
    }

    static async validateProjectSelection(selection: MailboxSelection, ourId: string): Promise<void> {
        if (selection.mode !== 'none') await this.checkAddress(selection.address || mailboxAddress(ourId));
    }

    static async validateContractSelection(selection: MailboxSelection, projectOurId: string, ourId?: string): Promise<void> {
        if (selection.mode === 'none') return;
        if (selection.mode === 'separate') {
            if (!selection.address && !ourId)
                throw new MailboxError('Ta umowa nie ma oznaczenia ENVI. Wpisz adres osobnej skrzynki albo wybierz skrzynkę projektu.', 400);
            await this.checkAddress(selection.address || mailboxAddress(ourId!));
            return;
        }
        const project = await this.repository.project(projectOurId);
        if (!project) throw new MailboxError('Nie znaleziono projektu kontraktu.', 400);
        if (!await this.repository.forOwner(project.id, null)) await this.checkAddress(mailboxAddress(project.ourId));
    }

    /** Błąd poczty nie cofa rejestracji; hasło nie trafia do wyniku ani zadania. */
    static async afterProject(id: number, ourId: string, selection: MailboxSelection, createdByPersonId: number | null): Promise<MailboxCreationResult> {
        return this.afterCreation(async () => {
            if (selection.mode === 'none') return {};
            return this.create(selection.address || mailboxAddress(ourId), id, null, createdByPersonId);
        });
    }

    static async afterContract(id: number, selection: MailboxSelection, createdByPersonId: number | null): Promise<MailboxCreationResult> {
        return this.afterCreation(async () => {
            if (selection.mode === 'none') return {};
            const info = await this.repository.contract(id);
            if (!info) throw new MailboxError('Nie znaleziono kontraktu.', 404);
            return selection.mode === 'project'
                ? this.create(mailboxAddress(info.projectOurId), info.projectId, null, createdByPersonId)
                : this.create(selection.address || mailboxAddress(info.ourId || ''), null, id, createdByPersonId);
        });
    }

    private static async afterCreation(work: () => Promise<MailboxCreationResult>): Promise<MailboxCreationResult> {
        try { return await work(); }
        catch {
            const message = 'Rejestracja została zapisana, ale nie udało się zapisać skrzynki. Skontaktuj się z administratorem.';
            await this.report(message);
            return { _mailboxError: message };
        }
    }

    private static async create(address: string, projectId: number | null, contractId: number | null, createdByPersonId: number | null): Promise<MailboxCreationResult> {
        const existing = await this.repository.forOwner(projectId, contractId);
        if (existing) return { _mailbox: existing, _mailboxCreated: false };
        const valid = validateMailboxAddress(address);
        let mailbox: MailboxRecord;
        try { mailbox = await this.repository.reserve(valid.address, valid.code, projectId, contractId, createdByPersonId); }
        catch (error) {
            // Równoległy kontrakt mógł właśnie zarezerwować tę samą skrzynkę projektu.
            const reserved = await this.repository.forOwner(projectId, contractId);
            if (reserved) return { _mailbox: reserved, _mailboxCreated: false };
            throw error;
        }
        return { _mailbox: await this.provision(mailbox.id!), _mailboxCreated: true };
    }

    static async provision(id: number): Promise<MailboxRecord> {
        let createdAddress: string | undefined;
        let current: MailboxRecord | undefined;
        let provisioned: MailboxRecord;
        try {
            provisioned = await ToolsDb.transaction(async (conn) => {
                const mailbox = await this.repository.get(id, conn, true);
                if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
                if (mailbox.statusCode !== 'PENDING') throw new MailboxError('Ta skrzynka jest już założona.', 409);
                current = mailbox;
                // Z sekretem serwera PS skrzynka od razu ma hasło wersji 1 (SKO-2), bez kopii dla agenta.
                const managed = passwordsManaged();
                try {
                    await DirectAdminGateway.create(mailbox.address, managed ? mailboxPassword(mailbox.code, 1) : crypto.randomBytes(24).toString('hex'));
                } catch (error) {
                    // Brama zwraca wyłącznie własne komunikaty, nigdy żądanie ani hasło.
                    let lastError = error instanceof Error ? error.message : 'Nie udało się połączyć z serwerem poczty.';
                    if (error instanceof DirectAdminUnknownResultError) {
                        try {
                            if (await DirectAdminGateway.accountExists(mailbox.address)) {
                                lastError = `Serwer poczty mógł założyć skrzynkę ${mailbox.address}. Wymaga ona ręcznego uzgodnienia. Nie zakładaj jej ponownie.`;
                                await this.report(lastError);
                            } else {
                                lastError = 'Serwer poczty nie potwierdził założenia skrzynki. Nie ma jej na liście kont. Możesz ponowić próbę.';
                            }
                        } catch {
                            lastError = `Wynik założenia skrzynki ${mailbox.address} jest nieznany. Sprawdź ją ręcznie przed ponowną próbą.`;
                            await this.report(lastError);
                        }
                    } else if (error instanceof DirectAdminRejectionError && error.addressTaken) {
                        await this.report(`Adres zarezerwowany w PS jest zajęty na serwerze poczty: ${mailbox.address}. Sprawdź skrzynkę ręcznie.`);
                    }
                    await this.repository.setState(id, 'PENDING', lastError, conn);
                    return { ...mailbox, lastError };
                }
                createdAddress = mailbox.address;
                await this.repository.setState(id, 'ACTIVE', null, conn);
                if (!managed) return { ...mailbox, statusCode: 'ACTIVE', lastError: null };
                await this.repository.setPasswordVersion(id, 1, conn);
                await this.repository.setAgentCopyState(id, 'NONE', null, conn);
                return { ...mailbox, statusCode: 'ACTIVE', lastError: null, passwordVersion: 1, agentCopyStatus: 'NONE', agentCopyLastError: null };
            });
        } catch (error) {
            if (createdAddress) {
                const message = `Osierocona skrzynka do ręcznego podpięcia: ${createdAddress}. Serwer poczty założył skrzynkę, ale zapis stanu w PS nie powiódł się. Nie zakładaj jej ponownie.`;
                await this.report(message);
                return { ...current!, statusCode: 'PENDING', lastError: message };
            }
            throw error;
        }
        // Stan ACTIVE jest już zapisany: niepowodzenie kopii nie cofa założenia skrzynki.
        return provisioned.statusCode === 'ACTIVE' && provisioned.passwordVersion == null ? this.agentCopy(id) : provisioned;
    }

    static async agentCopy(id: number): Promise<MailboxRecord> {
        // Skrzynka zarządzana z kopią, której nie udało się zdjąć po zmianie hasła: ponowienie zdjęcia (własna transakcja).
        const managed = await this.repository.get(id);
        if (managed?.passwordVersion != null && managed.agentCopyStatus === 'SET') return MailboxPasswordService.dropAgentCopy(managed);
        return ToolsDb.transaction(async (conn) => {
            const mailbox = await this.repository.get(id, conn, true);
            if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
            if (mailbox.statusCode !== 'ACTIVE') throw new MailboxError('Najpierw załóż skrzynkę przyciskiem „Ponów”.', 409);
            if (mailbox.passwordVersion != null || mailbox.agentCopyStatus === 'NONE')
                throw new MailboxError('Agent loguje się do tej skrzynki wprost, bez kopii poczty.', 409);
            if (mailbox.agentCopyStatus === 'SET') return mailbox;
            let agentCopyLastError: string | null = null;
            try { await DirectAdminGateway.setAgentCopy(mailbox.address); }
            catch (error) {
                // Brama usuwa treść żądania i surowe błędy HTTP.
                agentCopyLastError = error instanceof Error ? error.message : 'Nie udało się ustawić kopii poczty dla agenta.';
            }
            const agentCopyStatus = agentCopyLastError === null ? 'SET' : 'PENDING';
            await this.repository.setAgentCopyState(id, agentCopyStatus, agentCopyLastError, conn);
            return { ...mailbox, agentCopyStatus, agentCopyLastError };
        });
    }

    /** Log i zgłoszenie błędu skrzynki; `message` bez haseł. */
    static async report(message: string): Promise<void> {
        console.error(message);
        try { await ToolsMail.sendServerErrorReport(new Error(message)); }
        catch { console.error('Nie udało się wysłać zgłoszenia o błędzie skrzynki.'); }
    }

    static async assertAccess(id: number, user?: UserData): Promise<MailboxRecord> {
        const mailbox = await this.repository.get(id);
        if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        if (!canReadConfidential(user?.systemRoleName)) throw new MailboxError('Brak uprawnień do tej skrzynki.', 403);
        if (!user?.enviId) throw new MailboxError('Zaloguj się, aby zarządzać skrzynką.', 403);
        const sb = new SbAccessRepository();
        const account = await sb.getPersonAccount(user.enviId);
        if (!account?.isActive || !canReadConfidential(account.systemRoleName)) throw new MailboxError('Brak uprawnień do tej skrzynki.', 403);
        if (await SbAccessController.canManage(user)) return mailbox;
        if (mailbox.createdByPersonId === user.enviId
            && !NO_PROJECT_MAIL_ROLES.includes(account.systemRoleName as SystemRoleName)) return mailbox;
        if (!(await this.personCodes(user.enviId, account.systemRoleName)).has(mailbox.code))
            throw new MailboxError('Brak uprawnień do tej skrzynki.', 403);
        return mailbox;
    }

    /**
     * Skrzynki, z których osoba może CZYTAĆ pocztę (ekran Korespondencja): kierownik Dostępów SB
     * wszystkie, pozostali według reguły personMailboxes. Bez skrótu `createdByPersonId` z assertAccess:
     * ten skrót dotyczy zarządzania skrzynką, nie odczytu cudzej korespondencji. Konto musi być aktywne.
     * Role NO_PROJECT_MAIL_ROLES (pracownik wykonawcy, klient) nie czytają Korespondencji nawet z ręcznym
     * wyjątkiem (`levels.mail`), tak jak polityka tras i menu (decyzja do potwierdzenia przy bramce G-1).
     */
    static async readableMailboxIds(user?: UserData, check?: { conn: import('mysql2/promise').PoolConnection; id: number }): Promise<number[]> {
        if (!user?.enviId) return [];
        if (!check) {
            // Stoi przed każdą listą pism, a baza jest w innej sieci: pięć odczytów naraz to jedna podróż zamiast pięciu.
            const access = new SbAccessRepository();
            const [all, manages, account, record, rows] = await Promise.all([this.repository.find(), SbAccessController.canManage(user),
                access.getPersonAccount(user.enviId), access.getByPersonId(user.enviId), this.repository.findWithAssignees(true)]);
            if (manages) return all.map(m => m.id!);
            if (!account?.isActive || NO_PROJECT_MAIL_ROLES.includes(account.systemRoleName as SystemRoleName)) return [];
            const codes = new Set(personMailboxes(user.enviId, rows, record?.levels.mail ?? [], account.systemRoleName).map(m => m.code));
            return all.filter(m => codes.has(m.code)).map(m => m.id!);
        }
        const { conn } = check;
        const box = await this.repository.get(check.id, conn, true);
        const all = box ? [box] : [];
        if (await SbAccessController.canManage(user, conn)) return all.map(m => m.id!);
        const account = await new SbAccessRepository().getPersonAccount(user.enviId, conn);
        if (!account?.isActive || NO_PROJECT_MAIL_ROLES.includes(account.systemRoleName as SystemRoleName)) return [];
        const codes = await this.personCodes(user.enviId, account.systemRoleName, check);
        return all.filter(m => codes.has(m.code)).map(m => m.id!);
    }

    /** Konto aktywne i przypisania pobrane na początku tego samego żądania FIDmana.
     * Odczyty kolejno, żeby jedna karta zajmowała najwyżej jedno połączenie puli. */
    static async readableForActiveAccount(personId: number, role: SystemRoleName, edges: MembershipEdge[]) {
        if (await SbAccessController.canManageActiveAccount(personId, role))
            return (await this.repository.find()).map(box => ({ id: box.id!, address: box.address }));
        if (NO_PROJECT_MAIL_ROLES.includes(role)) return [];
        const record = await new SbAccessRepository().getByPersonId(personId);
        const owners = await this.repository.findOwners(true);
        const rows = mailboxAssigneeRows(owners, edges);
        const codes = new Set(personMailboxes(personId, rows, record?.levels.mail ?? [], role).map(m => m.code));
        return owners.filter(m => codes.has(m.code)).map(({ id, address }) => ({ id, address }));
    }

    /** Kody skrzynek osoby według reguły personMailboxes (przypisania i wyjątki ręczne). */
    private static async personCodes(personId: number, systemRoleName: string | null | undefined,
        check?: { conn: import('mysql2/promise').PoolConnection; id: number }): Promise<Set<string>> {
        const access = new SbAccessRepository();
        const record = check ? await access.getByPersonId(personId, check.conn, true) : await access.getByPersonId(personId);
        const rows = check ? await this.repository.findWithAssignees(true, { ...check, personId })
            : await this.repository.findWithAssignees(true);
        return new Set(personMailboxes(personId, rows, record?.levels.mail ?? [], systemRoleName).map(m => m.code));
    }

    /**
     * Jedyne API, które otrzymuje hasło; nie zapisujemy go nawet na czas zadania.
     * Skrzynka zarządzana przez PS: zmiana hasła bez hasła w odpowiedzi (K4), komputery dostaną nowe przy pobraniu haseł.
     */
    static async password(id: number): Promise<{ password: string } | MailboxRecord> {
        const plain = await ToolsDb.transaction<{ password: string } | null>(async (conn) => {
            const mailbox = await this.repository.get(id, conn, true);
            if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
            // Pod blokadą: równoległe przejęcie przez PS nie dostanie po swojej zmianie losowego hasła.
            if (mailbox.passwordVersion != null) return null;
            if (mailbox.statusCode !== 'ACTIVE') throw new MailboxError('Najpierw załóż skrzynkę przyciskiem „Ponów”.', 409);
            const password = crypto.randomBytes(24).toString('hex');
            await DirectAdminGateway.changePassword(mailbox.address, password);
            return { password };
        });
        // rotate bierze własną blokadę wiersza, więc dopiero po zamknięciu transakcji wyżej.
        return plain ?? MailboxPasswordService.rotate(id);
    }

    /** Dopisanie istniejącej skrzynki ogólnofirmowej (SKO): PS sprawdza ją na serwerze poczty i niczego tam nie zakłada. */
    static async addGeneral(rawAddress: unknown, createdByPersonId: number | null): Promise<MailboxRecord> {
        const { address, code } = validateMailboxAddress(rawAddress);
        await this.checkAddress(address);
        if (!await DirectAdminGateway.accountExists(address))
            throw new MailboxError(`Na serwerze poczty nie ma skrzynki ${address}. PS dopisuje tylko istniejące skrzynki.`, 409);
        try { return await this.repository.addGeneral(address, code, createdByPersonId); }
        catch (error) {
            if ((error as any)?.code === 'ER_DUP_ENTRY') throw new MailboxError('Ten adres lub jego oznaczenie jest już zajęte w PS.', 409);
            throw error;
        }
    }

    static async setAllEmployees(id: number, allEmployees: unknown): Promise<MailboxRecord> {
        if (typeof allEmployees !== 'boolean') throw new MailboxError('Wybierz: wszyscy pracownicy albo wskazane osoby.', 400);
        const mailbox = await this.repository.get(id);
        if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        if (mailbox.projectId != null || mailbox.contractId != null)
            throw new MailboxError('Zakres ustawia się tylko skrzynce ogólnofirmowej; skrzynkę projektu mają wszyscy pracownicy z reguły.', 409);
        await this.repository.setAllEmployees(id, allEmployees);
        return { ...mailbox, allEmployees };
    }

    static async setAutoSync(id: number, autoSync: unknown): Promise<MailboxRecord> {
        if (typeof autoSync !== 'boolean') throw new MailboxError('Wybierz: poczta pobierana automatycznie albo nie.', 400);
        const mailbox = await this.repository.get(id);
        if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
        // Ten sam warunek co MailboxMessageRepository.syncableMailboxes: innej skrzynki harmonogram i tak nie pobierze.
        if (autoSync && (mailbox.statusCode !== 'ACTIVE' || mailbox.passwordVersion == null || (mailbox.projectId == null && mailbox.contractId == null)))
            throw new MailboxError('Automatycznie można pobierać tylko założoną skrzynkę projektu albo kontraktu z hasłem od PS.', 409);
        await this.repository.setAutoSync(id, autoSync);
        return { ...mailbox, autoSync };
    }

    static async moveToProject(id: number): Promise<MailboxRecord> {
        try {
            return await ToolsDb.transaction(async (conn) => {
                const mailbox = await this.repository.get(id, conn, true);
                if (!mailbox) throw new MailboxError('Nie znaleziono skrzynki.', 404);
                if (!mailbox.contractId) throw new MailboxError('Ta skrzynka nie należy do kontraktu.', 409);
                const info = await this.repository.contract(mailbox.contractId, conn);
                if (!info) throw new MailboxError('Nie znaleziono projektu kontraktu.', 404);
                await this.repository.moveToProject(id, info.projectId, conn);
                return { ...mailbox, contractId: null, projectId: info.projectId };
            });
        } catch (error) {
            if ((error as any)?.code === 'ER_DUP_ENTRY') throw new MailboxError('Projekt ma już swoją skrzynkę.', 409);
            throw error;
        }
    }

    /** Rola ograniczona widzi tylko skrzynki, które daje jej ta sama reguła co hasło i akcje (assertAccess). */
    static async list(projectId?: number, contractId?: number, user?: UserData): Promise<MailboxRecord[]> {
        let all = await this.repository.find();
        if (user && PROJECT_SCOPED_ROLES.includes(user.systemRoleName)) {
            const codes = await this.personCodes(user.enviId, user.systemRoleName);
            all = all.filter(m => codes.has(m.code));
        }
        if (contractId) {
            const info = await this.repository.contract(contractId);
            if (!info) throw new MailboxError('Nie znaleziono kontraktu.', 404);
            return all.filter(m => m.contractId === contractId || m.projectId === info.projectId);
        }
        return all.filter(m => m.projectId === projectId);
    }
}
