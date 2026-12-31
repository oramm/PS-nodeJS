import mysql from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';
import Person from './Person';
import { SystemRoleName } from '../types/sessionTypes';
import BaseRepository from '../repositories/BaseRepository';
import EnviErrors from '../tools/Errors';
import Entity from '../entities/Entity';
import {
    PersonAccountV2Payload,
    PersonProfileV2Payload,
    PersonProfileV2Record,
} from '../types/types';

export interface PersonsSearchParams {
    projectId?: string;
    contractId?: number;
    systemRoleName?: string;
    systemEmail?: string;
    id?: number;
    showPrivateData?: boolean;
    _entities?: Entity[];
    searchText?: string;
    skillIds?: number[];
    hasProfile?: boolean;
    experienceText?: string;
}

const ACCOUNT_SYNC_FLAGS = [
    ['fidmanEnabled', 'FidmanEnabled'],
    ['finEnabled', 'FinEnabled'],
] as const;

export default class PersonRepository extends BaseRepository<Person> {
    static readonly ACCOUNT_FIELDS = [
        'systemRoleId',
        'systemEmail',
        'googleId',
        'googleRefreshToken',
        'microsoftId',
        'microsoftRefreshToken',
        'isActive',
        'fidmanEnabled',
        'finEnabled',
    ] as const;

    static readonly PROFILE_FIELDS = [
        'headline',
        'summary',
        'profileIsVisible',
    ] as const;

    constructor() {
        super('Persons');
    }

    /**
     * Pola konta nie sa kolumnami `Persons` - mieszkaja w `PersonAccounts`. Model `Person`
     * wozi je tam i z powrotem (zeby klient dostal z odpowiedzi to, co wyslal), a generyczny
     * INSERT w ToolsDb bierze KAZDE pole bez prefiksu `_`. Bez tego filtra `fidmanEnabled`
     * trafialo do `INSERT INTO Persons` i cale dodawanie osoby konczylo sie
     * 500 "Unknown column 'FidmanEnabled'".
     *
     * Filtr stoi tutaj, a nie w wywolujacych, bo wywolujacych sa dwa
     * (`PersonsController.add` i `addNewSystemUser`) i oba zerowaly recznie tylko
     * `systemRoleId` i `systemEmail` - kazde nowe pole konta powtarzaloby ten blad.
     * Konto zapisuje wylacznie `upsertPersonAccountInDb`.
     */
    async addInDb(
        entity: Person,
        externalConn?: mysql.PoolConnection,
        isPartOfTransaction?: boolean,
    ): Promise<any> {
        const personRow: any = { ...entity };
        for (const field of PersonRepository.ACCOUNT_FIELDS)
            delete personRow[field];

        await ToolsDb.addInDb(
            this.tableName,
            personRow,
            externalConn,
            isPartOfTransaction,
        );
        // ToolsDb ustawia id na obiekcie, ktory wstawia - czyli na kopii. Wolajacy czeka
        // na id w swoim obiekcie (POST /person oddaje je klientowi, ktory dopiero nim
        // woła trase konta v2), wiec przepisujemy je z powrotem.
        entity.id = personRow.id;
        return entity;
    }

    /**
     * Konflikt unikalnego SystemEmail to blad uzytkownika (409), nie awaria serwera.
     * Bez `status` globalny handler w src/index.ts mapowal go na 500 - z mailem-raportem
     * do zespolu przy kazdej literowce w formularzu.
     */
    private makeSystemEmailConflictError(
        systemEmail: string,
    ): EnviErrors.DbError {
        return Object.assign(
            new EnviErrors.DbError(
                `SystemEmail '${systemEmail}' is already used by another person account.`,
                'PERSON_ACCOUNT_SYSTEM_EMAIL_CONFLICT',
            ),
            { status: 409 },
        );
    }

    private async ensureSystemEmailIsAvailable(
        conn: mysql.PoolConnection,
        personId: number,
        systemEmail: string,
    ): Promise<void> {
        const [rows] = await conn.query<any[]>(
            `SELECT PersonId
             FROM PersonAccounts
             WHERE SystemEmail = ?
               AND PersonId <> ?
             LIMIT 1`,
            [systemEmail, personId],
        );

        if (rows.length > 0) {
            throw this.makeSystemEmailConflictError(systemEmail);
        }
    }

    protected mapRowToModel(row: any): Person {
        return new Person({
            id: row.Id,
            name: row.Name,
            surname: row.Surname,
            position: row.Position,
            email: row.Email,
            cellphone: row.Cellphone,
            phone: row.Phone,
            comment: row.Comment,
            systemEmail: row.SystemEmail,
            systemRoleName: row.SystemRoleName,
            systemRoleId: row.SystemRoleId,
            _entity: { id: row.EntityId, name: row.EntityName },
            _skillNames: row.SkillNames ?? undefined,
        });
    }

    /**
     * ROD-5 (pack ROD, 2026-09-08): rola, e-mail logowania i konto Google mieszkają WYŁĄCZNIE
     * w PersonAccounts. Zaszłe kolumny Persons (SystemRoleId, SystemEmail, GoogleId,
     * GoogleRefreshToken) nie są już czytane ani pisane: zapas COALESCE na nie (od migracji v2
     * w lutym 2026) był drugą, niekontrolowaną drogą do logowania - e-mail zdjęty z konta albo
     * konto wyłączone nadal logowały po zaszłej kolumnie. Kolumny znikną migracją w kroku 2,
     * osobnym wydaniem po tygodniu ciszy. Osoba bez AKTYWNEGO konta ma rolę i e-mail puste:
     * nie jest użytkownikiem systemu.
     */
    async find(orConditions: PersonsSearchParams[] = []): Promise<Person[]> {
        const conditions =
            orConditions.length > 0
                ? this.makeOrGroupsConditions(orConditions, (searchParams) =>
                      this.makeAndConditions(searchParams),
                  )
                : '1';

        const sql = `SELECT Persons.Id,
                            Persons.EntityId,
                            Persons.Name,
                            Persons.Surname,
                            Persons.Position,
                            Persons.Email,
                            Persons.Cellphone,
                            Persons.Phone,
                            Persons.Comment,
                            PersonAccounts.SystemEmail AS SystemEmail,
                            SystemRoles.Name AS SystemRoleName,
                            PersonAccounts.SystemRoleId AS SystemRoleId,
                            Entities.Name AS EntityName,
                            (SELECT GROUP_CONCAT(DISTINCT sd.Name ORDER BY sd.Name SEPARATOR ', ')
                             FROM PersonProfileSkills pps
                             JOIN PersonProfiles pp ON pp.Id = pps.PersonProfileId
                             JOIN SkillsDictionary sd ON sd.Id = pps.SkillId
                             WHERE pp.PersonId = Persons.Id) AS SkillNames
                    FROM Persons
                    JOIN Entities ON Persons.EntityId=Entities.Id
                    LEFT JOIN Roles ON Roles.PersonId = Persons.Id
                    LEFT JOIN PersonAccounts ON PersonAccounts.PersonId = Persons.Id AND PersonAccounts.IsActive = 1
                    LEFT JOIN SystemRoles ON PersonAccounts.SystemRoleId = SystemRoles.Id
                    WHERE ${conditions}
                    GROUP BY Persons.Id
                    ORDER BY Persons.Surname, Persons.Name ASC`;

        const rows = await this.executeQuery(sql);
        return rows.map((row) => this.mapRowToModel(row));
    }

    async getPersonAccountV2(
        personId: number,
    ): Promise<PersonAccountV2Payload | undefined> {
        // RODO (pack ROD, ROD-2, D-ROD-6 (a) 2026-09-07): odczyt konta NIE wybiera ani nie
        // zwraca tokenów odświeżania. To sekret logowania osoby - jedyną trasą, którą dotąd
        // wychodził do przeglądarki administratora, było GET /v2/persons/:id/account (zmierzone
        // na żywo w ROD-0). Tokeny per osoba nie są używane do wywołań Google (te idą z
        // process.env.REFRESH_TOKEN - patrz BaseController/MileageController/sheetsAuth), więc
        // ich nieoddawanie niczego nie psuje. Kolumny tokenów ZOSTAJĄ (owner 2026-09-08:
        // planowane logowanie kontem Microsoft obok Google) - leżą w bazie, ale nigdy nie
        // opuszczają serwera.
        const sql = mysql.format(
            `SELECT PersonId,
                    SystemRoleId,
                    SystemEmail,
                    GoogleId,
                    MicrosoftId,
                    IsActive,
                    FidmanEnabled,
                    FinEnabled
             FROM PersonAccounts
             WHERE PersonId = ?
             LIMIT 1`,
            [personId],
        );
        const rows = await this.executeQuery(sql);
        const row = rows[0];
        if (!row) return undefined;
        return {
            personId: row.PersonId,
            systemRoleId: row.SystemRoleId ?? undefined,
            systemEmail: row.SystemEmail ?? undefined,
            googleId: row.GoogleId ?? undefined,
            microsoftId: row.MicrosoftId ?? undefined,
            isActive: Boolean(row.IsActive),
            fidmanEnabled: Boolean(row.FidmanEnabled),
            finEnabled: Boolean(row.FinEnabled),
        };
    }

    /**
     * GLO-P1 — dane osoby potrzebne do payloadu `user.upsert`, czytane w transakcji zapisu.
     *
     * SystemEmail wyłącznie z PersonAccounts (ROD-5: zaszła kolumna Persons.SystemEmail nie
     * jest już czytana). Telefon i podmiot są tylko w Persons.
     */
    async getFidmanUserSourceInConn(
        conn: mysql.PoolConnection,
        personId: number,
    ): Promise<{
        personId: number;
        entityId: number | null;
        name: string | null;
        surname: string | null;
        systemEmail: string | null;
        systemRoleName: string | null;
        cellphone: string | null;
        entityTaxNumber: string | null;
        roles: { group: string | null; name: string | null }[];
    } | undefined> {
        const [rows] = await conn.query<any[]>(
            `SELECT Persons.Id AS PersonId,
                    Persons.EntityId AS EntityId,
                    Persons.Name AS Name,
                    Persons.Surname AS Surname,
                    Persons.Cellphone AS Cellphone,
                    PersonAccounts.SystemEmail AS SystemEmail,
                    SystemRoles.Name AS SystemRoleName,
                    Entities.TaxNumber AS EntityTaxNumber
             FROM Persons
             LEFT JOIN PersonAccounts ON PersonAccounts.PersonId = Persons.Id
             LEFT JOIN SystemRoles ON PersonAccounts.SystemRoleId = SystemRoles.Id
             LEFT JOIN Entities ON Entities.Id = Persons.EntityId
             WHERE Persons.Id = ?
             LIMIT 1`,
            [personId],
        );
        const row = rows[0];
        if (!row) return undefined;
        const [roles] = await conn.query<any[]>(
            'SELECT DISTINCT GroupName, Name FROM Roles WHERE PersonId = ?',
            [personId],
        );
        return {
            personId: row.PersonId,
            entityId: row.EntityId ?? null,
            name: row.Name ?? null,
            surname: row.Surname ?? null,
            systemEmail: row.SystemEmail ?? null,
            systemRoleName: row.SystemRoleName ?? null,
            cellphone: row.Cellphone ?? null,
            entityTaxNumber: row.EntityTaxNumber ?? null,
            roles: roles.map((role) => ({ group: role.GroupName ?? null, name: role.Name ?? null })),
        };
    }

    async getPersonProfileV2(
        personId: number,
    ): Promise<PersonProfileV2Record | undefined> {
        const sql = mysql.format(
            `SELECT Id, PersonId, Headline, Summary, IsVisible
             FROM PersonProfiles
             WHERE PersonId = ?
             LIMIT 1`,
            [personId],
        );
        const rows = await this.executeQuery(sql);
        const row = rows[0];
        if (!row) return undefined;
        return {
            id: row.Id,
            personId: row.PersonId,
            headline: row.Headline ?? undefined,
            summary: row.Summary ?? undefined,
            profileIsVisible: Boolean(row.IsVisible),
        };
    }

    async getPersonBySystemEmail(
        systemEmail: string,
    ): Promise<Person | undefined> {
        const people = await this.find([
            { systemEmail, showPrivateData: true },
        ]);
        return people[0];
    }

    /**
     * Tożsamość i rola: logowanie Google (ToolsGapi), wejście agenta tokenem (agentTokenAuth)
     * i sprawdzenia scruma po numerze osoby (ContractOur, TasksController).
     *
     * ROD-5: tylko PersonAccounts, złączenia wewnętrzne. Osoba bez AKTYWNEGO konta albo z kontem
     * bez roli dostaje `undefined` („Nie masz dostępu do systemu”). Nie ma zapasu na zaszłe
     * kolumny Persons - dlatego zdjęcie e-maila logowania w oknie uprawnień naprawdę odbiera
     * dostęp, a wyłączone konto nie loguje. Przed ROD-5 każda osoba miała tu wiersz (zaszła
     * rola NOT NULL DEFAULT 5), więc wołający po `id` muszą liczyć się z `undefined`.
     */
    async getSystemRole(params: { id?: number; systemEmail?: string }) {
        if (!params.id && !params.systemEmail)
            throw new Error('Person should have an ID or systemEmail');

        const personIdCondition = params.id
            ? mysql.format('Persons.Id = ?', [params.id])
            : '1';
        const systemEmailCondition = params.systemEmail
            ? mysql.format('PersonAccounts.SystemEmail = ?', [
                  params.systemEmail,
              ])
            : '1';

        const sql = `SELECT
                        PersonAccounts.SystemRoleId AS SystemRoleId,
                        Persons.Id AS PersonId,
                        PersonAccounts.GoogleId AS GoogleId,
                        PersonAccounts.GoogleRefreshToken AS GoogleRefreshToken,
                        PersonAccounts.MicrosoftId AS MicrosoftId,
                        SystemRoles.Name AS SystemRoleName
                    FROM Persons
                    JOIN PersonAccounts ON PersonAccounts.PersonId = Persons.Id AND PersonAccounts.IsActive = 1
                    JOIN SystemRoles ON PersonAccounts.SystemRoleId = SystemRoles.Id
                    WHERE ${systemEmailCondition} AND ${personIdCondition}`;

        const result: any[] = <any[]>await ToolsDb.getQueryCallbackAsync(sql);
        const row = result[0];
        if (!row) return undefined;
        return {
            id: <number>row.SystemRoleId,
            name: <SystemRoleName>row.SystemRoleName,
            personId: <number>row.PersonId,
            googleId: <string | undefined>(row.GoogleId ?? undefined),
            microsofId: <string | undefined>(row.MicrosoftId ?? undefined),
            googleRefreshToken: <string | undefined>(
                row.GoogleRefreshToken ?? undefined
            ),
        };
    }

    private makeAndConditions(searchParams: PersonsSearchParams): string {
        const conditions: string[] = [];

        if (searchParams.projectId) {
            conditions.push(
                mysql.format(`Roles.ProjectOurId=?`, [searchParams.projectId]),
            );
        }

        if (searchParams.contractId) {
            conditions.push(
                mysql.format(
                    `(Roles.ContractId=(SELECT ProjectOurId FROM Contracts WHERE Contracts.Id=?) OR Roles.ContractId IS NULL)`,
                    [searchParams.contractId],
                ),
            );
        }

        if (searchParams.systemRoleName) {
            conditions.push(
                mysql.format(`SystemRoles.Name REGEXP ?`, [
                    searchParams.systemRoleName,
                ]),
            );
        }

        if (searchParams.systemEmail) {
            conditions.push(
                mysql.format(`PersonAccounts.SystemEmail=?`, [
                    searchParams.systemEmail,
                ]),
            );
        }

        if (searchParams.id) {
            conditions.push(mysql.format(`Persons.Id=?`, [searchParams.id]));
        }

        const entityCondition = ToolsDb.makeOrConditionFromValueOrArray1(
            searchParams._entities,
            'Persons',
            'EntityId',
            'id',
        );
        if (entityCondition !== '1') {
            conditions.push(entityCondition);
        }

        if (searchParams.skillIds && searchParams.skillIds.length > 0) {
            const placeholders = searchParams.skillIds.map(() => '?').join(',');
            conditions.push(
                mysql.format(
                    `EXISTS (SELECT 1 FROM PersonProfileSkills pps
                        JOIN PersonProfiles pp ON pp.Id = pps.PersonProfileId
                        WHERE pp.PersonId = Persons.Id AND pps.SkillId IN (${placeholders}))`,
                    searchParams.skillIds,
                ),
            );
        }

        if (searchParams.hasProfile) {
            conditions.push(
                `EXISTS (SELECT 1 FROM PersonProfiles pp WHERE pp.PersonId = Persons.Id)`,
            );
        }

        if (searchParams.experienceText) {
            const escaped = mysql.escape(`%${searchParams.experienceText}%`);
            conditions.push(
                `EXISTS (SELECT 1 FROM PersonProfileExperiences ppe
                    JOIN PersonProfiles pp ON pp.Id = ppe.PersonProfileId
                    WHERE pp.PersonId = Persons.Id
                    AND (ppe.OrganizationName LIKE ${escaped}
                         OR ppe.PositionName LIKE ${escaped}))`,
            );
        }

        const searchTextCondition = this.makeSearchTextCondition(
            searchParams.searchText,
        );
        if (searchTextCondition !== '1') {
            conditions.push(searchTextCondition);
        }

        return conditions.length > 0 ? conditions.join(' AND ') : '1';
    }

    private makeSearchTextCondition(searchText: string | undefined) {
        if (!searchText) return '1';

        const words = searchText.toString().split(' ');
        const conditions = words.map((word) =>
            mysql.format(
                `(Persons.Name LIKE ${mysql.escape(`%${word}%`)}
                OR Persons.Surname LIKE ${mysql.escape(`%${word}%`)}
                OR Persons.Email LIKE ${mysql.escape(`%${word}%`)}
                OR Persons.Comment LIKE ${mysql.escape(`%${word}%`)}
                OR Persons.Position LIKE ${mysql.escape(`%${word}%`)}
                OR EXISTS (SELECT 1 FROM PersonProfileSkills pps
                           JOIN PersonProfiles pp ON pp.Id = pps.PersonProfileId
                           JOIN SkillsDictionary sd ON sd.Id = pps.SkillId
                           WHERE pp.PersonId = Persons.Id AND sd.Name LIKE ${mysql.escape(`%${word}%`)}))`,
            ),
        );
        return conditions.join(' AND ');
    }

    /**
     * Upsert = "INSERT albo UPDATE":
     * - jeśli konto dla PersonId istnieje -> aktualizuje wskazane pola,
     * - jeśli nie istnieje -> tworzy nowy rekord konta.
     */
    async upsertPersonAccountInDb(
        person: {
            id?: number;
            systemRoleId?: number;
            systemEmail?: string;
            googleId?: string;
            googleRefreshToken?: string;
            microsoftId?: string;
            microsoftRefreshToken?: string;
            isActive?: boolean;
            fidmanEnabled?: boolean;
            finEnabled?: boolean;
        },
        conn: mysql.PoolConnection,
        fieldsToSync: Array<
            | 'systemRoleId'
            | 'systemEmail'
            | 'googleId'
            | 'googleRefreshToken'
            | 'microsoftId'
            | 'microsoftRefreshToken'
            | 'isActive'
            | 'fidmanEnabled'
            | 'finEnabled'
        > = [
            'systemRoleId',
            'systemEmail',
            'googleId',
            'googleRefreshToken',
            'microsoftId',
            'microsoftRefreshToken',
            'isActive',
            'fidmanEnabled',
            'finEnabled',
        ],
    ): Promise<void> {
        if (!person.id)
            throw new Error('Person must have an ID for account upsert');

        const syncFieldMap = {
            systemRoleId:
                fieldsToSync.includes('systemRoleId') &&
                person.systemRoleId !== undefined,
            systemEmail:
                fieldsToSync.includes('systemEmail') &&
                person.systemEmail !== undefined,
            googleId:
                fieldsToSync.includes('googleId') &&
                person.googleId !== undefined,
            googleRefreshToken:
                fieldsToSync.includes('googleRefreshToken') &&
                person.googleRefreshToken !== undefined,
            microsoftId:
                fieldsToSync.includes('microsoftId') &&
                person.microsoftId !== undefined,
            microsoftRefreshToken:
                fieldsToSync.includes('microsoftRefreshToken') &&
                person.microsoftRefreshToken !== undefined,
            isActive:
                fieldsToSync.includes('isActive') &&
                person.isActive !== undefined,
            fidmanEnabled:
                fieldsToSync.includes('fidmanEnabled') &&
                person.fidmanEnabled !== undefined,
            finEnabled:
                fieldsToSync.includes('finEnabled') &&
                person.finEnabled !== undefined,
        };

        if (!Object.values(syncFieldMap).some(Boolean)) return;

        try {
            if (
                syncFieldMap.systemEmail &&
                person.systemEmail &&
                person.systemEmail.trim().length > 0
            ) {
                await this.ensureSystemEmailIsAvailable(
                    conn,
                    person.id,
                    person.systemEmail,
                );
            }

            const [rows] = await conn.query<any[]>(
                'SELECT Id FROM PersonAccounts WHERE PersonId = ? LIMIT 1',
                [person.id],
            );

            if (rows.length > 0) {
                const setParts: string[] = [];
                const updateValues: any[] = [];

                if (syncFieldMap.systemRoleId) {
                    setParts.push('SystemRoleId = ?');
                    updateValues.push(person.systemRoleId ?? null);
                }
                if (syncFieldMap.systemEmail) {
                    setParts.push('SystemEmail = ?');
                    updateValues.push(person.systemEmail ?? null);
                }
                if (syncFieldMap.googleId) {
                    setParts.push('GoogleId = ?');
                    updateValues.push(person.googleId ?? null);
                }
                if (syncFieldMap.googleRefreshToken) {
                    setParts.push('GoogleRefreshToken = ?');
                    updateValues.push(person.googleRefreshToken ?? null);
                }
                if (syncFieldMap.microsoftId) {
                    setParts.push('MicrosoftId = ?');
                    updateValues.push(person.microsoftId ?? null);
                }
                if (syncFieldMap.microsoftRefreshToken) {
                    setParts.push('MicrosoftRefreshToken = ?');
                    updateValues.push(person.microsoftRefreshToken ?? null);
                }
                if (syncFieldMap.isActive) {
                    setParts.push('IsActive = ?');
                    updateValues.push(person.isActive ? 1 : 0);
                }
                for (const [field, column] of ACCOUNT_SYNC_FLAGS) {
                    if (syncFieldMap[field]) {
                        setParts.push(`${column} = ?`);
                        updateValues.push(person[field] ? 1 : 0);
                    }
                }

                updateValues.push(person.id);
                await conn.execute(
                    `UPDATE PersonAccounts SET ${setParts.join(', ')} WHERE PersonId = ?`,
                    updateValues,
                );
            } else {
                const columns = ['PersonId'];
                const placeholders = ['?'];
                const insertValues: any[] = [person.id];

                if (syncFieldMap.systemRoleId) {
                    columns.push('SystemRoleId');
                    placeholders.push('?');
                    insertValues.push(person.systemRoleId ?? null);
                }
                if (syncFieldMap.systemEmail) {
                    columns.push('SystemEmail');
                    placeholders.push('?');
                    insertValues.push(person.systemEmail ?? null);
                }
                if (syncFieldMap.googleId) {
                    columns.push('GoogleId');
                    placeholders.push('?');
                    insertValues.push(person.googleId ?? null);
                }
                if (syncFieldMap.googleRefreshToken) {
                    columns.push('GoogleRefreshToken');
                    placeholders.push('?');
                    insertValues.push(person.googleRefreshToken ?? null);
                }
                if (syncFieldMap.microsoftId) {
                    columns.push('MicrosoftId');
                    placeholders.push('?');
                    insertValues.push(person.microsoftId ?? null);
                }
                if (syncFieldMap.microsoftRefreshToken) {
                    columns.push('MicrosoftRefreshToken');
                    placeholders.push('?');
                    insertValues.push(person.microsoftRefreshToken ?? null);
                }
                if (syncFieldMap.isActive) {
                    columns.push('IsActive');
                    placeholders.push('?');
                    insertValues.push(person.isActive ? 1 : 0);
                }
                for (const [field, column] of ACCOUNT_SYNC_FLAGS) {
                    if (syncFieldMap[field]) {
                        columns.push(column);
                        placeholders.push('?');
                        insertValues.push(person[field] ? 1 : 0);
                    }
                }

                await conn.execute(
                    `INSERT INTO PersonAccounts (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
                    insertValues,
                );
            }
        } catch (error: any) {
            if (error?.code === 'ER_DUP_ENTRY' && person.systemEmail) {
                throw this.makeSystemEmailConflictError(person.systemEmail);
            }
            throw error;
        }

        console.log(
            `[PersonsV2] PersonAccount upserted for PersonId=${person.id}`,
        );
    }

    async upsertPersonProfileInDb(
        profile: PersonProfileV2Payload,
        conn: mysql.PoolConnection,
    ): Promise<PersonProfileV2Record> {
        if (!profile.personId) {
            throw new Error('Person profile payload must include personId');
        }

        const [rows] = await conn.query<any[]>(
            'SELECT Id FROM PersonProfiles WHERE PersonId = ? LIMIT 1',
            [profile.personId],
        );

        if (rows.length > 0) {
            const setParts: string[] = [];
            const updateValues: any[] = [];

            if (profile.headline !== undefined) {
                setParts.push('Headline = ?');
                updateValues.push(profile.headline ?? null);
            }
            if (profile.summary !== undefined) {
                setParts.push('Summary = ?');
                updateValues.push(profile.summary ?? null);
            }
            if (profile.profileIsVisible !== undefined) {
                setParts.push('IsVisible = ?');
                updateValues.push(profile.profileIsVisible ? 1 : 0);
            }

            if (setParts.length > 0) {
                updateValues.push(profile.personId);
                await conn.execute(
                    `UPDATE PersonProfiles SET ${setParts.join(', ')} WHERE PersonId = ?`,
                    updateValues,
                );
            }
        } else {
            const columns = ['PersonId'];
            const placeholders = ['?'];
            const insertValues: any[] = [profile.personId];

            if (profile.headline !== undefined) {
                columns.push('Headline');
                placeholders.push('?');
                insertValues.push(profile.headline ?? null);
            }
            if (profile.summary !== undefined) {
                columns.push('Summary');
                placeholders.push('?');
                insertValues.push(profile.summary ?? null);
            }
            if (profile.profileIsVisible !== undefined) {
                columns.push('IsVisible');
                placeholders.push('?');
                insertValues.push(profile.profileIsVisible ? 1 : 0);
            }

            await conn.execute(
                `INSERT INTO PersonProfiles (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
                insertValues,
            );
        }

        const result = await this.getPersonProfileByPersonIdInConn(
            conn,
            profile.personId,
        );
        if (!result) {
            throw new Error(
                `Failed to upsert profile for PersonId=${profile.personId}`,
            );
        }
        return result;
    }

    getPersonsWriteFields(fieldsToUpdate: string[] = []): string[] {
        if (fieldsToUpdate.length === 0) return [];
        const accountFields = new Set<string>([
            ...PersonRepository.ACCOUNT_FIELDS,
        ]);
        const profileFields = new Set<string>([
            ...PersonRepository.PROFILE_FIELDS,
        ]);
        return fieldsToUpdate.filter(
            (field) => !accountFields.has(field) && !profileFields.has(field),
        );
    }

    /**
     * GLO-P1: flagi FIDmana i FIN wolno zapisać WYŁĄCZNIE trasą konta v2
     * (PersonsController.upsertPersonAccountV2), bo tylko ona kolejkuje `user.upsert`.
     * Ogólna trasa edycji osoby zapisałaby ją po cichu, bez pusha - i odbiorca rozjechałby
     * się z PS bez żadnego śladu. Dlatego pole wypada tu z listy pól konta do zapisu.
     */
    static readonly ACCOUNT_FIELDS_WRITABLE_ONLY_VIA_ACCOUNT_ROUTE = [
        'fidmanEnabled',
        'finEnabled',
    ] as const;

    getAccountWriteFields(
        fieldsToUpdate: string[] = [],
        options: { allowAccountRouteOnlyFields?: boolean } = {},
    ): Array<
        | 'systemRoleId'
        | 'systemEmail'
        | 'googleId'
        | 'googleRefreshToken'
        | 'microsoftId'
        | 'microsoftRefreshToken'
        | 'isActive'
        | 'fidmanEnabled'
        | 'finEnabled'
    > {
        const restricted = new Set<string>([
            ...PersonRepository.ACCOUNT_FIELDS_WRITABLE_ONLY_VIA_ACCOUNT_ROUTE,
        ]);
        const accountFields = new Set<string>(
            [...PersonRepository.ACCOUNT_FIELDS].filter(
                (field) =>
                    options.allowAccountRouteOnlyFields || !restricted.has(field),
            ),
        );
        return fieldsToUpdate.filter((field) =>
            accountFields.has(field),
        ) as Array<
            | 'systemRoleId'
            | 'systemEmail'
            | 'googleId'
            | 'googleRefreshToken'
            | 'microsoftId'
            | 'microsoftRefreshToken'
            | 'isActive'
            | 'fidmanEnabled'
            | 'finEnabled'
        >;
    }

    hasProfileWriteFields(fieldsToUpdate: string[] = []): boolean {
        const profileFields = new Set<string>([
            ...PersonRepository.PROFILE_FIELDS,
        ]);
        return fieldsToUpdate.some((field) => profileFields.has(field));
    }

    private async ensurePersonProfileId(
        conn: mysql.PoolConnection,
        personId: number,
    ): Promise<number> {
        const [rows] = await conn.query<any[]>(
            'SELECT Id FROM PersonProfiles WHERE PersonId = ? LIMIT 1',
            [personId],
        );
        if (rows.length > 0) return rows[0].Id;

        const [result]: any = await conn.execute(
            'INSERT INTO PersonProfiles (PersonId) VALUES (?)',
            [personId],
        );
        return Number(result.insertId);
    }

    private async getPersonProfileByPersonIdInConn(
        conn: mysql.PoolConnection,
        personId: number,
    ): Promise<PersonProfileV2Record | undefined> {
        const [rows] = await conn.query<any[]>(
            `SELECT Id, PersonId, Headline, Summary, IsVisible
             FROM PersonProfiles
             WHERE PersonId = ?
             LIMIT 1`,
            [personId],
        );
        const row = rows[0];
        if (!row) return undefined;
        return {
            id: row.Id,
            personId: row.PersonId,
            headline: row.Headline ?? undefined,
            summary: row.Summary ?? undefined,
            profileIsVisible: Boolean(row.IsVisible),
        };
    }
}
