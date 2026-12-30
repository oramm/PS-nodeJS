import { letterReference, MailReader, privateLetter, visible } from '../mailboxes/mailPrivacy';
import { assertMutable } from './LetterDispatchGuard';
import mysql from 'mysql2/promise';
import { milestoneVisibilitySql } from '../contracts/milestones/sharing/milestoneVisibilitySql';
import { escapeLike } from './incomingMails/CorrespondenceRepository';
import ToolsDate from '../tools/ToolsDate';
import ToolsDb from '../tools/ToolsDb';
import { ProjectScope, UserData } from '../types/sessionTypes';
import { letterListAccess } from './letterListAccess';
import { makeProjectScopeCondition } from '../tools/ProjectScope';
import { CaseData, ContractData, EntityData, OfferData, ProjectData } from '../types/types';
import BaseRepository from '../repositories/BaseRepository';
import Letter from './Letter';
import OurLetterContract from './OurLetterContract';
import OurLetterOffer from './OurLetterOffer';
import IncomingLetterContract from './IncomingLetterContract';
import IncomingLetterOffer from './IncomingLetterOffer';
import OurOldTypeLetter from './OurOldTypeLetter';
import LetterEvent from './letterEvent/LetterEvent';
import LetterCase from './associations/LetterCase';
import LetterEntity from './associations/LetterEntity';
import { LetterDbEditContext } from './letterEditScope';
import { AGENT_SYSTEM_EMAIL } from '../setup/Sessions/agentTokenAuth';
import Setup from '../setup/Setup';
import { numberSeriesMember } from './incomingLetterNumber';

export type LetterApprovalResult = {
    /** Pismo zostało zatwierdzone tym wywołaniem (status i autor ustawione). */
    approved: boolean;
    /** Dopisano zdarzenie APPROVED. */
    eventAdded: boolean;
    /** Status pisma w bazie po wywołaniu ('' gdy pusty). */
    status: string;
};

export type LetterSearchParams = {
    ids?: number[];
    projectId?: string;
    _project?: ProjectData;
    _contract?: ContractData;
    _offer?: OfferData;
    _case?: CaseData;
    _entities?: EntityData[];
    searchText?: string;
    contractId?: number;
    offerId?: number;
    milestoneId?: string;
    creationDateFrom?: string;
    creationDateTo?: string;
    statuses?: string[];
    /** APPROVED = pisma w „Dokumentacji zatwierdzonej"; REMAINING = pisma na
     *  kontraktach z włączoną dokumentacją, jeszcze niezatwierdzone. */
    approvedDocumentationFilter?: 'APPROVED' | 'REMAINING';
};

export type LetterFindParams = {
    orConditions: LetterSearchParams[];
    milestoneParentType: 'CONTRACT' | 'OFFER';
    userData: UserData;
    scope?: ProjectScope;
};

export type IncomingLetterNumberConflict = {
    id: number;
    number: string;
    isOur: boolean;
    description: string;
    creationDate: string;
    registrationDate: string;
    senderNames: string;
    contractNumber: string;
    gdDocumentId?: string;
};

export default class LetterRepository extends BaseRepository<Letter> {
    constructor() {
        super('Letters');
    }

    async references(id: number, user: MailReader, conn?: mysql.PoolConnection) {
        // W transakcji edycji NULL rezerwujemy dla ukrytych pól. Puste pole można wypełnić.
        const project = (field: string) => letterReference(user, conn ? `COALESCE(${field},'')` : field);
        const [row] = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${project('l.RelatedLetterNumber')} relatedLetterNumber,
                    ${project('l.ResponseIKNumber')} responseIKNumber
             FROM Letters l WHERE l.Id=? AND ${visible(user, privateLetter('l'))} ${conn ? 'FOR UPDATE' : ''}`,
            conn, [id]) as Pick<Letter, 'relatedLetterNumber' | 'responseIKNumber'>[];
        return row;
    }

    async canExport(id: number): Promise<boolean> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT 1 FROM Letters l WHERE l.Id=? AND NOT ${privateLetter('l')}`, undefined, [id]);
        return (rows as unknown[]).length > 0;
    }

    async findNumberSeries(baseNumber: string): Promise<string[]> {
        const prefix = `${baseNumber}|`;
        const sql = mysql.format(
            `SELECT Number
             FROM Letters
             WHERE IsOur = 0
               AND (Number = ? OR LEFT(Number, ?) = ?)`,
            [baseNumber, prefix.length, prefix]
        );
        const rows = (await ToolsDb.getQueryCallbackAsync(sql)) as Array<{
            Number: string;
        }>;
        return rows
            .map((row) => String(row.Number))
            .filter((number) => numberSeriesMember(baseNumber, number));
    }

    async findContractNumber(contractId: number): Promise<string | undefined> {
        const sql = mysql.format(
            'SELECT Number FROM Contracts WHERE Id = ? LIMIT 1',
            [contractId]
        );
        const rows = (await ToolsDb.getQueryCallbackAsync(sql)) as Array<{
            Number: string;
        }>;
        return rows[0]?.Number ? String(rows[0].Number).trim() : undefined;
    }

    async findIncomingNumberConflicts(
        baseNumber: string,
        scope?: ProjectScope, user?: MailReader
    ): Promise<IncomingLetterNumberConflict[]> {
        const prefix = `${baseNumber}|`;
        const sql = mysql.format(
            `SELECT
                Letters.Id,
                Letters.Number,
                Letters.IsOur,
                Letters.Description,
                Letters.CreationDate,
                Letters.RegistrationDate,
                Letters.GdDocumentId,
                GROUP_CONCAT(DISTINCT Contracts.Number ORDER BY Contracts.Number SEPARATOR ', ') AS ContractNumber,
                GROUP_CONCAT(DISTINCT Entities.Name ORDER BY Entities.Name SEPARATOR ', ') AS SenderNames
             FROM Letters
             JOIN Letters_Cases ON Letters_Cases.LetterId = Letters.Id
             JOIN Cases ON Cases.Id = Letters_Cases.CaseId
             JOIN Milestones ON Milestones.Id = Cases.MilestoneId
             JOIN Contracts ON Contracts.Id = Milestones.ContractId
             LEFT JOIN Letters_Entities
                ON Letters_Entities.LetterId = Letters.Id
                AND Letters_Entities.LetterRole = 'MAIN'
             LEFT JOIN Entities ON Entities.Id = Letters_Entities.EntityId
             WHERE Letters.IsOur = 0 AND ${visible(user, privateLetter('Letters'))}
               AND (Letters.Number = ? OR LEFT(Letters.Number, ?) = ?)
               AND ${makeProjectScopeCondition('Contracts.ProjectOurId', scope)}
             GROUP BY Letters.Id, Letters.Number, Letters.IsOur, Letters.Description,
                Letters.CreationDate, Letters.RegistrationDate,
                Letters.GdDocumentId
             ORDER BY Letters.Id`,
            [baseNumber, prefix.length, prefix]
        );
        const rows = (await ToolsDb.getQueryCallbackAsync(sql)) as any[];
        return rows
            .filter((row) =>
                numberSeriesMember(baseNumber, String(row.Number))
            )
            .map((row) => ({
                id: row.Id,
                number: String(row.Number),
                isOur: !!row.IsOur,
                description: ToolsDb.sqlToString(row.Description),
                creationDate: row.CreationDate,
                registrationDate: row.RegistrationDate,
                senderNames: ToolsDb.sqlToString(row.SenderNames),
                contractNumber: String(row.ContractNumber),
                gdDocumentId: row.GdDocumentId || undefined,
            }));
    }

    /**
     * Stan pisma z bazy potrzebny do decyzji o operacjach na Dysku Google.
     *
     * Osobne, wąskie zapytanie zamiast `find()`, bo `find()` wymaga kontekstu
     * projektu i uprawnień, a tutaj chodzi o jedno pismo po kluczu głównym.
     * Identyfikatory dokumentu i folderu MUSZĄ pochodzić stąd, nie z żądania —
     * to na ich podstawie kasowane są skróty na Dysku.
     */
    async findEditContextById(
        letterId: number
    ): Promise<LetterDbEditContext | undefined> {
        const letterSql = mysql.format(
            `SELECT Id, ProjectId, IsOur, Number, Description, CreationDate, RegistrationDate,
                    Status, GdDocumentId, GdFolderId
             FROM Letters WHERE Id = ?`,
            [letterId]
        );
        const letterRows: any[] = <any[]>(
            await ToolsDb.getQueryCallbackAsync(letterSql)
        );
        if (!letterRows.length) return undefined;
        const row = letterRows[0];

        const entitiesSql = mysql.format(
            `SELECT EntityId, LetterRole FROM Letters_Entities WHERE LetterId = ?`,
            [letterId]
        );
        const entityRows: any[] = <any[]>(
            await ToolsDb.getQueryCallbackAsync(entitiesSql)
        );

        return {
            id: row.Id,
            projectId: row.ProjectId,
            isOur: !!row.IsOur,
            number: row.Number,
            description: ToolsDb.sqlToString(row.Description),
            creationDate: row.CreationDate,
            registrationDate: row.RegistrationDate,
            status: row.Status,
            gdDocumentId: row.GdDocumentId,
            gdFolderId: row.GdFolderId,
            entityKeys: entityRows
                .map((entity) => `${entity.LetterRole}:${entity.EntityId}`)
                .sort(),
        };
    }

    /**
     * Jedyna reguła zatwierdzenia pisma wychodzącego: status "Zatwierdzony", autor i zdarzenie APPROVED.
     * Woła się ją w transakcji wołającego (zatwierdzenie ręczne, edycja, podpis).
     *
     * `editedFrom` to status SPRZED edycji: edit() zapisał już "Zatwierdzony", więc o tym,
     * czy to nowe zatwierdzenie, decyduje stan wcześniejszy, nie bieżący.
     * Wysłane i zatwierdzone ze zdarzeniem zostają bez zmian. Dwa wyjątki z danych: pismo bez
     * statusu z istniejącym APPROVED (stare zatwierdzenia) dostaje tylko status i autora, a pismo
     * "Zatwierdzony" bez zdarzenia (status wpisany wprost) dostaje brakujące zdarzenie.
     */
    async approve(
        letterId: number,
        personId: number,
        comment: string | null,
        conn: mysql.PoolConnection,
        editedFrom?: string | null
    ): Promise<LetterApprovalResult> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT Status, IsOur, (SELECT State FROM MailDispatches WHERE LetterId=Letters.Id FOR UPDATE) AS DispatchState FROM Letters WHERE Id = ? FOR UPDATE`,
            conn,
            [letterId]
        )) as any[];
        assertMutable(rows[0]?.DispatchState);
        const current: string = rows[0]?.Status ?? '';
        const unchanged = { approved: false, eventAdded: false, status: current };
        if (!rows.length || !rows[0].IsOur) return unchanged;
        const before = editedFrom !== undefined ? editedFrom ?? '' : current;
        if (current === 'Wysłany') return unchanged;

        let eventAdded = true;
        if (before === '' || before === 'Zatwierdzony') {
            const events = (await ToolsDb.getQueryCallbackAsync(
                `SELECT Id FROM LetterEvents WHERE LetterId = ? AND EventType = ? LIMIT 1`,
                conn,
                [letterId, Setup.LetterEventType.APPROVED]
            )) as any[];
            eventAdded = events.length === 0;
            if (before === 'Zatwierdzony' && !eventAdded) return unchanged;
        }
        await ToolsDb.executeSQL(
            `UPDATE Letters SET Status = 'Zatwierdzony', EditorId = ? WHERE Id = ?`,
            [personId, letterId],
            conn
        );
        if (eventAdded)
            await ToolsDb.executeSQL(
                `INSERT INTO LetterEvents (LetterId, EditorId, EventType, Comment) VALUES (?, ?, ?, ?)`,
                [letterId, personId, Setup.LetterEventType.APPROVED, comment],
                conn
            );
        return { approved: true, eventAdded, status: 'Zatwierdzony' };
    }

    async findProjectIdsForCases(
        caseIds: number[]
    ): Promise<{ caseId: number; projectId: number }[]> {
        if (!caseIds.length) return [];
        const sql = mysql.format(
            `SELECT Cases.Id AS CaseId, Projects.Id AS ProjectId
             FROM Cases
             JOIN Milestones ON Milestones.Id = Cases.MilestoneId
             JOIN Contracts ON Contracts.Id = Milestones.ContractId
             JOIN Projects ON Projects.OurId = Contracts.ProjectOurId
             WHERE Cases.Id IN (?)`,
            [caseIds]
        );
        const rows = (await ToolsDb.getQueryCallbackAsync(sql)) as any[];
        return rows.map((row) => ({
            caseId: Number(row.CaseId),
            projectId: Number(row.ProjectId),
        }));
    }

    /**
     * Pobiera listę pism z bazy danych na podstawie warunków wyszukiwania
     * @param params - obiekt z parametrami wyszukiwania
     * @returns tablica instancji Letter (konkretne podklasy: OurLetterContract, IncomingLetterOffer, etc.)
     */
    async find(params: LetterFindParams): Promise<Letter[]> {
        const { orConditions, milestoneParentType, userData, scope } = params;
        const access = letterListAccess(userData, scope, milestoneParentType);

        const sql = `SELECT 
                Letters.Id,
                Letters.IsOur,
                Letters.Number,
                Letters.Description,
                Letters.CreationDate,
                Letters.RegistrationDate,
                Letters.GdDocumentId,
                Letters.GdFolderId,
                Letters.Status,
                Letters.LetterFilesCount,
                Letters.LastUpdated,
                ${letterReference(userData, 'Letters.RelatedLetterNumber')} AS RelatedLetterNumber,
                Letters.ResponseDueDate,
                ${letterReference(userData, 'Letters.ResponseIKNumber')} AS ResponseIKNumber,
                Letters.AddedToApprovedDocumentation,

                -- Pobieranie danych powiązanego projektu
                Projects.Id AS ProjectId,
                Projects.OurId AS ProjectOurId,
                Projects.GdFolderId AS ProjectGdFolderId,
                Projects.LettersGdFolderId,
    
                -- Pobieranie danych powiązanej oferty
                Offers.Id AS OfferId,
                Offers.Alias AS OfferAlias,
                Offers.Description AS OfferDescription,
                Offers.CityId AS OfferCityId,
    
                -- Pobieranie edytora listu
                LastEventEditor.Id AS LastEventEditorId,
                LastEventEditor.Name AS LastEventEditorName,
                LastEventEditor.Surname AS LastEventEditorSurname,
                LastEventEditor.Email AS LastEventEditorEmail,
    
                -- Pobieranie ostatniego zdarzenia dla listu
                LastLetterEvent.Id AS LastEventId,
                LastLetterEvent.EventType AS LastEventType,
                LastLetterEvent.Comment AS LastEventComment,
                LastLetterEvent.AdditionalMessage AS LastEventAdditionalMessage,
                LastLetterEvent.VersionNumber AS LastEventVersionNumber,
                LastLetterEvent.LastUpdated AS LastEventDate,
                LastLetterEvent.GdFilesJSON AS LastEventGdFilesJSON,
                LastLetterEvent.RecipientsJSON AS LastEventRecipientsJSON,

                -- Tożsamość autora ZDARZENIA UTWORZENIA (nie ostatniego zdarzenia
                -- i nie autora wiersza) — z niej liczy się znacznik pisma agenta.
                -- Tylko konto (ROD-5): zaszła kolumna Persons.SystemEmail nie jest czytana.
                CreationEventEditorAccount.SystemEmail AS CreationEventEditorSystemEmail,
                CreationLetterEvent.IsByAgent AS CreationEventIsByAgent,
    
                -- Pobieranie powiązanych encji i spraw
                GROUP_CONCAT(Entities.Name SEPARATOR ', ') AS EntityNames,
                GROUP_CONCAT(Cases.Name SEPARATOR ', ') AS CaseNames,
                GROUP_CONCAT(CaseTypes.Name SEPARATOR ', ') AS CaseTypesNames
    
            ${access.from}

            -- Podzapytanie wybierające najnowsze zdarzenie dla każdego listu
            LEFT JOIN (
                SELECT LetterId, MAX(Id) AS MaxEventId
                FROM LetterEvents
                GROUP BY LetterId
            ) AS LatestLetterEvents ON LatestLetterEvents.LetterId = Letters.Id
    
            -- Połączenie z tabelą LetterEvents na podstawie najnowszego zdarzenia
            LEFT JOIN LetterEvents AS LastLetterEvent ON LastLetterEvent.Id = LatestLetterEvents.MaxEventId
    
            -- Połączenie z tabelą Persons, aby pobrać dane osoby, która utworzyła zdarzenie
            LEFT JOIN Persons AS LastEventEditor ON LastEventEditor.Id = LastLetterEvent.EditorId

            ${this.makeCreationEventJoins()}
            WHERE (${ToolsDb.makeOrGroupsConditions(
                orConditions,
                (group: LetterSearchParams) => this.makeAndConditions(group, userData)
            )})
            AND ${access.where}
            GROUP BY Letters.Id
            ORDER BY Letters.RegistrationDate DESC, Letters.CreationDate DESC;`;

        const rows: any[] = <any[]>await ToolsDb.getQueryCallbackAsync(sql);

        // Association hydration belongs to LettersController, after scoped selection.
        return rows.map((row) => this.mapRowToModel(row));
    }

    /**
     * Złączenia do ZDARZENIA UTWORZENIA pisma.
     *
     * Osobne od złączeń z ostatnim zdarzeniem i nie do zastąpienia nimi: autorstwo pisma
     * przechodzi na człowieka przy zatwierdzeniu, więc ostatnie zdarzenie i autor wiersza
     * przestają wskazywać agenta. Znacznik „założył agent” jest faktem historycznym.
     *
     * Podzapytanie z MIN(Id) zamiast prostego złączenia po EventType, żeby pismo z dwoma
     * zdarzeniami CREATED nie zdublowało wiersza. Tożsamość z PersonAccounts, tak samo jak
     * w PersonRepository.getSystemRole — rozstrzyga SystemEmail konta, nigdy Id
     * (Id konta agenta jest inne lokalnie i na produkcji). Od ROD-5 bez złączenia z Persons:
     * zaszła kolumna Persons.SystemEmail nie jest czytana.
     */
    private makeCreationEventJoins(): string {
        return `LEFT JOIN (
                SELECT LetterId, MIN(Id) AS CreationEventId
                FROM LetterEvents
                WHERE EventType = ${mysql.escape(
                    Setup.LetterEventType.CREATED
                )}
                GROUP BY LetterId
            ) AS CreationLetterEvents ON CreationLetterEvents.LetterId = Letters.Id
            LEFT JOIN LetterEvents AS CreationLetterEvent
                ON CreationLetterEvent.Id = CreationLetterEvents.CreationEventId
            LEFT JOIN PersonAccounts AS CreationEventEditorAccount
                ON CreationEventEditorAccount.PersonId = CreationLetterEvent.EditorId
                AND CreationEventEditorAccount.IsActive = 1`;
    }

    /**
     * Czy adres tożsamości należy do konta agenta.
     * Porównanie po SystemEmail — ta sama stała, którą posługuje się warstwa wejścia agenta.
     */
    private isAgentSystemEmail(systemEmail: unknown): boolean {
        if (typeof systemEmail !== 'string') return false;
        return (
            systemEmail.trim().toLowerCase() ===
            AGENT_SYSTEM_EMAIL.toLowerCase()
        );
    }

    /**
     * Mapowanie pól pisma; powiązania dołącza LettersController.find.
     */
    protected mapRowToModel(row: any): Letter {
        return this.mapRowToModelWithContext(row, [], []);
    }

    /**
     * Mapuje surowe dane z bazy na odpowiednią instancję Letter
     */
    protected mapRowToModelWithContext(
        row: any,
        _casesAssociationsPerProject: any[],
        _letterEntitiesPerProject: any[]
    ): Letter {
        const _casesAssociationsPerLetter = _casesAssociationsPerProject.filter(
            (item) => item.letterId == row.Id
        );
        const _letterEntitiesMainPerLetter = _letterEntitiesPerProject.filter(
            (item) => item.letterId == row.Id && item.letterRole == 'MAIN'
        );
        const _letterEntitiesCcPerLetter = _letterEntitiesPerProject.filter(
            (item) => item.letterId == row.Id && item.letterRole == 'CC'
        );

        // Określ typ Letter na podstawie danych z bazy
        const LetterType = this.getLetterType(row);

        // Przygotuj parametry inicjalizacyjne
        const initParams = this.makeInitParams(
            row,
            _casesAssociationsPerLetter,
            _letterEntitiesMainPerLetter,
            _letterEntitiesCcPerLetter
        );

        // Zwróć nową instancję odpowiedniego typu
        return new LetterType(initParams);
    }

    /**
     * Określa właściwą klasę Letter na podstawie danych z bazy
     * WAŻNE: Ta sama logika co w LettersController.getLetterType()
     */
    private getLetterType(row: any): new (params: any) => Letter {
        // Our Letter Contract (nowy typ - Id == Number)
        if (row.IsOur && row.Id == row.Number && row.ProjectId) {
            return OurLetterContract;
        }
        // Our Letter Contract (stary typ - Id != Number)
        if (row.IsOur && row.Id != row.Number) {
            return OurOldTypeLetter;
        }
        // Our Letter Offer
        if (row.IsOur && row.OfferId) {
            return OurLetterOffer;
        }
        // Incoming Letter Contract
        if (!row.IsOur && row.ProjectId) {
            return IncomingLetterContract;
        }
        // Incoming Letter Offer
        if (!row.IsOur && row.OfferId) {
            return IncomingLetterOffer;
        }

        // Błąd - nieprawidłowe dane (brak ProjectId i OfferId)
        throw new Error(
            `Cannot determine Letter type for Letter ID: ${row.Id}. ` +
                `IsOur: ${row.IsOur}, ProjectId: ${row.ProjectId}, OfferId: ${row.OfferId}`
        );
    }

    /**
     * Przygotowuje parametry inicjalizacyjne dla Letter (routing do odpowiedniej metody)
     */
    private makeInitParams(
        row: any,
        _casesAssociationsPerLetter: LetterCase[],
        _letterEntitiesMainPerLetter: LetterEntity[],
        _letterEntitiesCcPerLetter: LetterEntity[]
    ): any {
        const LetterType = this.getLetterType(row);

        switch (LetterType) {
            case OurLetterContract:
            case IncomingLetterContract:
                return this.createLetterContractInitParam(
                    row,
                    _casesAssociationsPerLetter,
                    _letterEntitiesMainPerLetter,
                    _letterEntitiesCcPerLetter
                );
            case OurLetterOffer:
            case IncomingLetterOffer:
                return this.createLetterOfferInitParam(
                    row,
                    _casesAssociationsPerLetter,
                    _letterEntitiesMainPerLetter,
                    _letterEntitiesCcPerLetter
                );
            case OurOldTypeLetter:
                return this.createOurOldTypeLetterContractInitParam(
                    row,
                    _casesAssociationsPerLetter,
                    _letterEntitiesMainPerLetter,
                    _letterEntitiesCcPerLetter
                );
            default:
                throw new Error(
                    'No params creator found for type: ' + LetterType.name
                );
        }
    }

    /**
     * Tworzy bazowe parametry dla Letter (wspólne dla wszystkich typów)
     */
    private createLetterInitParam(
        row: any,
        _casesAssociationsPerLetter: LetterCase[],
        _letterEntitiesMainPerLetter: LetterEntity[],
        _letterEntitiesCcPerLetter: LetterEntity[]
    ): any {
        return {
            id: row.Id,
            number: row.Number,
            isOur: row.IsOur,
            description: ToolsDb.sqlToString(row.Description),
            creationDate: row.CreationDate,
            registrationDate: row.RegistrationDate,
            gdDocumentId: row.GdDocumentId,
            gdFolderId: row.GdFolderId,
            letterFilesCount: row.LetterFilesCount,
            status: row.Status,
            _lastUpdated: row.LastUpdated,
            relatedLetterNumber: row.RelatedLetterNumber,
            responseDueDate: row.ResponseDueDate,
            responseIKNumber: row.ResponseIKNumber,
            addedToApprovedDocumentation: !!row.AddedToApprovedDocumentation,
            // Agent właściciela po koncie, agent pracownika po znaku zdarzenia (SBZ-1).
            _isCreatedByAgent:
                this.isAgentSystemEmail(row.CreationEventEditorSystemEmail) ||
                !!row.CreationEventIsByAgent,

            _cases: _casesAssociationsPerLetter.map((item) => item._case),
            _entitiesMain: _letterEntitiesMainPerLetter.map(
                (item) => item._entity
            ),
            _entitiesCc: _letterEntitiesCcPerLetter.map((item) => item._entity),
            _editor: {
                id: row.LastEventEditorId,
                name: row.LastEventEditorName,
                surname: row.LastEventEditorSurname,
            },
            _lastEvent: new LetterEvent({
                id: row.LastEventId,
                letterId: row.Id,
                eventType: row.LastEventType,
                _lastUpdated: row.LastEventDate,
                comment: ToolsDb.sqlToString(row.LastEventComment),
                additionalMessage: ToolsDb.sqlToString(
                    row.LastEventAdditionalMessage
                ),
                versionNumber: row.LastEventVersionNumber,
                _editor: {
                    id: row.LastEventEditorId,
                    name: ToolsDb.sqlToString(row.LastEventEditorName),
                    surname: ToolsDb.sqlToString(row.LastEventEditorSurname),
                    email: ToolsDb.sqlToString(row.LastEventEditorEmail),
                },
                gdFilesJSON: row.LastEventGdFilesJSON,
                recipientsJSON: row.LastEventRecipientsJSON,
            }),
        };
    }

    /**
     * Tworzy parametry dla Letter powiązanego z Contract
     */
    private createLetterContractInitParam(
        row: any,
        _casesAssociationsPerLetter: LetterCase[],
        _letterEntitiesMainPerLetter: LetterEntity[],
        _letterEntitiesCcPerLetter: LetterEntity[]
    ): any {
        const letterParams = this.createLetterInitParam(
            row,
            _casesAssociationsPerLetter,
            _letterEntitiesMainPerLetter,
            _letterEntitiesCcPerLetter
        );

        return {
            ...letterParams,
            _project: {
                id: row.ProjectId,
                ourId: row.ProjectOurId,
                gdFolderId: row.ProjectGdFolderId,
                lettersGdFolderId: row.LettersGdFolderId,
            },
        };
    }

    /**
     * Tworzy parametry dla Letter powiązanego z Offer
     */
    private createLetterOfferInitParam(
        row: any,
        _casesAssociationsPerLetter: LetterCase[],
        _letterEntitiesMainPerLetter: LetterEntity[],
        _letterEntitiesCcPerLetter: LetterEntity[]
    ): any {
        const letterParams = this.createLetterInitParam(
            row,
            _casesAssociationsPerLetter,
            _letterEntitiesMainPerLetter,
            _letterEntitiesCcPerLetter
        );

        return {
            ...letterParams,
            _offer: {
                id: row.OfferId,
                alias: row.OfferAlias,
                description: row.OfferDescription,
            },
        };
    }

    /**
     * Tworzy parametry dla starego typu Letter (OurOldTypeLetter)
     */
    private createOurOldTypeLetterContractInitParam(
        row: any,
        _casesAssociationsPerLetter: LetterCase[],
        _letterEntitiesMainPerLetter: LetterEntity[],
        _letterEntitiesCcPerLetter: LetterEntity[]
    ): any {
        const params = this.createLetterContractInitParam(
            row,
            _casesAssociationsPerLetter,
            _letterEntitiesMainPerLetter,
            _letterEntitiesCcPerLetter
        );

        return { ...params, isOur: true };
    }

    /**
     * Tworzy warunek filtrowania po odbiorcach (MAIN lub CC)
     */
    private makeEntitiesCondition(entities: EntityData[] | undefined): string {
        if (!entities || entities.length === 0) return '1';
        const entityIds = entities.map((e) => e.id).filter(Boolean);
        if (entityIds.length === 0) return '1';
        return entityIds
            .map((id) =>
                mysql.format(
                    `EXISTS (SELECT 1 FROM Letters_Entities le_f WHERE le_f.LetterId = Letters.Id AND le_f.EntityId = ?)`,
                    [id]
                )
            )
            .join(' AND ');
    }

    /**
     * Szuka każdego słowa w tym, co rejestr pokazuje w wierszu: piśmie, sprawie, kontrakcie,
     * podmiotach i mieście. Podmioty idą przez EXISTS, bo złączenie daje po jednym odbiorcy
     * na wiersz i dwa słowa z różnych odbiorców nigdy by się nie spotkały.
     */
    private makeSearchTextCondition(searchText: string | undefined, user?: MailReader): string {
        const words = searchText?.split(/\s+/).filter(Boolean) ?? [];
        if (!words.length) return '1';
        return words
            .map((word) => {
                const like = 'LIKE ' + mysql.escape(`%${escapeLike(word)}%`);
                const any = (...columns: string[]) =>
                    columns.map((column) => `${column} ${like}`).join(' OR ');
                const entity = any('e_s.Name', 'e_s.ShortName', 'e_s.Address');
                return `(${any(
                    'Letters.Description',
                    'Letters.Number',
                    letterReference(user, 'Letters.RelatedLetterNumber'),
                    letterReference(user, 'Letters.ResponseIKNumber'),
                    'Letters.Status',
                    'Cases.Name',
                    'CaseTypes.Name',
                    'Milestones.Name',
                    'Projects.OurId',
                    'Contracts.Number',
                    'Contracts.Alias',
                    'Contracts.Name',
                    'Contracts.OurIdRelated',
                    'Offers.Alias',
                    'Offers.Description',
                    'LastEventEditor.Name',
                    'LastEventEditor.Surname'
                )}
                    OR EXISTS (SELECT 1 FROM Letters_Entities le_s JOIN Entities e_s ON e_s.Id = le_s.EntityId
                        WHERE le_s.LetterId = Letters.Id AND (${entity}))
                    OR EXISTS (SELECT 1 FROM Contracts_Entities ce_s JOIN Entities e_s ON e_s.Id = ce_s.EntityId
                        WHERE ce_s.ContractId = Contracts.Id AND (${entity}))
                    OR EXISTS (SELECT 1 FROM MilestoneTypes mt_s WHERE mt_s.Id = Milestones.TypeId AND ${any('mt_s.Name')})
                    OR EXISTS (SELECT 1 FROM ContractTypes ct_s WHERE ct_s.Id = Contracts.TypeId AND ${any('ct_s.Name')})
                    OR EXISTS (SELECT 1 FROM OurContractsData oc_s LEFT JOIN Cities c_s ON c_s.Id = oc_s.CityId
                        WHERE (oc_s.Id = Contracts.Id OR oc_s.OurId = Contracts.OurIdRelated) AND (${any('oc_s.OurId', 'c_s.Name')})))`;
            })
            .join(' AND ');
    }

    /**
     * Tworzy warunki AND dla pojedynczej grupy parametrów wyszukiwania
     */
    makeAndConditions(searchParams: LetterSearchParams, user?: MailReader): string {
        const idsCondition = searchParams.ids
            ? searchParams.ids.length
                ? mysql.format('Letters.Id IN (?)', [searchParams.ids])
                : '0'
            : '1';
        const projectOurId =
            searchParams._project?.ourId || searchParams.projectId;
        const contractId =
            searchParams._contract?.id || searchParams.contractId;
        const offerId = searchParams._offer?.id || searchParams.offerId;
        const caseId = searchParams._case?.id;

        const projectCondition = projectOurId
            ? mysql.format(`Projects.OurId = ? `, [projectOurId])
            : '1';

        const contractCondition = contractId
            ? milestoneVisibilitySql({ contractId })
            : '1';

        const offerCondition = offerId
            ? mysql.format(`Offers.Id = ? `, [offerId])
            : '1';

        const milestoneCondition = searchParams.milestoneId
            ? mysql.format(`Milestones.Id = ? `, [searchParams.milestoneId])
            : '1';

        const caseCondition = caseId
            ? mysql.format(`Cases.Id = ? `, [caseId])
            : '1';

        const creationDateFromCondition = searchParams.creationDateFrom
            ? mysql.format(`Letters.CreationDate >= ? `, [
                  ToolsDate.dateDMYtoYMD(searchParams.creationDateFrom),
              ])
            : '1';

        const creationDateToCondition = searchParams.creationDateTo
            ? mysql.format(`Letters.CreationDate <= ? `, [
                  searchParams.creationDateTo,
              ])
            : '1';

        const statusesCondition =
            searchParams.statuses && searchParams.statuses.length > 0
                ? mysql.format(`Letters.Status IN (?)`, [searchParams.statuses])
                : '1';

        const searchTextCondition = this.makeSearchTextCondition(
            searchParams.searchText?.toString(), user
        );

        const entitiesCondition = this.makeEntitiesCondition(searchParams._entities);

        // „dokumentacja zatwierdzona" vs „pozostałe" (tylko kontrakty z włączoną flagą)
        const approvedDocumentationCondition =
            searchParams.approvedDocumentationFilter === 'APPROVED'
                ? 'Letters.AddedToApprovedDocumentation = 1'
                : searchParams.approvedDocumentationFilter === 'REMAINING'
                ? '(Contracts.ApprovedDocumentation = 1 AND Letters.AddedToApprovedDocumentation = 0)'
                : '1';

        const conditions = `${idsCondition}
            AND ${projectCondition}
            AND ${contractCondition}
            AND ${milestoneCondition}
            AND ${caseCondition}
            AND ${creationDateFromCondition}
            AND ${creationDateToCondition}
            AND ${statusesCondition}
            AND ${searchTextCondition}
            AND ${offerCondition}
            AND ${entitiesCondition}
            AND ${approvedDocumentationCondition}`;
        return conditions;
    }

    /**
     * Dodaje wpisy APPROVED do listów, które nie mają jeszcze takiego wpisu
     */
    async autoApprove(): Promise<void> {
        const sql = `
            INSERT INTO LetterEvents (LetterId, EditorId, EventType, Comment, AdditionalMessage, VersionNumber, LastUpdated)
            SELECT 
                le.LetterId,
                125 AS EditorId, -- Stały EditorId = 125
                'APPROVED' AS EventType,
                'Pismo zatwierdzone' AS Comment,
                NULL AS AdditionalMessage,
                2 AS VersionNumber, -- Możesz dostosować numer wersji
                TIMESTAMPADD(HOUR, FLOOR(2 + RAND() * 5), le.LastUpdated) AS LastUpdated -- Dodajemy losowe 2-6 godzin
            FROM LetterEvents le
            JOIN Letters l ON le.LetterId = l.Id AND l.IsOur = TRUE -- Warunek: tylko nasze listy
            LEFT JOIN LetterEvents le2 
                ON le.LetterId = le2.LetterId 
                AND le2.EventType = 'APPROVED'
            WHERE le.EventType = 'CREATED' 
            AND le2.Id IS NULL; -- Sprawdzamy, czy 'APPROVED' jeszcze nie istnieje
        `;

        const result = await ToolsDb.executeSQL(sql);
        console.log(`AutoApprove:: dodano ${result.affectedRows} wpisów`);
    }
}
