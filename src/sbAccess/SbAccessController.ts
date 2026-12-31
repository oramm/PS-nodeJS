import EagAccessRepository from './EagAccessRepository';
import { changeInput, eagEntry } from './eagAccess';
import ToolsDb from '../tools/ToolsDb';
import ToolsMail from '../tools/ToolsMail';
import PersonRepository from '../persons/PersonRepository';
import { enqueueFinUserRefresh, tryDeliverAfterCommit } from '../contracts/fidmanSync/FidmanSync';
import StaffMemberRepository from '../staff/StaffMemberRepository';
import { hasCostInvoiceModuleAccess } from '../costInvoices/costInvoiceAccess';
import { AGENT_SYSTEM_EMAIL } from '../setup/Sessions/agentTokenAuth';
import { UserData } from '../types/sessionTypes';
import SbAccessRepository, { TOKEN_CLEARING_STATUSES } from './SbAccessRepository';
import SbAccessEventRepository from './SbAccessEventRepository';
import SbGithubGateway, {
    GithubApiError,
    GithubInvitation,
    GithubMembership,
} from './SbGithubGateway';
import SbDriveGateway from './SbDriveGateway';
import SbAccessSecretRepository from './SbAccessSecretRepository';
import MailboxRepository, { MailboxRecord } from '../mailboxes/MailboxRepository';
import { canReadConfidential, MailboxAssigneeRow, PersonMailbox, personMailboxes } from '../mailboxes/mailboxAccessPolicy';
import MailboxPasswordService from '../mailboxes/MailboxPasswordService';
import { DRIVE_TOOL_NAME, healthReportFileName, parseHealthReport } from './sbHealthPolicy';
import { AgentAccessMap, agentAccessMap, driveMembership } from './agentAccessMap';
import { ADMIN_PANEL_ROLES } from '../Admin/adminPanelGuard';
import {
    describeSecretName,
    deviceTokenHash,
    displayFingerprint,
    expectedSecretNames,
    keyThumbprint,
    mailboxSecretName,
    newDeviceToken,
} from './sbSecretsPolicy';
import {
    NOT_CONFIGURED_MESSAGE,
    PartOutcome,
    SB_GITHUB_TOKEN_ENV,
    SB_INVITABLE_ROLES,
    SB_MANAGER_ROLES,
    SB_PROJECTS_TEAM,
    SbAccessError,
    assertOperationAllowed,
    combineResult,
    sanitizeNote,
} from './sbAccessPolicy';
import {
    SB_ACCESS_ACTIONS,
    SB_ACCESS_RESULTS,
    SB_ACCESS_STATUSES,
    SbAccessAction,
    SbAccessLevels,
    SbAccessOperationOutcome,
    SbAccessRecord,
    SbAccessStateInput,
    SbAccessStatus,
    SbAccessTransitionInput,
    SbPersonAccount,
    SbOwnAccessView,
    SbPublicKeyJwk,
} from './sbAccessTypes';

interface GithubPart extends PartOutcome {
    /** undefined = nie ruszaj zapamiętanego; null = wyczyść. */
    invitationId?: number | null;
    isMember?: boolean;
}

interface DrivePart extends PartOutcome {
    /** undefined = nie ruszaj zapamiętanego; null = wyczyść. */
    permissionId?: string | null;
}

/** Jedna odmowa dla osoby przypisującej sobie konto: nie zdradza, czy login jest członkiem. */
const SELF_LINK_REFUSAL =
    'Nie można przypisać tego konta GitHub. Upewnij się, że to konto, którym przyjęto zaproszenie do organizacji ENVI; w razie wątpliwości poproś przełożonego.';

/**
 * GitHub odpowiada 422, gdy zapraszany adres należy do konta, które już jest członkiem.
 * Dokumentacja podaje tylko "Validation failed"; spotykane brzmienie pola errors[].message:
 * "Invitee is already a part of this organization". Dopasowanie celowo wąskie - każde inne
 * 422 zostaje zwykłym błędem z oryginalną treścią.
 */
function isAlreadyMemberError(error: unknown): boolean {
    return (
        error instanceof GithubApiError &&
        error.httpStatus === 422 &&
        /already (a part|a member) of (this|the) organi[sz]ation/i.test(error.message)
    );
}

/** Szyfrogramu już pobranego nie da się cofnąć - jedyną ochroną jest zmiana hasła u źródła. */
const CHANGE_SOURCE_PASSWORD =
    'Zmień hasło źródłowe: szyfrogram mógł już zostać pobrany na komputer pracownika.';
/** Hasło skrzynki zarządzanej: odebranie szyfrogramu nie odbiera prawa, a hasło zmienia PS po utracie prawa (uzgodnienie). */
const MANAGED_MAILBOX_TAKEN =
    'PS wyda je ponownie przy następnym pobraniu, dopóki osoba ma prawo do skrzynki; gdy je straci (przypisanie, rola, blokada), PS sam zmieni hasło skrzynki.';

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function sameText(a?: string | null, b?: string | null): boolean {
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/**
 * Zarządzanie dostępem do Second Brain: zaproszenie, blokada, odblokowanie, odebranie,
 * przypisanie konta GitHub.
 *
 * KOLEJNOŚĆ W KAŻDEJ OPERACJI: najpierw GitHub i Dysk, potem jeden zapis stanu + zdarzenia.
 * Obie części wykonują się niezależnie; wynik OK / PARTIAL / FAILED trafia do historii z uwagą,
 * co się udało, a co nie. FAILED nie zmienia stanu (nic się nie stało), PARTIAL zmienia stan
 * i zostawia zapamiętany identyfikator tego, czego nie zdjęto, żeby powtórka dokończyła.
 *
 * Brak tokenu GitHub przerywa operację PRZED jakimkolwiek wywołaniem zewnętrznym i bez zapisu.
 */
/** Te same poziomy niezależnie od kolejności skrzynek; Dysk tylko, gdy zapis go nadpisuje. */
function sameLevels(a: SbAccessLevels, b: SbAccessLevels, withDrive: boolean): boolean {
    return a.repos === b.repos && a.psDb === b.psDb && (!withDrive || a.drive === b.drive)
        && JSON.stringify([...a.mail].sort()) === JSON.stringify([...b.mail].sort());
}

export default class SbAccessController {
    private static repository = new SbAccessRepository();
    private static events = new SbAccessEventRepository();
    private static secrets = new SbAccessSecretRepository();
    private static mailboxes = new MailboxRepository();

    /** Spis skrzynek do wyboru na ekranie Dostępy SB (plan MBX). */
    static async listMailboxes(): Promise<MailboxRecord[]> {
        return this.mailboxes.find();
    }

    /**
     * Skrzynki osoby: z przypisań w PS + wyjątki ręczne (MBX-2). Osoba z sesji/tokenu albo wskazana przez admina.
     * `managed` = hasło wydaje PS (SKO-2); komputer loguje się nim wprost, nie kontem technicznym.
     */
    static async listPersonMailboxes(record: SbAccessRecord): Promise<{ mailboxes: (PersonMailbox & { managed: boolean })[] }> {
        const rows = await this.mailboxes.findWithAssignees();
        const account = await this.repository.getPersonAccount(record.personId);
        if (!account?.isActive || !canReadConfidential(account.systemRoleName)) return { mailboxes: [] };
        const managed = new Set(rows.filter((row) => row.passwordVersion != null).map((row) => row.code));
        return { mailboxes: personMailboxes(record.personId, rows, record.levels.mail, account?.systemRoleName)
            .map((mailbox) => ({ ...mailbox, managed: managed.has(mailbox.code) })) };
    }

    static async listMailboxesOfPerson(personId: number): Promise<{ mailboxes: PersonMailbox[] }> {
        const record = await this.repository.getByPersonId(personId);
        if (!record) throw new SbAccessError(404, 'Osoba nie ma wpisu w Dostępach SB.');
        return this.listPersonMailboxes(record);
    }

    /** Mapa "co ma agent osoby" (AGD-2): osoba z sesji/tokenu albo wskazana przez admina Dostępów SB. */
    static async agentAccess(record: SbAccessRecord): Promise<AgentAccessMap> {
        const persons = new PersonRepository();
        const accountPromise = this.repository.getPersonAccount(record.personId);
        const [account, psAccount, agentKeyHash, hasCostInvoiceAccess, health, givers, { mailboxes }] = await Promise.all([
            accountPromise,
            persons.getPersonAccountV2(record.personId),
            this.repository.getAgentKeyHash(record.personId),
            // Ta sama reguła co bramka modułu faktur kosztowych (rola, opiekun kontraktu albo znacznik).
            accountPromise.then((a) => hasCostInvoiceModuleAccess(record.personId, a?.isActive ? a.systemRoleName : null)),
            this.repository.getHealth(record.personId),
            this.repository.listActiveInRoles([...new Set([...SB_MANAGER_ROLES, ...ADMIN_PANEL_ROLES])]),
            this.listPersonMailboxes(record),
        ]);
        // Osoba nie jest swoim własnym "kogo poprosić".
        const names = (rows: typeof givers) => [...new Set(rows.filter((g) => g.personId !== record.personId).map((g) => `${g.name} ${g.surname}`))];
        const sbManagerRoles = new Set<string>(SB_MANAGER_ROLES);
        const driveTool = health?.report?.tools.find((tool) => tool.name === DRIVE_TOOL_NAME) ?? null;
        const googleAccount = driveTool?.account ?? account?.systemEmail?.trim().toLowerCase() ?? null;
        return agentAccessMap({
            personId: record.personId,
            person: account ? `${account.name} ${account.surname}` : '',
            statusCode: record.statusCode,
            levels: record.levels,
            githubLinked: !!record.githubLogin,
            hasAgentKey: agentKeyHash !== null,
            hasCostInvoiceAccess,
            finEnabled: !!psAccount?.finEnabled,
            fidmanEnabled: !!psAccount?.fidmanEnabled,
            activeFidmanRole: account?.isActive && psAccount?.isActive ? account.systemRoleName : null,
            mailboxes,
            // Ta sama reguła co canManage: rola kierownicza i znacznik (role liczone z bazy, nie z sesji).
            sbManagers: names(givers.filter((g) => g.canManageSb && sbManagerRoles.has(g.systemRoleName))),
            accountManagers: names(givers.filter((g) => (ADMIN_PANEL_ROLES as string[]).includes(g.systemRoleName))),
            driveTool,
            googleAccount,
            drive: googleAccount ? await driveMembership(googleAccount) : null,
        });
    }

    static async agentAccessOfPerson(personId: number): Promise<AgentAccessMap> {
        const record = await this.repository.getByPersonId(personId);
        if (!record) throw new SbAccessError(404, 'Osoba nie ma wpisu w Dostępach SB.');
        return this.agentAccess(record);
    }

    private static async expectedSecrets(personId: number, levels: SbAccessLevels, rows?: MailboxAssigneeRow[], registry?: MailboxRecord[]): Promise<string[]> {
        const account = await this.repository.getPersonAccount(personId);
        const mailboxes = personMailboxes(personId, rows ?? await this.mailboxes.findWithAssignees(), levels.mail, account?.systemRoleName);
        return expectedSecretNames(levels, account?.isActive ? account.systemRoleName : null, mailboxes, registry ?? (levels.mail.length || mailboxes.length ? await this.mailboxes.find() : []));
    }

    static async recordTransition(
        input: SbAccessTransitionInput,
    ): Promise<void> {
        if (!Number.isInteger(input?.personId) || input.personId <= 0)
            throw new Error('Wymagany poprawny personId');
        if (!SB_ACCESS_ACTIONS.includes(input.actionCode))
            throw new Error('Nieznany kod czynności SB');
        if (!SB_ACCESS_RESULTS.includes(input.resultCode))
            throw new Error('Nieznany kod wyniku SB');
        if (input.state && !SB_ACCESS_STATUSES.includes(input.state.statusCode))
            throw new Error('Nieznany kod stanu SB');
        if (
            input.requestedByPersonId != null &&
            (!Number.isInteger(input.requestedByPersonId) ||
                input.requestedByPersonId <= 0)
        )
            throw new Error('Niepoprawny identyfikator zlecającego');

        let finOutboxIds: number[] = [];
        await ToolsDb.transaction<void>(async (conn) => {
            if (input.state) {
                await this.repository.upsertState(conn, {
                    ...input.state,
                    personId: input.personId,
                });
                // PE6 / EAG_FIN-5: stan SB decyduje, czy klucz agenta działa też w FIN i FIDmanie - dostają aktualny skrót (albo null).
                finOutboxIds = await this.enqueueFinRefresh(conn, input.personId);
            }
            await this.events.append(conn, {
                personId: input.personId,
                actionCode: input.actionCode,
                resultCode: input.resultCode,
                requestedByPersonId: input.requestedByPersonId,
                note: input.note,
            });
            // Blokada i odebranie: razem z tokenem (upsertState) znikają szyfrogramy haseł osoby.
            // Bez zmiany stanu (FAILED) nic się nie dzieje - stan i hasła zostają jak były.
            if (input.state && TOKEN_CLEARING_STATUSES.includes(input.state.statusCode)) {
                const removed = await this.secrets.remove(conn, input.personId);
                if (removed.length)
                    await this.events.append(conn, {
                        personId: input.personId,
                        actionCode: 'TAKE_SECRET',
                        resultCode: 'OK',
                        requestedByPersonId: input.requestedByPersonId,
                        note: `Odebrane razem z ${input.state.statusCode === 'BLOCKED' ? 'blokadą' : 'odebraniem'} dostępu do SB: ${removed.map(describeSecretName).join(', ')}. ${CHANGE_SOURCE_PASSWORD}`,
                    });
            }
        });
        await this.deliverFinRefresh(finOutboxIds);
        this.reconcileMailboxPasswords();
    }

    /**
     * SKO-2: zmiana haseł skrzynek po utracie dostępu, w tle poza ścieżką żądania (jedna wisząca skrzynka nie blokuje
     * odpowiedzi ani kolejnych skrzynek); niepowodzenia skrzynek zgłasza reconcile, błąd całego przebiegu idzie do logu.
     */
    private static reconcileMailboxPasswords(): void {
        void MailboxPasswordService.reconcile().catch((error) => console.error('[SKO] uzgodnienie haseł skrzynek:', error?.message));
    }

    /** PE6 (FIN) i EAG_FIN-5 (FIDman): konto osoby z aktualnym skrótem klucza agenta do każdego odbiorcy, u którego ma dostęp. */
    private static async enqueueFinRefresh(conn: Parameters<typeof enqueueFinUserRefresh>[0], personId: number): Promise<number[]> {
        const persons = new PersonRepository();
        const load = (c: typeof conn, id: number) => persons.getFidmanUserSourceInConn(c, id);
        const ids = [
            await enqueueFinUserRefresh(conn, personId, load),
            await enqueueFinUserRefresh(conn, personId, load, 'fidman'),
        ];
        return ids.filter((id): id is number => id !== undefined);
    }

    /** Dostawa po commicie nigdy nie wywraca zmiany w Dostępach SB (ponowi ją kolejka); awaria jednego odbiorcy nie blokuje drugiego. */
    private static async deliverFinRefresh(outboxIds: number[]): Promise<void> {
        for (const outboxId of outboxIds)
            await tryDeliverAfterCommit(outboxId).catch((err) => console.error('[FIN/FIDman] post-commit (Dostępy SB):', err));
    }

    /** Opis poziomów do historii: po ludzku, bez sekretów. */
    static describeLevels(levels: SbAccessLevels): string {
        const repos = { none: 'brak', read: 'odczyt', write: 'zapis' }[levels.repos];
        const psDb = { none: 'brak', ro: 'odczyt', rw: 'zapis' }[levels.psDb];
        const mail = levels.mail.length ? levels.mail.join(', ') : 'brak';
        return `repozytoria: ${repos}; baza PS: ${psDb}; poczta: ${mail}`;
    }

    /** Zmiana poziomów osoby z wpisem w rejestrze; poziomy i zdarzenie w jednej transakcji. */
    static async setLevels(
        personId: number,
        levels: SbAccessLevels,
        requestedByPersonId: number,
        /** Żądanie bez pola `drive` (poziom wycofany z ekranu, AGD K2): zostaje zapisana wartość. */
        keepDrive = false,
        /** Poziomy, które widział ekran przed zmianą; inne niż w bazie = ktoś zmienił w międzyczasie (409). */
        expectedLevels?: SbAccessLevels,
    ): Promise<SbAccessRecord> {
        if (levels.mail.length) {
            const known = new Set((await this.mailboxes.find()).map((mailbox) => mailbox.code));
            const unknown = levels.mail.filter((code) => !known.has(code));
            if (unknown.length)
                throw new SbAccessError(400, `Skrzynki spoza spisu w PS: ${unknown.join(', ')}.`);
        }
        // Hasła, których nowe uprawnienia już nie dają, wypadają w tej samej transakcji. Listę
        // liczymy pod blokadą wiersza osoby (jak giveSecret), żeby równoległe udostępnienie
        // według starych poziomów nie zostawiło hasła spoza nowych uprawnień.
        await ToolsDb.transaction<void>(async (conn) => {
            const current = await this.repository.getByPersonId(personId, conn, true);
            if (!current)
                throw new SbAccessError(404, 'Osoba nie ma wpisu dostępu do Second Brain.');
            if (expectedLevels && !sameLevels(expectedLevels, current.levels, !keepDrive))
                throw new SbAccessError(
                    409,
                    `Ktoś zmienił te uprawnienia, gdy ekran był otwarty (teraz: ${this.describeLevels(current.levels)}). Nic nie zapisano. Wybierz osobę ponownie i ustaw uprawnienia jeszcze raz.`,
                );
            if (keepDrive && current.levels) levels = { ...levels, drive: current.levels.drive };
            const expected = await this.expectedSecrets(personId, levels);
            const stale = (await this.secrets.listByPersonId(personId, conn))
                .map((secret) => secret.name)
                .filter((name) => !expected.includes(name));
            if (!(await this.repository.setLevels(conn, personId, levels)))
                throw new SbAccessError(404, 'Osoba nie ma wpisu dostępu do Second Brain.');
            await this.events.append(conn, {
                personId,
                actionCode: 'SET_LEVELS',
                resultCode: 'OK',
                requestedByPersonId,
                note: this.describeLevels(levels),
            });
            const removed = await this.secrets.remove(conn, personId, stale);
            if (removed.length)
                await this.events.append(conn, {
                    personId,
                    actionCode: 'TAKE_SECRET',
                    resultCode: 'OK',
                    requestedByPersonId,
                    note: `Odebrane razem z uprawnieniem: ${removed.map(describeSecretName).join(', ')}. ${CHANGE_SOURCE_PASSWORD}`,
                });
        });
        this.reconcileMailboxPasswords();
        const record = (await this.repository.getByPersonId(personId))!;
        try {
            await this.syncProjectsTeam(record);
        } catch (error) {
            throw new SbAccessError(
                502,
                sanitizeNote(
                    `Poziomy zapisane, ale zapis do repozytorium projektów na GitHubie nie został zmieniony (${errorText(error)}). Zapisz poziomy ponownie.`,
                ),
            );
        }
        return record;
    }

    /**
     * "repozytoria: zapis" = konto GitHub osoby w zespole SB_PROJECTS_TEAM; każdy inny poziom albo
     * stan inny niż ACTIVE = poza zespołem. Bez przypisanego konta nie ma kogo dodać - nadrobi to
     * przypisanie konta (linkGithub woła tę samą funkcję). Powtórka bez skutku.
     */
    private static async syncProjectsTeam(record: SbAccessRecord): Promise<void> {
        if (!record.githubLogin) return;
        const github = this.github();
        if (record.statusCode === 'ACTIVE' && record.levels.repos === 'write')
            await github.addTeamMember(SB_PROJECTS_TEAM, record.githubLogin);
        else await github.removeTeamMember(SB_PROJECTS_TEAM, record.githubLogin);
    }

    /** Rejestr z odciskiem klucza i stanem haseł (nazwy oczekiwane i udostępnione); bez szyfrogramów. */
    static async list(): Promise<SbAccessRecord[]> {
        this.reconcileMailboxPasswords();
        const [records, names, rows, registry] = await Promise.all([
            this.repository.list(),
            this.secrets.listNames(),
            this.mailboxes.findWithAssignees(),
            this.mailboxes.find(),
        ]);
        return Promise.all(records.map(async (record) => {
            const expected = await this.expectedSecrets(record.personId, record.levels, rows, registry);
            const given = names
                .filter((row) => row.personId === record.personId && expected.includes(row.name))
                .map((row) => row.name);
            return {
                ...record,
                ...this.keyView(record.publicKeyJwk ?? null),
                secretsExpected: expected,
                secretsGiven: given,
            };
        }));
    }

    private static keyView(jwk: SbPublicKeyJwk | null | undefined) {
        const thumbprint = jwk ? keyThumbprint(jwk) : null;
        return {
            keyThumbprint: thumbprint,
            keyFingerprint: thumbprint ? displayFingerprint(thumbprint) : null,
        };
    }

    // ------------------------------------------------ hasła szyfrowane (SBD-2)

    /**
     * Osoba żądania "me": z sesji przeglądarki albo z tokenu urządzenia (instalator SB bez
     * przeglądarki). Sesja wygrywa. W obu drogach tylko wpis zaproszony albo aktywny i aktywne
     * konto w PS; osoby nigdy nie bierze się z treści żądania.
     */
    static async resolveSelf(
        userData: UserData | null | undefined,
        deviceToken: unknown,
    ): Promise<SbAccessRecord> {
        let record: SbAccessRecord | null;
        if (userData?.enviId) {
            record = await this.repository.getByPersonId(userData.enviId);
        } else {
            const hash = deviceTokenHash(deviceToken);
            if (!hash) throw new SbAccessError(401, 'Użytkownik niezalogowany');
            record = await this.repository.getByDeviceTokenHash(hash);
            if (!record) throw new SbAccessError(401, 'Użytkownik niezalogowany');
        }
        const account = record && (await this.repository.getPersonAccount(record.personId));
        if (
            !record ||
            !account?.isActive ||
            (record.statusCode !== 'INVITED' && record.statusCode !== 'ACTIVE')
        )
            throw new SbAccessError(403, 'Brak dostępu do Second Brain.');
        return record;
    }

    /**
     * Klucz publiczny komputera osoby. Ten sam klucz ponownie = bez zmian. Inny klucz kasuje
     * wszystkie szyfrogramy osoby (stary klucz prywatny ich już nie dotyczy) i zapisuje SET_KEY.
     */
    static async setOwnPublicKey(
        record: SbAccessRecord,
        jwk: SbPublicKeyJwk,
    ): Promise<{ changed: boolean; keyThumbprint: string; keyFingerprint: string; removedSecrets: number }> {
        const thumbprint = keyThumbprint(jwk);
        const view = { keyThumbprint: thumbprint, keyFingerprint: displayFingerprint(thumbprint) };
        if (record.publicKeyJwk && keyThumbprint(record.publicKeyJwk) === thumbprint)
            return { changed: false, ...view, removedSecrets: 0 };
        let removed: string[] = [];
        await ToolsDb.transaction<void>(async (conn) => {
            await this.repository.setPublicKey(conn, record.personId, jwk);
            removed = await this.secrets.remove(conn, record.personId);
            await this.events.append(conn, {
                personId: record.personId,
                actionCode: 'SET_KEY',
                resultCode: 'OK',
                requestedByPersonId: record.personId,
                note: `Klucz komputera ${view.keyFingerprint}.${removed.length ? ` Usunięte hasła zaszyfrowane starym kluczem: ${removed.map(describeSecretName).join(', ')} - udostępnij je ponownie.` : ''}`,
            });
        });
        return { changed: true, ...view, removedSecrets: removed.length };
    }

    /**
     * Skrót osobistego klucza agenta (SBZ-1). Instalator przysyła tylko skrót; ten sam skrót
     * ponownie = bez zmian. Klucz działa dopiero przy ACTIVE i "baza PS: zapis" (sbAgentKeyAuth),
     * więc rejestracja nie wymaga poziomu: admin może go nadać później.
     */
    static async setOwnAgentKey(record: SbAccessRecord, hash: string): Promise<{ changed: boolean }> {
        if ((await this.repository.getAgentKeyHash(record.personId)) === hash) return { changed: false };
        let finOutboxIds: number[] = [];
        await ToolsDb.transaction<void>(async (conn) => {
            if (!(await this.repository.setAgentKeyHash(conn, record.personId, hash)))
                throw new SbAccessError(409, 'Ten klucz agenta jest już zarejestrowany. Wylosuj nowy.');
            finOutboxIds = await this.enqueueFinRefresh(conn, record.personId);
            await this.events.append(conn, {
                personId: record.personId,
                actionCode: 'SET_AGENT_KEY',
                resultCode: 'OK',
                requestedByPersonId: record.personId,
                note: 'Nowy klucz agenta z komputera osoby, poprzedni unieważniony.',
            });
        });
        await this.deliverFinRefresh(finOutboxIds);
        return { changed: true };
    }

    /** Własne szyfrogramy (tylko te, które wynikają z bieżących uprawnień). */
    static async listOwnSecrets(record: SbAccessRecord) {
        this.reconcileMailboxPasswords();
        // Wydaje bieżącą wersję; hasło zmienione przez uzgodnienie w tle dojdzie przy następnym pobraniu.
        await MailboxPasswordService.issue(record).catch((error) => console.error('[SKO] wydanie haseł skrzynek:', error?.message));
        const expected = await this.expectedSecrets(record.personId, record.levels);
        const secrets = record.publicKeyJwk
            ? (await this.secrets.listByPersonId(record.personId)).filter((secret) =>
                  expected.includes(secret.name),
              )
            : [];
        return {
            ...this.keyView(record.publicKeyJwk ?? null),
            secrets: secrets.map((secret) => ({
                name: secret.name,
                ciphertext: secret.ciphertext,
                updatedAt: secret.updatedAt,
            })),
        };
    }

    /**
     * Admin udostępnia hasło jako szyfrogram. `thumbprint` = odcisk klucza, którym przeglądarka
     * szyfrowała; inny niż bieżący (klucz zmieniono w międzyczasie) = 409, bo taki szyfrogram
     * byłby nie do odczytania. Sprawdzenie i zapis pod blokadą wiersza osoby.
     */
    static async giveSecret(
        personId: number,
        name: string,
        ciphertext: string,
        thumbprint: string,
        requestedByPersonId: number,
    ): Promise<{ name: string; given: true }> {
        await ToolsDb.transaction<void>(async (conn) => {
            const record = await this.repository.getByPersonId(personId, conn, true);
            if (!record || (record.statusCode !== 'INVITED' && record.statusCode !== 'ACTIVE'))
                throw new SbAccessError(409, 'Osoba nie ma aktywnego dostępu do Second Brain.');
            if (!record.publicKeyJwk)
                throw new SbAccessError(409, 'Brak klucza komputera - hasło da się udostępnić dopiero po uruchomieniu instalatora u pracownika.');
            if (keyThumbprint(record.publicKeyJwk) !== thumbprint)
                throw new SbAccessError(409, 'Klucz komputera pracownika zmienił się. Odśwież stronę i udostępnij hasło ponownie.');
            if (!(await this.expectedSecrets(record.personId, record.levels)).includes(name))
                throw new SbAccessError(409, 'Uprawnienia tej osoby nie obejmują tego hasła.');
            if (await this.isManagedMailboxSecret(name))
                throw new SbAccessError(409, 'Hasło tej skrzynki PS wydaje komputerowi sam - nie udostępnia się go ręcznie.');
            await this.secrets.upsert(conn, personId, name, ciphertext, requestedByPersonId);
            await this.events.append(conn, {
                personId,
                actionCode: 'GIVE_SECRET',
                resultCode: 'OK',
                requestedByPersonId,
                note: `Hasło: ${describeSecretName(name)}; klucz ${displayFingerprint(thumbprint)}.`,
            });
        });
        return { name, given: true };
    }

    static async takeSecret(
        personId: number,
        name: string,
        requestedByPersonId: number,
    ): Promise<{ name: string; given: false }> {
        const managed = await this.isManagedMailboxSecret(name);
        await ToolsDb.transaction<void>(async (conn) => {
            const removed = await this.secrets.remove(conn, personId, [name]);
            if (!removed.length)
                throw new SbAccessError(404, 'To hasło nie jest udostępnione tej osobie.');
            await this.events.append(conn, {
                personId,
                actionCode: 'TAKE_SECRET',
                resultCode: 'OK',
                requestedByPersonId,
                note: `Hasło: ${describeSecretName(name)}. ${managed ? MANAGED_MAILBOX_TAKEN : CHANGE_SOURCE_PASSWORD}`,
            });
        });
        return { name, given: false };
    }

    /** Hasło skrzynki, które PS wylicza i wydaje sam (SKO-2). */
    private static async isManagedMailboxSecret(name: string): Promise<boolean> {
        return (await this.mailboxes.find()).some((m) => m.passwordVersion != null && mailboxSecretName(m.code) === name);
    }

    // ------------------------------------------------ raport zdrowia komputera (SBD-4a)

    /**
     * Instalator przysyła raport o sobie (osoba z `resolveSelf`, nigdy z treści żądania).
     * Zapisujemy wyłącznie to, co przepuści biała lista; zapis czyści prośbę admina.
     * Bez wpisu w historii: raport przychodzi raz dziennie, a historia ma służyć decyzjom adminów.
     */
    static async recordOwnHealth(record: SbAccessRecord, rawBody: unknown): Promise<{ ok: true }> {
        await this.repository.saveHealthReport(record.personId, parseHealthReport(rawBody));
        return { ok: true };
    }

    /** Lekkie pytanie instalatora: czy admin prosi o świeży raport. */
    static async isOwnHealthRequested(record: SbAccessRecord) {
        const refreshRequested = await this.repository.isHealthRefreshRequested(record.personId);
        if (record.statusCode === 'ACTIVE' && record.levels.repos === 'write' && record.githubLogin) {
            // Błąd opcjonalnej identyfikacji autora nie może zatrzymać raportowania stanu.
            const account = await this.repository.getPersonAccount(record.personId).catch(() => {
                console.warn('[SB] Nie udało się odczytać autora Git. Przekazuję sam stan prośby o raport.');
                return null;
            });
            const email = account?.systemEmail?.trim();
            const name = account?.name?.trim();
            const surname = account?.surname?.trim();
            if (account?.isActive && account.personId === record.personId && name && surname &&
                email && !sameText(email, AGENT_SYSTEM_EMAIL)) {
                return {
                    refreshRequested,
                    gitAuthor: { login: record.githubLogin, name: `${name} ${surname}`, email },
                };
            }
        }
        return { refreshRequested };
    }

    /** Admin prosi o świeży raport; powtórna prośba, gdy jedna już czeka, nie dubluje zdarzenia. */
    static async requestHealthRefresh(
        personId: number,
        requestedByPersonId: number,
    ): Promise<{ requested: true; alreadyPending: boolean }> {
        let alreadyPending = false;
        await ToolsDb.transaction<void>(async (conn) => {
            const record = await this.repository.getByPersonId(personId, conn, true);
            if (!record || (record.statusCode !== 'INVITED' && record.statusCode !== 'ACTIVE'))
                throw new SbAccessError(409, 'Osoba nie ma aktywnego dostępu do Second Brain.');
            alreadyPending = await this.repository.requestHealthRefresh(conn, personId);
            if (!alreadyPending)
                await this.events.append(conn, {
                    personId,
                    actionCode: 'REQUEST_HEALTH',
                    resultCode: 'OK',
                    requestedByPersonId,
                    note: 'Prośba o świeży raport komputera; instalator dośle go przy najbliższym sprawdzeniu.',
                });
        });
        return { requested: true, alreadyPending };
    }

    /** Ostatni raport osoby jako plik do pobrania (nazwa z nazwiskiem i datą raportu). */
    static async healthReportFile(personId: number): Promise<{ fileName: string; content: object }> {
        const [health, account] = await Promise.all([
            this.repository.getHealth(personId),
            this.repository.getPersonAccount(personId),
        ]);
        if (!health?.report || !health.reportedAt || !account)
            throw new SbAccessError(404, 'Ta osoba nie przysłała jeszcze raportu z komputera.');
        return {
            fileName: healthReportFileName(account.surname, health.reportedAt),
            content: {
                person: { name: account.name, surname: account.surname },
                reportedAt: health.reportedAt,
                ...health.report,
            },
        };
    }

    /**
     * Nowy token urządzenia przy pobraniu paczki instalatora (poprzedni przestaje działać).
     * Jawny token dostaje tylko wołający, który wkłada go do paczki; w bazie zostaje skrót.
     */
    static async issueDeviceToken(personId: number): Promise<string> {
        const token = newDeviceToken();
        await ToolsDb.transaction<void>(async (conn) => {
            if (!(await this.repository.setDeviceTokenHash(conn, personId, deviceTokenHash(token)!)))
                throw new SbAccessError(409, 'Osoba nie ma wpisu dostępu do Second Brain.');
            await this.events.append(conn, {
                personId,
                actionCode: 'ISSUE_TOKEN',
                resultCode: 'OK',
                requestedByPersonId: personId,
                note: 'Pobranie instalatora: nowy token urządzenia, poprzedni unieważniony.',
            });
        });
        return token;
    }

    static getByPersonId(personId: number) {
        return this.repository.getByPersonId(personId);
    }

    static history(personId: number, limit?: number) {
        return this.events.listByPersonId(personId, limit);
    }

    static async requireConflictAdmin(personId: number) {
        const account = await this.repository.getPersonAccount(personId);
        if (!account?.isActive || account.systemRoleName !== 'ADMIN')
            throw new SbAccessError(403, 'Tylko administrator SB może rozstrzygać konflikty.');
    }

    static async listEag() {
        return (await EagAccessRepository.accounts()).map(eagEntry);
    }

    static async changeEag(user: UserData, personId: number, body: unknown) {
        const change = changeInput(body);
        await ToolsDb.transaction<void>(async (conn) => {
            if (!(await this.canManage(user, conn))) throw new SbAccessError(403, 'Brak uprawnień do zmiany EAG.');
            await EagAccessRepository.append(conn, personId, user.enviId, change);
        });
    }

    /**
     * Czy zalogowany zarządza dostępem do SB: rola z listy I znacznik przy osobie.
     * Rola i aktywność konta z BAZY, nie z sesji: sesja żyje do 30 dni, więc odebranie roli
     * kierownika nie może czekać na jej wygaśnięcie.
     */
    static async canManage(userData?: UserData | null, conn?: import('mysql2/promise').PoolConnection): Promise<boolean> {
        if (!userData?.enviId) return false;
        const account = conn ? await this.repository.getPersonAccount(userData.enviId, conn)
            : await this.repository.getPersonAccount(userData.enviId);
        if (!account?.isActive) return false;
        return this.canManageActiveAccount(userData.enviId, account.systemRoleName, conn);
    }

    static async canManageActiveAccount(personId: number, role: string | null | undefined, conn?: import('mysql2/promise').PoolConnection) {
        if (!SB_MANAGER_ROLES.includes(role as any)) return false;
        return conn ? StaffMemberRepository.hasSbAccessManagement(personId, conn)
            : StaffMemberRepository.hasSbAccessManagement(personId);
    }

    /** Dostęp do SB wynika z aktywnego konta i bieżącego wpisu w bazie, niezależnie od roli. */
    static async canSeeSb(userData?: UserData | null): Promise<boolean> {
        return (await this.getOwnSbView(userData)) !== null;
    }

    static async getOwnAccess(userData?: UserData | null): Promise<{
        canManage: boolean;
        canSeeSb: boolean;
        sb: SbOwnAccessView | null;
    }> {
        const canManage = await this.canManage(userData);
        const sb = await this.getOwnSbView(userData);
        return { canManage, canSeeSb: sb !== null, sb };
    }

    private static async getOwnSbView(
        userData?: UserData | null,
    ): Promise<SbOwnAccessView | null> {
        if (!userData?.enviId) return null;
        const account = await this.repository.getPersonAccount(userData.enviId);
        if (!account?.isActive) return null;
        const record = await this.repository.getByPersonId(userData.enviId);
        if (!record || (record.statusCode !== 'INVITED' && record.statusCode !== 'ACTIVE'))
            return null;
        return {
            status: record.statusCode,
            githubState: record.statusCode === 'INVITED'
                ? 'PENDING'
                : record.githubLogin ? 'LINKED' : 'UNLINKED',
            githubLogin: record.githubLogin,
            driveState: record.drivePermissionId || record.isGrantedManually ? 'READY' : 'MISSING',
            isGrantedManually: record.isGrantedManually,
        };
    }

    /** Kogo można dziś zaprosić: role wg D2, bez wpisu albo z dostępem odebranym. */
    static async listInviteCandidates(): Promise<SbPersonAccount[]> {
        const candidates =
            await this.repository.listInviteCandidates(SB_INVITABLE_ROLES);
        return candidates.filter(
            (candidate) => !sameText(candidate.systemEmail, AGENT_SYSTEM_EMAIL),
        );
    }

    /** Członkowie organizacji GitHub, których konta nie przypisano żadnej osobie. */
    static async listUnlinkedGithubMembers(): Promise<
        { login: string; profileUrl: string }[]
    > {
        const github = this.github();
        const [logins, records] = await Promise.all([
            github.listMemberLogins(),
            this.repository.list(),
        ]);
        const linked = new Set(
            records
                .map((record) => record.githubLogin?.toLowerCase())
                .filter(Boolean),
        );
        return logins
            .filter((login) => !linked.has(login.toLowerCase()))
            .map((login) => ({
                login,
                profileUrl: `https://github.com/${login}`,
            }));
    }

    static async invite(
        personId: number,
        requestedByPersonId: number,
    ): Promise<SbAccessOperationOutcome> {
        const github = this.github();
        const account = await this.requireInvitableAccount(personId);
        const record = await this.repository.getByPersonId(personId);
        assertOperationAllowed(
            'INVITE',
            record?.statusCode ?? null,
            !!record?.isGrantedManually,
        );
        return this.grant(github, 'INVITE', account, record, requestedByPersonId);
    }

    static async unblock(
        personId: number,
        requestedByPersonId: number,
    ): Promise<SbAccessOperationOutcome> {
        const github = this.github();
        const record = await this.repository.getByPersonId(personId);
        assertOperationAllowed(
            'UNBLOCK',
            record?.statusCode ?? null,
            !!record?.isGrantedManually,
        );
        const account = await this.requireInvitableAccount(personId);
        return this.grant(github, 'UNBLOCK', account, record, requestedByPersonId);
    }

    static block(personId: number, requestedByPersonId: number | null) {
        return this.withdraw('BLOCK', 'BLOCKED', personId, requestedByPersonId);
    }

    static revoke(personId: number, requestedByPersonId: number) {
        return this.withdraw('REVOKE', 'REVOKED', personId, requestedByPersonId);
    }

    /**
     * U2: wyłączone konto PS traci SB tą samą blokadą co z ekranu „Dostępy SB” (GitHub, dysk
     * SB.ENVI, skróty kluczy). Bez wpisu albo po odebraniu - nic do zdjęcia. Nigdy nie rzuca: konto
     * jest już wyłączone; niepełna blokada (też dostęp nadany ręcznie) idzie do zgłoszeń błędów.
     */
    static async blockAfterAccountDeactivation(
        personId: number,
        requestedByPersonId: number | null,
    ): Promise<void> {
        let problem: string | undefined;
        try {
            const record = await this.repository.getByPersonId(personId);
            if (!record || record.statusCode === 'REVOKED') return;
            const outcome = await this.block(personId, requestedByPersonId);
            if (outcome.result !== 'OK') problem = outcome.note;
        } catch (error) {
            problem = errorText(error);
        }
        if (!problem) return;
        const message = sanitizeNote(
            `[SB] Konto osoby ${personId} wyłączone w PS, ale blokada Second Brain nie jest pełna - dokończ na ekranie „Dostępy SB” albo ręcznie na GitHubie i Dysku: ${problem}`,
        );
        console.error(message);
        try {
            await ToolsMail.sendServerErrorReport(new Error(message));
        } catch {
            console.error('[SB] Nie udało się wysłać zgłoszenia o niepełnej blokadzie.');
        }
    }

    /**
     * Przypisanie konta GitHub do osoby, po sprawdzeniu w API, że konto jest członkiem
     * organizacji i nie jest przypisane nikomu innemu.
     *
     * AKTYWACJA (zaproszony -> aktywny) DZIEJE SIĘ TUTAJ, nie przy odczycie listy: tylko tu
     * wiadomo, które konto należy do osoby (zaproszenie po e-mailu nie zdradza, kto je przyjął),
     * a członkostwo i tak jest sprawdzane. Lista zostaje zwykłym odczytem bazy, bez wywołań
     * GitHuba i bez zapisów przy GET. Ponowne przypisanie tego samego konta = "sprawdź jeszcze
     * raz" (np. po odblokowaniu i przyjęciu nowego zaproszenia).
     *
     * `mode: 'self'` - osoba dla siebie (strona SB, B4): tylko własny wpis w stanie zaproszony
     * albo aktywny, bez podmiany już przypisanego innego konta i dopiero wtedy, gdy jej własne
     * zaproszenie zniknęło z oczekujących (czyli ktoś je przyjął). Odmowa "nie członek" i
     * "przypisane komuś" ma JEDNO brzmienie, żeby trasa nie służyła do sprawdzania cudzych kont.
     * ZNANE OGRANICZENIE: API organizacji nie dowodzi, że konto należy do tej osoby (zaproszenie
     * po e-mailu nie mówi, kto je przyjął) - pełny dowód dałoby dopiero logowanie OAuth GitHub (B4).
     * `mode: 'manager'` - kierownik z uprawnieniem, także dla wpisu zablokowanego/odebranego
     * (żeby dokończyć zdjęcie dostępu).
     */
    static async linkGithub(
        personId: number,
        requestedLogin: string,
        requestedByPersonId: number,
        mode: 'self' | 'manager',
    ): Promise<SbAccessOperationOutcome> {
        const github = this.github();
        const record = await this.repository.getByPersonId(personId);
        if (!record)
            throw new SbAccessError(
                409,
                mode === 'self'
                    ? 'Nie masz zaproszenia do SB - poproś przełożonego.'
                    : 'Osoba nie ma wpisu w rejestrze SB - najpierw ją zaproś.',
            );
        if (record.isGrantedManually)
            throw new SbAccessError(
                409,
                'Ten dostęp nadano ręcznie przed uruchomieniem modułu - moduł go nie zmienia.',
            );
        if (mode === 'self') {
            if (record.statusCode !== 'INVITED' && record.statusCode !== 'ACTIVE')
                throw new SbAccessError(
                    409,
                    'Twój dostęp do SB jest zablokowany albo odebrany - poproś przełożonego.',
                );
            if (record.githubLogin && !sameText(record.githubLogin, requestedLogin))
                throw new SbAccessError(
                    409,
                    `Masz już przypisane konto GitHub ${record.githubLogin}. Zmianę konta zleć przełożonemu.`,
                );
        }

        const failLink = async (error: unknown): Promise<never> => {
            const note = sanitizeNote(
                `Nie udało się sprawdzić konta GitHub ${requestedLogin}: ${errorText(error)}`,
            );
            await this.recordTransition({
                personId,
                actionCode: 'LINK_GITHUB',
                resultCode: 'FAILED',
                requestedByPersonId,
                note,
            });
            throw new SbAccessError(502, note);
        };

        // Czy własne zaproszenie osoby (zapamiętany numer albo zaproszenie na jej adres) czeka.
        const account = await this.repository.getPersonAccount(personId);
        let pending: GithubInvitation[] = [];
        try {
            pending = await github.listPendingInvitations();
        } catch (error) {
            await failLink(error);
        }
        const ownInvitationWaiting = pending.some(
            (invitation) =>
                (record.githubInvitationId != null &&
                    invitation.id === record.githubInvitationId) ||
                sameText(invitation.email, account?.systemEmail),
        );
        if (mode === 'self') {
            if (ownInvitationWaiting)
                throw new SbAccessError(
                    409,
                    'Twoje zaproszenie do organizacji ENVI na GitHubie jeszcze czeka - przyjmij je (Join) i spróbuj ponownie.',
                );
        }

        let membership: GithubMembership | null = null;
        try {
            membership = await github.getMembership(requestedLogin);
        } catch (error) {
            await failLink(error);
        }
        const isMember = !!membership && membership.state === 'active';
        const login = membership?.login ?? requestedLogin;
        const owner = isMember
            ? await this.repository.getByGithubLogin(login)
            : null;
        const takenByOther = !!owner && owner.personId !== personId;
        if (mode === 'self' && (!isMember || takenByOther))
            throw new SbAccessError(422, SELF_LINK_REFUSAL);
        if (!isMember)
            throw new SbAccessError(
                422,
                `Konto GitHub ${requestedLogin} nie jest członkiem organizacji ENVI - najpierw trzeba przyjąć zaproszenie.`,
            );
        if (takenByOther)
            throw new SbAccessError(
                409,
                `Konto GitHub ${login} jest przypisane innej osobie.`,
            );

        const notes: string[] = [];
        if (!sameText(record.githubLogin, login)) {
            const note = record.githubLogin
                ? `Przypisano konto GitHub ${login} (zamiast ${record.githubLogin})`
                : `Przypisano konto GitHub ${login}`;
            try {
                await this.recordTransition({
                    personId,
                    actionCode: 'LINK_GITHUB',
                    resultCode: 'OK',
                    requestedByPersonId,
                    note,
                    state: { statusCode: record.statusCode, githubLogin: login },
                });
            } catch (error) {
                // Wyścig dwóch przypisań tego samego konta: UNIQUE na GithubLogin.
                if ((error as any)?.code === 'ER_DUP_ENTRY')
                    throw mode === 'self'
                        ? new SbAccessError(422, SELF_LINK_REFUSAL)
                        : new SbAccessError(
                              409,
                              `Konto GitHub ${login} jest przypisane innej osobie.`,
                          );
                throw error;
            }
            notes.push(note);
        }
        if (record.statusCode === 'INVITED') {
            const note = `Konto GitHub ${login} jest członkiem organizacji - zaproszenie przyjęte`;
            await this.recordTransition({
                personId,
                actionCode: 'ACTIVATE',
                resultCode: 'OK',
                requestedByPersonId,
                note,
                // Zaproszenie, które już nie czeka, zostało "zużyte" przez to konto - numer nie
                // jest już potrzebny, a zostawiony kazałby blokadzie podejrzewać inne konto.
                state: {
                    statusCode: 'ACTIVE',
                    githubInvitationId: ownInvitationWaiting ? undefined : null,
                },
            });
            notes.push(note);
        }
        const linked = await this.repository.getByPersonId(personId);
        if (linked?.levels.repos === 'write')
            try {
                await this.syncProjectsTeam(linked);
            } catch (error) {
                notes.push(
                    sanitizeNote(
                        `Zapis do repozytorium projektów nie nadany (${errorText(error)}) - zapisz poziomy ponownie`,
                    ),
                );
            }
        return {
            result: 'OK',
            note: notes.length ? notes.join('; ') : 'Bez zmian: konto już przypisane',
            state: await this.repository.getByPersonId(personId),
        };
    }

    // ---------------------------------------------------------------- wnętrze

    /** Token GitHub albo odmowa "funkcja nieskonfigurowana" - przed czymkolwiek innym. */
    private static github(): SbGithubGateway {
        const token = process.env[SB_GITHUB_TOKEN_ENV]?.trim();
        if (!token) throw new SbAccessError(503, NOT_CONFIGURED_MESSAGE);
        return new SbGithubGateway(token);
    }

    /** Konto, które wolno zaprosić: istnieje, aktywne, z adresem logowania, rola wg D2. */
    private static async requireInvitableAccount(
        personId: number,
    ): Promise<SbPersonAccount & { systemEmail: string }> {
        const account = await this.repository.getPersonAccount(personId);
        if (!account) throw new SbAccessError(404, 'Nie ma takiej osoby.');
        if (!account.isActive || !account.systemEmail)
            throw new SbAccessError(
                422,
                'Osoba nie ma aktywnego konta w PS z adresem logowania - nie ma dokąd wysłać zaproszenia.',
            );
        // Konto agenta ma rolę ENVI_EMPLOYEE, ale to tożsamość techniczna, nie człowiek.
        if (
            !SB_INVITABLE_ROLES.includes(account.systemRoleName as any) ||
            sameText(account.systemEmail, AGENT_SYSTEM_EMAIL)
        )
            throw new SbAccessError(
                422,
                'Do SB można zaprosić tylko pracownika albo kierownika ENVI.',
            );
        return account as SbPersonAccount & { systemEmail: string };
    }

    /** Zaproszenie albo odblokowanie: GitHub + Dysk, potem jeden zapis. */
    private static async grant(
        github: SbGithubGateway,
        action: Extract<SbAccessAction, 'INVITE' | 'UNBLOCK'>,
        account: SbPersonAccount & { systemEmail: string },
        record: SbAccessRecord | null,
        requestedByPersonId: number,
    ): Promise<SbAccessOperationOutcome> {
        const email = account.systemEmail;
        const gh = await this.ensureGithubInvitation(github, email, record);
        const dr = await this.ensureDriveReader(email, record);
        const result = combineResult([gh, dr]);
        const state: SbAccessStateInput | undefined =
            result === 'FAILED'
                ? undefined
                : {
                      statusCode: gh.isMember ? 'ACTIVE' : 'INVITED',
                      githubInvitationId: gh.invitationId,
                      drivePermissionId: dr.permissionId,
                  };
        return this.finish(account.personId, action, result, [gh, dr], state, requestedByPersonId);
    }

    /** Blokada albo odebranie: zdjęcie tego, co nadał moduł, potem jeden zapis. */
    private static async withdraw(
        action: Extract<SbAccessAction, 'BLOCK' | 'REVOKE'>,
        target: Extract<SbAccessStatus, 'BLOCKED' | 'REVOKED'>,
        personId: number,
        requestedByPersonId: number | null,
    ): Promise<SbAccessOperationOutcome> {
        const github = this.github();
        const record = await this.repository.getByPersonId(personId);
        assertOperationAllowed(
            action,
            record?.statusCode ?? null,
            !!record?.isGrantedManually,
        );
        const current = record as SbAccessRecord;
        const account = await this.repository.getPersonAccount(personId);
        const email = account?.systemEmail ?? null;
        const gh = await this.removeGithub(github, current, email);
        const dr = await this.removeDrive(current, email);
        const result = combineResult([gh, dr]);
        const state: SbAccessStateInput | undefined =
            result === 'FAILED'
                ? undefined
                : {
                      statusCode: target,
                      githubInvitationId: gh.invitationId,
                      drivePermissionId: dr.permissionId,
                  };
        return this.finish(personId, action, result, [gh, dr], state, requestedByPersonId);
    }

    private static async finish(
        personId: number,
        action: SbAccessAction,
        result: SbAccessOperationOutcome['result'],
        parts: PartOutcome[],
        state: SbAccessStateInput | undefined,
        requestedByPersonId: number | null,
    ): Promise<SbAccessOperationOutcome> {
        const note = sanitizeNote(parts.map((part) => part.note).join('; '));
        try {
            await this.recordTransition({
                personId,
                actionCode: action,
                resultCode: result,
                requestedByPersonId,
                note,
                state,
            });
        } catch (error) {
            // Zmiany zewnętrzne już zaszły - brak zapisu musi być głośny (500 + raport).
            throw new Error(
                sanitizeNote(
                    `Operacja SB wykonana na GitHubie/Dysku, ale zapis w rejestrze się nie powiódł (${errorText(error)}). Wynik: ${note}`,
                ),
            );
        }
        return {
            result,
            note,
            state: await this.repository.getByPersonId(personId),
        };
    }

    private static async ensureGithubInvitation(
        github: SbGithubGateway,
        email: string,
        record: SbAccessRecord | null,
    ): Promise<GithubPart> {
        try {
            if (record?.githubLogin) {
                const membership = await github.getMembership(record.githubLogin);
                if (membership?.state === 'active')
                    return {
                        ok: true,
                        isMember: true,
                        invitationId: null,
                        note: `GitHub: konto ${membership.login} jest już członkiem organizacji`,
                    };
            }
            const pending = await github.listPendingInvitations();
            const waiting = pending.find(
                (invitation) =>
                    (record?.githubInvitationId != null &&
                        invitation.id === record.githubInvitationId) ||
                    sameText(invitation.email, email),
            );
            if (waiting)
                return {
                    ok: true,
                    invitationId: waiting.id,
                    note: 'GitHub: zaproszenie już czeka na przyjęcie',
                };
            const invitation = await github.inviteByEmail(email);
            return {
                ok: true,
                invitationId: invitation.id,
                note: `GitHub: wysłano zaproszenie na ${email}`,
            };
        } catch (error) {
            if (isAlreadyMemberError(error))
                return {
                    ok: false,
                    note: `GitHub: adres ${email} należy do konta, które już jest członkiem organizacji - przypisz to konto (lista członków bez przypisania), nowe zaproszenie nie jest potrzebne`,
                };
            return { ok: false, note: `GitHub: błąd - ${errorText(error)}` };
        }
    }

    private static async ensureDriveReader(
        email: string,
        record: SbAccessRecord | null,
    ): Promise<DrivePart> {
        try {
            if (record?.drivePermissionId) {
                const permission = await SbDriveGateway.getPermission(
                    record.drivePermissionId,
                );
                if (permission)
                    return {
                        ok: true,
                        permissionId: permission.id,
                        note: 'Dysk: uprawnienie do SB.ENVI już jest',
                    };
            }
            const existing = await SbDriveGateway.findPermissionByEmail(email);
            if (existing)
                // Nadane poza modułem: nie przejmujemy, więc blokada go nie zdejmie.
                return {
                    ok: true,
                    permissionId: null,
                    note: `Dysk: adres ma już uprawnienie do SB.ENVI nadane poza modułem (rola: ${existing.role}) - moduł go nie zdejmie`,
                };
            const permissionId = await SbDriveGateway.grantReader(email);
            return {
                ok: true,
                permissionId,
                note: 'Dysk: nadano czytelnika SB.ENVI',
            };
        } catch (error) {
            return { ok: false, note: `Dysk: błąd - ${errorText(error)}` };
        }
    }

    private static async removeGithub(
        github: SbGithubGateway,
        record: SbAccessRecord,
        email: string | null,
    ): Promise<GithubPart> {
        try {
            const notes: string[] = [];
            const pending = await github.listPendingInvitations();
            const toCancel = pending.filter(
                (invitation) =>
                    (record.githubInvitationId != null &&
                        invitation.id === record.githubInvitationId) ||
                    sameText(invitation.email, email),
            );
            const cancelledIds: number[] = [];
            for (const invitation of toCancel) {
                if (await github.cancelInvitation(invitation.id)) {
                    cancelledIds.push(invitation.id);
                    notes.push('anulowano oczekujące zaproszenie');
                } else notes.push('zaproszenie zniknęło przed anulowaniem');
            }
            // Zapamiętane zaproszenie, którego NIE anulował ten przebieg: przyjęte albo wygasłe.
            const storedInvitationGone =
                record.githubInvitationId != null &&
                !cancelledIds.includes(record.githubInvitationId);

            if (record.githubLogin) {
                const membership = await github.getMembership(record.githubLogin);
                if (!membership && storedInvitationGone)
                    // Np. odblokowanie wysłało zaproszenie e-mailem, a osoba przyjęła je INNYM
                    // kontem: przypisany login nie jest członkiem, ale ktoś mógł wejść.
                    return {
                        ok: false,
                        note: `GitHub: ${[
                            ...notes,
                            `zaproszenie nie czeka już na przyjęcie, a przypisane konto ${record.githubLogin} nie jest członkiem organizacji - zaproszenie mogło zostać przyjęte innym kontem. Przypisz aktualne konto GitHub i powtórz.`,
                        ].join(', ')}`,
                    };
                if (!membership)
                    notes.push(`konto ${record.githubLogin} nie jest członkiem organizacji`);
                else if (membership.role === 'admin')
                    return {
                        ok: false,
                        note: `GitHub: ${[
                            ...notes,
                            `konto ${membership.login} jest właścicielem organizacji - moduł go nie usuwa`,
                        ].join(', ')}`,
                    };
                else {
                    await github.removeMembership(record.githubLogin);
                    notes.push(`usunięto konto ${membership.login} z organizacji`);
                }
            } else if (storedInvitationGone) {
                // Zaproszenie po e-mailu zniknęło: przyjęte albo wygasło. Nie wiadomo, które
                // konto usunąć - nie udajemy sukcesu. Identyfikator zostaje do powtórki.
                return {
                    ok: false,
                    note: `GitHub: ${[
                        ...notes,
                        'zaproszenie nie czeka już na przyjęcie, a konto GitHub nie jest przypisane - nie wiadomo, kogo usunąć z organizacji. Przypisz konto GitHub i powtórz.',
                    ].join(', ')}`,
                };
            }
            return {
                ok: true,
                invitationId: null,
                note: `GitHub: ${notes.length ? notes.join(', ') : 'nic do zdjęcia'}`,
            };
        } catch (error) {
            return { ok: false, note: `GitHub: błąd - ${errorText(error)}` };
        }
    }

    private static async removeDrive(
        record: SbAccessRecord,
        email: string | null,
    ): Promise<DrivePart> {
        try {
            if (record.drivePermissionId) {
                const permission = await SbDriveGateway.getPermission(
                    record.drivePermissionId,
                );
                if (!permission)
                    return {
                        ok: true,
                        permissionId: null,
                        note: 'Dysk: uprawnienia już nie było',
                    };
                if (permission.role !== 'reader')
                    return {
                        ok: false,
                        note: `Dysk: uprawnienie zmieniono ręcznie na rolę ${permission.role} - moduł go nie zdejmuje`,
                    };
                await SbDriveGateway.deletePermission(permission.id);
                return {
                    ok: true,
                    permissionId: null,
                    note: 'Dysk: usunięto czytelnika SB.ENVI',
                };
            }
            const existing = email
                ? await SbDriveGateway.findPermissionByEmail(email)
                : null;
            if (existing)
                return {
                    ok: false,
                    note: `Dysk: adres ma uprawnienie do SB.ENVI nadane poza modułem (rola: ${existing.role}) - moduł go nie zdejmuje, zdejmij ręcznie`,
                };
            return { ok: true, note: 'Dysk: nic do zdjęcia' };
        } catch (error) {
            return { ok: false, note: `Dysk: błąd - ${errorText(error)}` };
        }
    }
}
