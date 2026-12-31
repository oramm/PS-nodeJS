import Person from './Person';
import { UserData } from '../types/sessionTypes';
import SessionRevoker from '../setup/Sessions/SessionRevoker';
import SbAccessController from '../sbAccess/SbAccessController';
import ChatSpacesController from '../contracts/chatSpaces/ChatSpacesController';
import PersonAccountEventsController from './accountEvents/PersonAccountEventsController';
import { PROJECT_SCOPED_ROLES } from '../setup/Sessions/projectScopedPolicy';
import PersonRepository, { PersonsSearchParams } from './PersonRepository';
import PersonReferencesRepository from './personReferences/PersonReferencesRepository';
import PersonDeleteBlockedError from './personReferences/PersonDeleteBlockedError';
import { BadRequestError } from './projectAssignments/ProjectScopeGuard';
import { PersonAccountV2Payload, PersonProfileV2Payload } from '../types/types';
import BaseController from '../controllers/BaseController';
import { OAuth2Client } from 'google-auth-library';
import mysql from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';
import ToolsMail from '../tools/ToolsMail';
import StaffMemberRepository from '../staff/StaffMemberRepository';
import Setup from '../setup/Setup';
import {
    enqueueFidmanUserPush,
    enqueueFidmanPersonnelForPerson,
    enqueueFinUserRefresh,
    validateFidmanUserSource,
    tryDeliverAfterCommit as tryDeliverFidmanAfterCommit,
    type FidmanUserSource,
} from '../contracts/fidmanSync/FidmanSync';

export type { PersonsSearchParams };

/**
 * Odmowa zapisu z powodu danych, nie awaria serwera. `status` sprawia, że globalny handler
 * w src/index.ts odda 400 z tym komunikatem, zamiast 500 z mailem-raportem do zespołu.
 */
class PersonAccountValidationError extends Error {
    readonly status = 400;
    constructor(message: string) {
        super(message);
        this.name = 'PersonAccountValidationError';
        Object.setPrototypeOf(this, PersonAccountValidationError.prototype);
    }
}

export default class PersonsController extends BaseController<
    Person,
    PersonRepository
> {
    private static instance: PersonsController;

    // ponytail: fallback gdy caller nie przesle _fieldsToUpdate (stare formularze) -
    // bez tego getPersonsWriteFields/getAccountWriteFields ciszej zwracaja [] i nic sie nie zapisuje
    //
    // PER-2: pola konta (systemRoleId, systemEmail) wypadly z tej listy. Konto ma jedna droge
    // zapisu - upsertPersonAccountV2 - bo tylko ona uniewaznia sesje po zmianie roli, zaklada
    // domyslne flagi i kolejkuje push do FIDmana. Trasa edycji osoby pisala je rownolegle,
    // czym rozjechala role u 6 osob na produkcji (pomiar 2026-09-03).
    private static readonly DEFAULT_EDIT_FIELDS = [
        'name',
        'surname',
        'position',
        'email',
        'cellphone',
        'phone',
        'comment',
    ];

    /**
     * Pola zaszlej trasy PUT /user/:id (editUserFromDto). Osobna lista, bo ta trasa MUSI
     * dalej zapisywac konto - jest jedyna, ktora odswieza arkusz scruma po zmianie osoby
     * (D-PER-5, wariant (a): zostaje za bramka roli). Wspolna stala z DEFAULT_EDIT_FIELDS
     * odcielaby jej zapis konta po cichu.
     */
    private static readonly LEGACY_USER_EDIT_FIELDS = [
        'name',
        'surname',
        'position',
        'email',
        'cellphone',
        'phone',
        'comment',
        'systemRoleId',
        'systemEmail',
    ];

    constructor() {
        super(new PersonRepository());
    }

    private static getInstance(): PersonsController {
        if (!this.instance) {
            this.instance = new PersonsController();
        }
        return this.instance;
    }

    static async find(
        searchParams: PersonsSearchParams[] = [],
    ): Promise<Person[]> {
        const instance = this.getInstance();
        return instance.repository.find(searchParams);
    }

    /**
     * CREATE (DTO)
     * Router powinien wywoływać tę metodę.
     */
    static async addFromDto(personData: {
        name: string;
        surname: string;
        position?: string;
        email?: string;
        cellphone?: string;
        phone?: string;
        comment?: string;
        systemRoleId?: number;
        entityId?: number;
    }): Promise<Person> {
        const person = new Person(personData);
        if (!person._entity?.id)
            throw new Error('Person must be associated with an entity.');

        delete person.systemRoleId;
        delete person.systemEmail;

        return await this.add(person);
    }

    /**
     * CREATE
     * Dodaje osobę (tylko DB).
     */
    /**
     * Po nadaniu roli 1/2/3 zakłada rekord StaffMembers z domyślnymi flagami roli
     * (jeśli jeszcze nie ma). Wołane w tej samej transakcji co zapis konta.
     */
    private static async ensureStaffMemberForRole(
        personId: number | undefined,
        systemRoleId: number | undefined,
        roleWasWritten: boolean,
        conn: mysql.PoolConnection
    ): Promise<void> {
        if (!personId || !roleWasWritten) return;
        // Role 6 (CONTRACT_WORKER) i 7 (CLIENT) też dostają rekord, ale z wyzerowanymi
        // flagami - dostęp do kilometrówki włącza się im świadomie,
        // per osoba.
        if (systemRoleId === undefined || ![1, 2, 3, 6, 7].includes(systemRoleId))
            return;
        await StaffMemberRepository.ensureDefaultsForRole(
            personId,
            systemRoleId,
            conn
        );
    }

    static async add(person: Person): Promise<Person> {
        const instance = this.getInstance();
        const hasAccountFields =
            person.systemRoleId !== undefined ||
            person.systemEmail !== undefined;

        if (hasAccountFields) {
            await ToolsDb.transaction(async (conn) => {
                const personForPersonsWrite = new Person({
                    ...person,
                    systemRoleId: undefined,
                    systemEmail: undefined,
                });
                await instance.repository.addInDb(
                    personForPersonsWrite,
                    conn,
                    true,
                );
                person.id = personForPersonsWrite.id;
                await instance.repository.upsertPersonAccountInDb(person, conn);
                await this.ensureStaffMemberForRole(
                    person.id,
                    person.systemRoleId,
                    true, // add: domyślnie synchronizuje wszystkie pola konta
                    conn
                );
            });
        } else {
            await instance.repository.addInDb(person);
        }
        console.log(`Person ${person.name} ${person.surname} added in db`);
        return person;
    }

    /**
     * UPDATE (DTO)
     * Router powinien wywoływać tę metodę.
     */
    static async editFromDto(
        personData: any,
        fieldsToUpdate: string[],
    ): Promise<Person> {
        const person = new Person(personData);
        return await this.edit(
            person,
            fieldsToUpdate?.length
                ? fieldsToUpdate
                : this.DEFAULT_EDIT_FIELDS,
        );
    }

    /**
     * UPDATE
     * Edytuje osobę (tylko DB) - WYŁĄCZNIE dane osoby, nigdy konto.
     *
     * PER-2: pola konta są tu odfiltrowane niezależnie od tego, co przyśle klient. Sama lista
     * domyślna nie wystarczy - `_fieldsToUpdate` przychodzi z żądania, więc bez tego filtra
     * `PUT /person/:id` z `_fieldsToUpdate: ['systemRoleId']` dalej zapisywałby rolę drugą,
     * cichą drogą (bez unieważnienia sesji i bez pusha do FIDmana). Konto zapisuje
     * `upsertPersonAccountV2`.
     */
    static async edit(
        person: Person,
        fieldsToUpdate: string[],
    ): Promise<Person> {
        const instance = this.getInstance();
        const personFieldsToUpdate =
            instance.repository.getPersonsWriteFields(fieldsToUpdate);

        if (personFieldsToUpdate.length > 0) {
            await instance.repository.editInDb(
                person,
                undefined,
                undefined,
                personFieldsToUpdate,
            );
            // ZK-3: lista osób kontraktu w FIDmanie niesie imię, nazwisko, e-mail i telefon - odświeża się po zapisie.
            if (person.id) await enqueueFidmanPersonnelForPerson(person.id);
            if (person.id && personFieldsToUpdate.includes('entityId')) await this.refreshFidmanAccount(person.id);
        }
        console.log(`Person ${person.name} ${person.surname} updated in db`);

        return person;
    }

    /**
     * Przejście osoby z ENVI do własnej firmy (albo odwrotnie) zmienia rodzaj jej konta w FIDmanie, więc dosyłamy konto.
     * Zapis osoby jest już zatwierdzony: błąd idzie do logu, a wpis w kolejce ponawia dostawę.
     */
    private static async refreshFidmanAccount(personId: number): Promise<void> {
        try {
            const outboxId = await ToolsDb.transaction<number | undefined>((conn) =>
                enqueueFinUserRefresh(conn, personId, (c, id) => this.getInstance().repository.getFidmanUserSourceInConn(c, id), 'fidman'));
            if (outboxId !== undefined) await tryDeliverFidmanAfterCommit(outboxId);
        } catch (err) {
            console.error('[FidmanSync] account refresh after person save error:', err);
        }
    }

    /**
     * DELETE (DTO)
     * Router powinien wywoływać tę metodę.
     */
    static async deleteFromDto(
        personData: any,
    ): Promise<{ id: number | undefined }> {
        // Trasa czyta id z TRESCI zadania (nie z adresu). Bez prawidlowego id oddajemy 400,
        // a nie 500 „Id = undefined" (sprostowanie z ROD-7, Sesja 8).
        const id = Number(personData?.id);
        if (!Number.isInteger(id) || id <= 0)
            throw new BadRequestError(
                'Brak prawidlowego identyfikatora osoby do usuniecia.',
            );

        // RODO (ROD-6, decyzja ownera D-ROD-2 = (c), 2026-09-10): osoby z JAKIMKOLWIEK powiazaniem
        // NIE wolno skasowac - twarde kasowanie zostaje tylko dla osoby bez sladu w bazie. Inwentarz
        // odwolan to ten sam modul, co raport ROD-8 (personReferences): liczy powiazania w calej bazie
        // z kluczy obcych do Persons plus 5 kolumn edytora bez klucza. Niepusty = odmowa 409 z lista,
        // co blokuje; front pokazuje czlowiekowi, co trzyma osobe. „Prawo do bycia zapomnianym" osoby
        // z historia realizuje sie recznie w bazie (swiadomy wybor ownera).
        const references = await new PersonReferencesRepository().countReferences(
            [id],
        );
        const blockers = references.get(id) ?? [];
        if (blockers.length > 0)
            throw new PersonDeleteBlockedError(id, blockers);

        const person = new Person(personData);
        await this.delete(person);
        return { id: person.id };
    }

    /**
     * DELETE
     * Usuwa osobę (tylko DB).
     */
    static async delete(person: Person): Promise<void> {
        const instance = this.getInstance();
        await instance.repository.deleteFromDb(person);
        console.log(`Person with id ${person.id} deleted from db`);
    }

    /**
     * UPDATE USER (DTO)
     * Use-case: edycja użytkownika ENVI + aktualizacja ScrumSheet.
     * @deprecated Używaj editFromDto() dla danych osobowych i upsertPersonAccountV2() dla konta.
     * UWAGA: v2 nie synchronizuje ScrumSheet automatycznie - metoda zostanie wycofana po dodaniu tej funkcjonalności do v2.
     * Router powinien wywoływać tę metodę.
     * Zostaje wg D-PER-5 wariant (a) - powód przy trasie PUT /user/:id w PersonsRouters.ts
     * i przy LEGACY_USER_EDIT_FIELDS wyżej.
     */
    static async editUserFromDto(userData: any): Promise<Person> {
        return await this.withAuth(async (instance, auth) => {
            const user = new Person(userData);

            const fieldsToUpdate = PersonsController.LEGACY_USER_EDIT_FIELDS;
            const accountFieldsToSync =
                instance.repository.getAccountWriteFields(fieldsToUpdate);
            // Rola sprzed zapisu - do porównania po commicie (patrz revokeSessionsOnRoleChange).
            const roleIsBeingWritten =
                accountFieldsToSync.includes('systemRoleId');
            const previousRoleId =
                roleIsBeingWritten && user.id
                    ? (await instance.repository.getPersonAccountV2(user.id))
                          ?.systemRoleId
                    : undefined;
            const personFieldsToUpdate =
                instance.repository.getPersonsWriteFields(fieldsToUpdate);

            if (
                personFieldsToUpdate.length > 0 &&
                accountFieldsToSync.length > 0
            ) {
                await ToolsDb.transaction(async (conn) => {
                    await instance.repository.editInDb(
                        user,
                        conn,
                        true,
                        personFieldsToUpdate,
                    );
                    await instance.repository.upsertPersonAccountInDb(
                        user,
                        conn,
                        accountFieldsToSync,
                    );
                });
            } else {
                if (personFieldsToUpdate.length > 0) {
                    await instance.repository.editInDb(
                        user,
                        undefined,
                        undefined,
                        personFieldsToUpdate,
                    );
                }
                if (accountFieldsToSync.length > 0) {
                    await ToolsDb.transaction(async (conn) => {
                        await instance.repository.upsertPersonAccountInDb(
                            user,
                            conn,
                            accountFieldsToSync,
                        );
                    });
                }
            }
            if (user.id && (personFieldsToUpdate.length > 0 || accountFieldsToSync.includes('systemEmail')))
                await enqueueFidmanPersonnelForPerson(user.id);
            if (user.id && personFieldsToUpdate.includes('entityId')) await this.refreshFidmanAccount(user.id);
            console.log(`User ${user.name} ${user.surname} updated in db`);

            // Lista pól zaszłej trasy zawsze zawiera rolę; brak pola w treści = rola nie była zapisywana.
            if (user.id && roleIsBeingWritten && userData.systemRoleId !== undefined)
                await PersonsController.revokeSessionsOnRoleChange(
                    user.id,
                    previousRoleId,
                    user.systemRoleId,
                );

            // TODO:
            // NOTE: ScrumSheet importuje PersonsController, więc używamy dynamic import
            // (legacy workaround do czasu osobnej analizy/refaktoryzacji modułu ScrumSheet).
            if (Setup.scrumSheetSyncEnabled) {
                const [{ default: Planning }, { default: CurrentSprint }] =
                    await Promise.all([
                        import('../ScrumSheet/Planning'),
                        import('../ScrumSheet/CurrentSprint'),
                    ]);

                await Promise.all([
                    Planning.refreshTimeAvailable(auth),
                    CurrentSprint.makePersonTimePerTaskFormulas(auth),
                ]);
            }

            return user;
        });
    }

    static async getPersonFromSessionUserData(
        userData: UserData,
    ): Promise<Person> {
        const person = (await this.find([{ id: userData.enviId }]))[0];
        if (!person) throw new Error('No person found');
        return person;
    }

    static async getPersonBySystemEmail(systemEmail: string): Promise<Person> {
        const instance = this.getInstance();
        return <Person>(
            await instance.repository.getPersonBySystemEmail(systemEmail)
        );
    }

    static async getSystemRole(params: { id?: number; systemEmail?: string }) {
        const instance = this.getInstance();
        return instance.repository.getSystemRole(params);
    }

    static async getPersonAccountV2(
        personId: number,
    ): Promise<PersonAccountV2Payload | undefined> {
        const instance = this.getInstance();
        return instance.repository.getPersonAccountV2(personId);
    }

    /**
     * Pola konta, których zmiana zostawia zdarzenie (ROD-3). ZAMKNIĘTA LISTA - celowo bez
     * tokenów odświeżania (sekret nie ma prawa trafić do tabeli zdarzeń) i bez identyfikatorów
     * Google/Microsoft (techniczne, ustawiane przy logowaniu, nie przez administratora).
     */
    private static readonly ACCOUNT_EVENT_FIELDS = [
        'systemRoleId',
        'systemEmail',
        'isActive',
        'fidmanEnabled',
        'finEnabled',
    ] as const;

    /**
     * @param actorPersonId autor zmiany (osoba z sesji) - trafia do zdarzenia konta (ROD-3);
     *   brak = zdarzenie bez autora (np. wywołanie ze skryptu), nigdy nie blokuje zapisu.
     */
    static async upsertPersonAccountV2(
        accountData: PersonAccountV2Payload,
        actorPersonId?: number,
    ): Promise<PersonAccountV2Payload> {
        const instance = this.getInstance();
        if (!accountData.personId) {
            throw new Error('personId is required');
        }

        const providedAccountFields = Object.entries(accountData)
            .filter(
                ([fieldName, fieldValue]) =>
                    fieldName !== 'personId' && fieldValue !== undefined,
            )
            .map(([fieldName]) => fieldName);
        const fieldsToSync = instance.repository.getAccountWriteFields(
            providedAccountFields,
            // Jedyne miejsce, w którym flagi odbiorców mają prawo być zapisane - bo tylko tu
            // kolejkuje się push (patrz ACCOUNT_FIELDS_WRITABLE_ONLY_VIA_ACCOUNT_ROUTE).
            { allowAccountRouteOnlyFields: true },
        );
        if (fieldsToSync.length === 0) {
            throw new Error('No account fields provided for v2 account upsert');
        }
        // Aktywność konta steruje logowaniem i wszystkimi skutkami wyłączenia - bez niejawnej konwersji
        // (0 albo 'false' z API zapisałyby co innego, niż liczą skutki).
        if (accountData.isActive !== undefined && typeof accountData.isActive !== 'boolean') {
            throw new PersonAccountValidationError('Pole „aktywne konto” musi być wartością logiczną (true/false).');
        }
        // Wyłączenie konta kasuje wszystkie sesje osoby - własne odcięłoby wołającego w pół odpowiedzi.
        if (accountData.isActive === false && actorPersonId === accountData.personId) {
            throw new PersonAccountValidationError(
                'Nie możesz wyłączyć własnego konta - poproś o to innego administratora.',
            );
        }

        // Stan konta sprzed zapisu: rola do porównania po commicie, flagi odbiorców do
        // rozstrzygnięcia, czy push w ogóle ma polecieć (przejście 0->0 nie wysyła nic).
        const roleIsBeingWritten = fieldsToSync.includes('systemRoleId');
        const previousAccount = await instance.repository.getPersonAccountV2(
            accountData.personId,
        );
        const previousRoleId = roleIsBeingWritten
            ? previousAccount?.systemRoleId
            : undefined;

        const recipients = [
            { recipient: 'fidman', field: 'fidmanEnabled' },
            { recipient: 'fin', field: 'finEnabled' },
        ] as const;
        const outboxIds: number[] = [];

        await ToolsDb.transaction(async (conn) => {
            // Zdjęcie sprzed zapisu - potrzebne WYŁĄCZNIE przy wyłączaniu (patrz
            // enqueueFidmanUserPushIfNeeded), więc konta bez flagi nie płacą za nie zapytaniem.
            const sourceBefore = recipients.some(
                ({ field }) => previousAccount?.[field] === true,
            )
                ? await instance.repository.getFidmanUserSourceInConn(
                      conn,
                      accountData.personId,
                  )
                : undefined;

            await instance.repository.upsertPersonAccountInDb(
                {
                    id: accountData.personId,
                    systemRoleId: accountData.systemRoleId,
                    systemEmail: accountData.systemEmail,
                    googleId: accountData.googleId,
                    googleRefreshToken: accountData.googleRefreshToken,
                    microsoftId: accountData.microsoftId,
                    microsoftRefreshToken: accountData.microsoftRefreshToken,
                    isActive: accountData.isActive,
                    fidmanEnabled: accountData.fidmanEnabled,
                    finEnabled: accountData.finEnabled,
                },
                conn,
                fieldsToSync,
            );
            // ROD-3: ślad „kto, kiedy, co" w tej samej transakcji co zmiana konta. Tylko pola
            // faktycznie zapisywane w tym żądaniu i tylko te, które się zmieniły.
            // ZK-3: e-mail logowania (i aktywność konta, od której zależy jego obecność) jedzie w liście osób kontraktu.
            if (fieldsToSync.includes('systemEmail') || fieldsToSync.includes('isActive')) {
                outboxIds.push(...(await enqueueFidmanPersonnelForPerson(accountData.personId, conn)));
            }
            await PersonAccountEventsController.recordChanges(conn, {
                personId: accountData.personId,
                editorId: actorPersonId ?? null,
                eventType: 'ACCOUNT',
                changes: this.ACCOUNT_EVENT_FIELDS.filter((field) =>
                    fieldsToSync.includes(field),
                ).map((field) => ({
                    field,
                    before: previousAccount?.[field],
                    after: accountData[field],
                })),
            });
            await this.ensureStaffMemberForRole(
                accountData.personId,
                accountData.systemRoleId,
                fieldsToSync.includes('systemRoleId'),
                conn,
            );

            // „Zalogowany w PS = zalogowany w FIN i FIDmanie” (U2): wyłączone konto PS (IsActive = 0)
            // wyłącza oba konta, a ponowne włączenie przywraca je według flag, które zostają.
            // FIN i tak czyta bieżący stan przy dostawie (FidmanSync.withCurrentFinState).
            const activeBefore = previousAccount?.isActive !== false;
            const activeAfter =
                (accountData.isActive ?? previousAccount?.isActive) !== false;
            for (const { recipient, field } of recipients) {
                const flagBefore = previousAccount?.[field] === true;
                const wasEnabled = flagBefore && activeBefore;
                const willBeEnabled =
                    (accountData[field] === undefined
                        ? flagBefore
                        : accountData[field] === true) && activeAfter;
                const id = await this.enqueueFidmanUserPushIfNeeded(
                    conn,
                    accountData.personId,
                    sourceBefore,
                    wasEnabled,
                    willBeEnabled,
                    recipient,
                );
                if (id !== undefined) outboxIds.push(id);
            }
        });

        // Dostawa po commicie nie może wywrócić zapisu ani zablokować drugiego odbiorcy.
        for (const id of outboxIds) {
            await tryDeliverFidmanAfterCommit(id).catch((err) =>
                console.error('[UserSync] post-commit:', err),
            );
        }

        const account = await instance.repository.getPersonAccountV2(
            accountData.personId,
        );
        if (!account) {
            throw new Error(
                `Failed to load account after upsert for PersonId=${accountData.personId}`,
            );
        }

        const deactivated =
            previousAccount?.isActive !== false && account.isActive === false;
        if (deactivated) {
            await this.withdrawAccessOfDeactivatedAccount(
                accountData.personId,
                actorPersonId,
            );
        } else if (roleIsBeingWritten) {
            await this.revokeSessionsOnRoleChange(
                accountData.personId,
                previousRoleId,
                account.systemRoleId,
            );
        }

        return account;
    }

    /**
     * U2: wyłączenie konta PS zabiera to, co PS nadał, a czego samo IsActive = 0 nie gasi: otwarte
     * sesje, Second Brain (ta sama blokada co ekran „Dostępy SB”) i pokoje Google Chat. FIN i FIDman
     * idą kolejką w transakcji zapisu (pętla odbiorców wyżej). Wołane PO commicie; żaden krok nie rzuca.
     * Ponowne włączenie nie przywraca SB ani pokoi - to świadome nadanie, nie skutek uboczny.
     */
    private static async withdrawAccessOfDeactivatedAccount(
        personId: number,
        actorPersonId?: number,
    ): Promise<void> {
        await SessionRevoker.revokeForPerson(personId);
        await SbAccessController.blockAfterAccountDeactivation(
            personId,
            actorPersonId ?? null,
        );
        await ChatSpacesController.removeFromAllSpaces(personId);
    }

    /**
     * GLO-P1 (D-GLO-4) — decyduje, czy zapis konta ma dołożyć `user.upsert` do outboxu odbiorcy,
     * i robi to w TEJ SAMEJ transakcji co zapis (L8). Zwraca Id wiersza albo undefined.
     *
     * Kiedy push leci:
     *  - flaga po zapisie = 1  -> `enabled: true` (tak samo jak przy edycji podmiotu: nie
     *    porównujemy payloadu pole po polu, bo dane osoby - imię, nazwisko, telefon, podmiot -
     *    zapisuje wcześniejsze żądanie i porównanie i tak by ich zmiany nie zobaczyło.
     *    `applyUser` po stronie FIDmana jest idempotentny, więc powtórka jest tania);
     *  - flaga przeszła 1 -> 0 -> `enabled: false` (odbiorca wyłącza konto, nigdy nie kasuje);
     *  - flaga 0 bez wcześniejszej 1 -> nic nie leci.
     *
     * Flaga = 1 z danymi, których odbiorca nie przyjmie, **odrzuca zapis** (400 z komunikatem po
     * polsku), zamiast wysyłać payload, który wróci czterystką jako FAILED w outboxie.
     */
    private static async enqueueFidmanUserPushIfNeeded(
        conn: mysql.PoolConnection,
        personId: number,
        sourceBefore: FidmanUserSource | undefined,
        wasEnabled: boolean,
        willBeEnabled: boolean,
        recipient: 'fidman' | 'fin',
    ): Promise<number | undefined> {
        if (!willBeEnabled && !wasEnabled) return undefined;

        const instance = this.getInstance();
        const sourceAfter = await instance.repository.getFidmanUserSourceInConn(
            conn,
            personId,
        );
        if (!sourceAfter) return undefined;

        if (willBeEnabled) {
            const problems = validateFidmanUserSource(sourceAfter, recipient);
            if (problems.length > 0) {
                throw new PersonAccountValidationError(problems.join(' '));
            }
            return enqueueFidmanUserPush(sourceAfter, true, conn, recipient);
        }

        // Wyłączanie nie może być zablokowane brakiem danych - to byłaby pułapka: żeby
        // odznaczyć osobę, trzeba by najpierw poprawić dane, które przestały być potrzebne.
        // Bierzemy więc pierwsze zdjęcie, które odbiorca przyjmie: po zapisie albo sprzed niego
        // (stan sprzed jest z definicji ten, przy którym flaga została zapalona).
        const usable = [sourceAfter, sourceBefore].find(
            (candidate) =>
                candidate && validateFidmanUserSource(candidate, recipient).length === 0,
        );
        if (!usable) {
            const message = `[${recipient.toUpperCase()}] nie wysłano wyłączenia konta dla PersonId=${personId}: dane osoby nie spełniają kontraktu odbiorcy. Konto trzeba wyłączyć ręcznie.`;
            console.warn(message);
            // Zgłoszenie bez czekania: jesteśmy w transakcji zapisu konta, a poczta nie może jej trzymać.
            // Promise.resolve().then: nawet synchroniczny błąd wysyłki nie wywraca zapisu.
            void Promise.resolve()
                .then(() => ToolsMail.sendServerErrorReport(new Error(message)))
                .catch(() => undefined);
            return undefined;
        }
        return enqueueFidmanUserPush(usable, false, conn, recipient);
    }

    /**
     * Po zmianie roli kasuje sesje tej osoby, żeby nowe uprawnienia obowiązywały od razu.
     *
     * Rola jest stemplowana w sesji przy logowaniu i nic jej później nie odświeża, a sesja
     * z `rolling: true` nie wygasa osobie korzystającej z witryny na bieżąco. Bez tego kroku
     * odebranie uprawnień nie zaczęłoby obowiązywać - stara, szersza rola zostałaby w sesji.
     *
     * Wołane PO commicie i tylko wtedy, gdy rola była zapisywana: dopóki zapis się nie powiódł,
     * nie ma czego unieważniać. Brak roli (NULL, odczyt daje undefined) to też zmiana roli.
     */
    private static async revokeSessionsOnRoleChange(
        personId: number,
        previousRoleId: number | undefined | null,
        newRoleId: number | undefined | null,
    ): Promise<void> {
        if ((previousRoleId ?? null) === (newRoleId ?? null)) return;

        await SessionRevoker.revokeForPerson(personId);
    }

    static async getPersonProfileV2(personId: number) {
        const instance = this.getInstance();
        return instance.repository.getPersonProfileV2(personId);
    }

    static async upsertPersonProfileV2(profileData: PersonProfileV2Payload) {
        const instance = this.getInstance();
        if (!profileData.personId) {
            throw new Error('personId is required');
        }
        return await ToolsDb.transaction(async (conn) => {
            return instance.repository.upsertPersonProfileInDb(
                profileData,
                conn,
            );
        });
    }

    /**
     * CREATE SYSTEM USER (DTO)
     * Tworzy użytkownika systemowego z kontem w jednym żądaniu.
     * @deprecated Używaj addFromDto() do utworzenia osoby, a następnie upsertPersonAccountV2() do dodania konta.
     * Zostaje wg D-PER-5 wariant (a) - powód przy trasie POST /systemUser w PersonsRouters.ts.
     */
    static async addNewSystemUser(userData: {
        name: string;
        surname: string;
        position?: string;
        email?: string;
        cellphone?: string;
        phone?: string;
        comment?: string;
        systemRoleId: number;
        systemEmail: string;
        entityId: number;
    }): Promise<Person> {
        const instance = this.getInstance();
        const user = new Person(userData);
        if (!user.systemRoleId || !user.systemEmail || !user._entity?.id) {
            throw new Error(
                'User must have systemRoleId, systemEmail, and be associated with an entity.',
            );
        }

        await ToolsDb.transaction(async (conn) => {
            const userForPersonsWrite = new Person({
                ...user,
                systemRoleId: undefined,
                systemEmail: undefined,
            });
            await instance.repository.addInDb(userForPersonsWrite, conn, true);
            user.id = userForPersonsWrite.id;
            await instance.repository.upsertPersonAccountInDb(user, conn);
        });
        console.log(`User ${user.name} ${user.surname} added in db`);
        return user;
    }

    /**
     * Pobiera listę osób, które mogą być "osobą rejestrującą" pismo
     * - Dla ENVI_COOPERATOR: zwraca tylko siebie
     * - Dla innych ról: zwraca siebie + wszystkich ENVI_MANAGER i ENVI_EMPLOYEE
     */
    static async getRegisteringEditors(userData: UserData): Promise<Person[]> {
        const loggedInPerson = await this.getPersonFromSessionUserData(userData);

        // Role zakresowe (w tym współpracownik) rejestrują wyłącznie na siebie
        if (PROJECT_SCOPED_ROLES.includes(userData.systemRoleName)) {
            return [loggedInPerson];
        }

        // Dla innych ról, zwróć siebie + wszystkich pracowników ENVI
        // Szukamy kolejno każdej roli (zamiast OR which might not work well)
        const adminPersons = await this.find([{ systemRoleName: 'ADMIN' }]);
        const managerPersons = await this.find([{ systemRoleName: 'ENVI_MANAGER' }]);
        const employeePersons = await this.find([{ systemRoleName: 'ENVI_EMPLOYEE' }]);

        // Łącz wyniki i usuń duplikaty
        const allPersonsMap = new Map<number, Person>();
        [adminPersons, managerPersons, employeePersons].forEach((persons) => {
            persons.forEach((person) => {
                if (person.id) {
                    allPersonsMap.set(person.id, person);
                }
            });
        });

        // Upewnij się że zalogowany użytkownik jest na liście (na początku)
        const result = [loggedInPerson];
        allPersonsMap.forEach((person) => {
            if (person.id !== loggedInPerson.id) {
                result.push(person);
            }
        });

        return result;
    }
}
