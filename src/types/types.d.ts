// types.d.ts - Domain types and interfaces

export interface RepositoryDataItem {
    id?: number;
}

/* ---------- Panel administracyjny: słowniki ---------- */

/** Samochód służbowy (kilometrówka). Tabela Cars nie ma kolumny EditorId. */
export interface CarData extends RepositoryDataItem {
    brand: string;
    model?: string | null;
    licensePlateNumber: string;
    mileageSpreadsheetId?: string | null;
    mileageSheetGid?: number | null;
    isActive: boolean;
    comment?: string | null;
}

/** Typ nieobecności. Flagi sterują pulami, z których schodzi nieobecność. */
export interface AbsenceTypeData extends RepositoryDataItem {
    name: string;
    color: string;
    countsAgainstLimit: boolean;
    countsAsCare: boolean;
    countsAsHoliday: boolean;
    /** Czy ten typ wolno wpisać na część dnia (godziny od-do), a nie tylko na całe dni. */
    allowsPartialDay: boolean;
    /** Liczba nieobecności używających tego typu - pole wyliczane, tylko do odczytu. */
    _usageCount?: number;
    /** Ile z nich jest wpisanych na godziny - pole wyliczane, tylko do odczytu. */
    _partialUsageCount?: number;
}

/**
 * Stan ostatniej wysyłki konta osoby do FIDmana: ostatni wiersz `user.upsert` tej osoby
 * w kolejce `FidmanSyncOutbox` (D-PER-8). `requestedEnabled` mówi, czy ta wysyłka włączała
 * (true), czy wyłączała (false) konto; null = nie wiadomo (uszkodzony payload).
 * Tylko do odczytu - stan zmienia zapis konta trasą v2 i drainer kolejki.
 */
export interface FidmanUserSyncStatus {
    status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
    requestedEnabled: boolean | null;
    skipReason: string | null;
    skipReasonLabel: string | null;
    lastError: string | null;
    attempts: number;
    updatedAt: string | null;
}

/** Uprawnienia funkcyjne osoby. Klucz naturalny to personId, nie id wiersza. */
export interface StaffMemberData extends RepositoryDataItem {
    personId: number;
    isDriver: boolean;
    isInScrum: boolean;
    hasCostInvoiceAccess: boolean;
    hasBankAccess: boolean;
    canLogSiteVisits: boolean;
    canManageSbAccess: boolean;
    /** Aktywność KONTA logowania (PersonAccounts.IsActive) - odczyt; zapis wyłącznie trasą konta (U2). */
    isActive: boolean;
    /** Dane osoby z JOIN - tylko do odczytu, nie zapisywane. */
    _personName?: string;
    _personSurname?: string;
    _personEmail?: string;
    /** Nazwa podmiotu osoby (JOIN Entities) - pokazywana w komórce „Osoba". */
    _entityName?: string | null;
    _systemRoleId?: number | null;
    /**
     * Konto osoby (PersonAccounts) - w tym module TYLKO do odczytu. Rolę, e-mail systemowy
     * i flagi FIDmana oraz FIN zapisuje wyłącznie PUT /v2/persons/:personId/account.
     */
    _systemEmail?: string | null;
    _fidmanEnabled?: boolean;
    _finEnabled?: boolean;
    /** Czy osoba ma już wiersz w StaffMembers (false = same domyślne zera). */
    _hasStaffRow?: boolean;
    /** Ostatnia wysyłka konta do FIDmana; null = nigdy nie wysyłano. Tylko do odczytu. */
    _fidmanSync?: FidmanUserSyncStatus | null;
}

/** Typ rodzica Milestone - Contract lub Offer */
export type MilestoneParentType = 'CONTRACT' | 'OFFER';

export interface ProjectData extends RepositoryDataItem {
    fundingAgreementNumber?: string | null;
    program?: string | null;
    ourId: string;
    name: string;
    alias: string;
    comment: string;
    status: string;
    lettersGdFolderId?: string;
    startDate?: string;
    endDate?: string;
    gdFolderId?: string;
    _gdFolderUrl?: string;
    _ourId_Alias: string;
    financialComment?: string;
    totalValue?: string | number;
    qualifiedValue?: string | number;
    dotationValue?: string | number;
    gdFolderId: string | undefined;
    _lastUpdated?: string;
    _engineers?: EntityData[];
    _employers?: EntityData[];
}

/** Metoda rozliczenia robót — oś niezależna od trybu FIDIC w `_type`.
 *  Dziedzina ma dwie wartości; kontrakt z pozycjami obu rodzajów wpisujemy wg przeważającej.
 *  Brak wartości (`null`) znaczy „jeszcze nie wpisano", a nie trzeci stan domenowy. */
export type SettlementMethod = 'LUMP_SUM' | 'MEASUREMENT';

export interface ContractData extends RepositoryDataItem {
    name: string;
    projectOurId?: string;
    number: string;
    alias: string;
    comment: string;
    startDate?: string;
    endDate?: string;
    guaranteeEndDate?: string;
    /** Koniec rękojmi za wady — instytucja ustawowa, odrębna od gwarancji.
     *  Nieobowiązkowa: brak znaczy „termin nieustalony", nie „brak rękojmi". */
    warrantyEndDate?: string | null;
    /** Koniec Okresu Zgłaszania Wad (FIDIC DNP). Wypełniany tylko dla umów na roboty
     *  typu Żółty i Czerwony; regułę pilnuje formularz, nie baza (zob. migracja 009). */
    defectsNotificationEndDate?: string | null;
    _project: Project;
    status: string;
    gdFolderId?: string;
    meetingProtocolsGdFolderId?: string;
    _type: ContractTypeData;
    value?: string | number;
    _remainingNotScheduledValue?: string | number;
    _remainingNotIssuedValue?: string | number;
    _folderName?: string;
    _gdFolderUrl?: string;
    _ourIdOrNumber_Alias?: string;
    _ourIdOrNumber_Name?: string;
    _lastUpdated?: string;
    _contractors?: Entity[];
    /** Lider konsorcjum: Id podmiotu z `_contractors`. Prefiks `_` nie jest ozdobą —
     *  znacznik jest przechowywany na wierszu powiązania (`Contracts_Entities.IsLeader`),
     *  a nie na kontrakcie, więc ToolsDb ma to pole pominąć przy zapisie `Contracts`.
     *  Brak wartości = kontrakt bez wskazanego lidera; to stan normalny, nie brak danych. */
    _leaderEntityId?: number;
    _engineers?: Entity[];
    _employers?: Entity[];
    _contractRangesPerContract?: ContractRangePerContractData[];
    _contractRangesNames?: string[];
    lettersShortcutsInSubfolder?: boolean;
    approvedDocumentation?: boolean;
    /** „Objęta synchronizacją" (WYK-1, migracja 012, `Contracts.FidmanSyncEnabled`) — zgoda
     *  na wysyłkę tej umowy do FIDmana. Zapisywalne, więc BEZ prefiksu `_`; nie mylić
     *  z `_isFidmanIntegrated` niżej, które mówi o fakcie dokonanym, nie o zgodzie.
     *  `undefined` = pola nie było w żądaniu; ToolsDb je wtedy pomija, czyli zapis
     *  nieniosący znacznika nie kasuje wartości w bazie. Bramka wysyłki traktuje
     *  `undefined` jak „wykluczona" (fail-closed). */
    fidmanSyncEnabled?: boolean;
    settlementMethod?: SettlementMethod | null;
    /** Stan integracji z FIDmanem, wyliczany przy odczycie z `Contracts.FidmanContractId`.
     *  `undefined` = typ umowy w ogóle nie podlega synchronizacji (front nie rysuje wtedy
     *  plakietki). Pole tylko do odczytu — prefiks `_` sprawia, że ToolsDb pomija je przy
     *  zapisie, więc nie ma szansy nadpisać linku. */
    _isFidmanIntegrated?: boolean;
    /** Kontrola „czy wgrano umowę na Dysk" (migracja 010). `true` = sprawdzono i brakuje,
     *  `false` = sprawdzono i jest, `undefined` = NIE sprawdzano (umowa bez sprawy „umowa"
     *  albo kontrola tam nie dotarła). Front rysuje plakietkę wyłącznie przy `true`. */
    _isContractDocumentMissing?: boolean;
    /** Kiedy kontrola ostatnio to ustaliła — bez tego flaga nie mówi, czy opisuje dziś. */
    _contractDocumentCheckedAt?: string;
    /** Folder, w którym umowa ma leżeć. Plakietka braku jest odnośnikiem prowadzącym tam. */
    _contractDocumentFolderUrl?: string;
}

export interface OurContractData extends ContractData {
    _admin?: Person;
    _manager?: Person;
    ourId: string;
    _ourType: string;
    _admin?: Person;
    _city?: City;
    /** Nabywca FV (Podmiot2 KSeF) dla umow klasy JST — FK do Entities.Id, opcjonalny. */
    invoiceBuyerEntityId?: number;
    _invoiceBuyer?: EntityData;
}
export interface OtherContractData extends ContractData {
    _contractors?: Entity[];
    _ourContract?: OurContract;
    materialCardsGdFolderId?: string;
}

export interface ContractMeetingNoteData extends RepositoryDataItem {
    contractId: number;
    meetingId?: number | null;
    sequenceNumber: number;
    title: string;
    description?: string | null;
    meetingDate?: string | null;
    protocolGdId?: string | null;
    gdDocumentId?: string | null;
    _documentOpenUrl?: string;
    createdByPersonId?: number | null;
    createdAt?: string;
    _documentEditUrl?: string;
    _contract?: ContractData;
    _createdBy?: PersonData;
    _lastUpdated?: string;
}

export interface ContractMeetingNoteCreatePayload {
    contractId: number;
    meetingId?: number | null;
    title: string;
    description?: string | null;
    meetingDate?: string | null;
    protocolGdId?: string | null;
    createdByPersonId?: number | null;
}

export type MeetingArrangementStatus = 'PLANNED' | 'DISCUSSED' | 'CLOSED';

export interface MeetingData extends RepositoryDataItem {
    name: string;
    description?: string;
    date?: string;
    location?: string;
    contractId?: number;
    protocolGdId?: string;
    _documentEditUrl?: string;
    _contract?: ContractData;
    _lastUpdated?: string;
}

export interface MeetingCreatePayload {
    contractId: number;
    name: string;
    description?: string | null;
    date?: string | null;
    location?: string | null;
}

export interface MeetingSearchParams {
    id?: number;
    projectId?: string;
    contractId?: number;
}

export interface MeetingArrangementData extends RepositoryDataItem {
    name?: string;
    description?: string;
    deadline?: string | null;
    status?: MeetingArrangementStatus;
    meetingId?: number;
    caseId?: number;
    ownerId?: number;
    _owner?: PersonData;
    _case?: any;
    _parent?: { id?: number };
    _lastUpdated?: string;
}

export interface MeetingArrangementCreatePayload {
    meetingId: number;
    caseId: number;
    name?: string | null;
    description?: string | null;
    deadline?: string | null;
    ownerId?: number | null;
}

export interface MeetingArrangementSearchParams {
    id?: number;
    projectOurId?: string;
    contractId?: number;
    meetingId?: number;
    caseId?: number;
}

export interface ContractMeetingNoteSearchParams {
    id?: number;
    contractId?: number;
    meetingId?: number;
    sequenceNumber?: number;
    title?: string;
    protocolGdId?: string;
    createdByPersonId?: number;
    meetingDateFrom?: string;
    meetingDateTo?: string;
}

export interface ContractRangeData {
    id: number;
    name: string;
    description: string;
}

export interface ContractRangePerContractData {
    contractRangeId?: number;
    contractId?: number;
    _contractRange: ContractRangeData;
    _contract?: ContractData;
    associationComment?: string | null;
}

export interface ContractsSettlementDataData {
    id: number;
    ourId: string;
    value: number;
    totalIssuedValue: number;
    remainingValue: number;
}

export interface MilestoneData extends RepositoryDataItem {
    name: string;
    number?: number;
    description?: string;
    status?: string;
    _dates: MilestoneDateData[];
    gdFolderId?: string;
    _type: MilestoneTypeData;
    _contract?: OurContractData | OtherContractData;
    _offer?: OurOfferData | ExternalOfferData;
    contractId?: number;
    offerId?: number;
    _FolderNumber_TypeName_Name?: string;
    _folderNumber?: string;
    _folderName?: string;
    _gdFolderUrl?: string;
}

export interface MilestoneDateData extends RepositoryDataItem {
    milestoneId: number;
    _milestone?: MilestoneData;
    startDate: string;
    endDate: string;
    description?: string | null;
    lastUpdated?: string;
}
export interface CaseData extends RepositoryDataItem {
    name?: string | null;
    number?: number;
    subCaseNumber?: number;
    description?: string;
    status?: string;
    gdFolderId?: string;
    parentCaseId?: number;
    _parentCaseNumber?: number;
    _parent: MilestoneData;
    _type: CaseType;
    _folderName?: string;
    _displayNumber?: string;
    _gdFolderUrl?: string;
    _typeFolderNumber_TypeName_Number_Name?: string;
    _risk?: any;
    _processesInstances?: any[];
}

export interface TaskData extends RepositoryDataItem {
    name: string;
    description?: string;
    deadline?: string | Date | null;
    _parent: Case;
    _lastUpdated?: string;
    status: string;
    estimatedHours?: number | null;
    hoursMon?: number | null;
    hoursTue?: number | null;
    hoursWed?: number | null;
    hoursThu?: number | null;
    hoursFri?: number | null;
    ownerId?: number | null;
    _owner?: PersonData;
}

export interface ContractTypeData extends RepositoryDataItem {
    name: string;
    description?: string;
    isOur: boolean;
    status?: string;
}

export interface MilestoneTypeData extends RepositoryDataItem {
    name: string;
    description?: string;
    isInScrumByDefault?: boolean;
    isUniquePerContract: boolean;
    _isDefault?: boolean;
    _contractType?: ContractTypeData;
    _folderNumber_MilestoneTypeName?: string;
    _folderNumber?: string;
    lastUpdated?: string;
}

export interface CaseTypeData extends RepositoryDataItem {
    name: string;
    folderNumber: string;
    _folderName: string;
    isDefault: boolean;
    isUniquePerMilestone: boolean;
    isSubCaseOnly?: boolean;
    _allowsSubCases?: boolean;
    _allowedSubCaseTypeIds?: number[];
    _milestoneType: MilestoneType;
    gdFolderId?: string;
    _gdFolderUrl?: string;
    _folderPath?: string;
}

export interface GenericDocumentData extends RepositoryDataItem {
    description?: string;
    creationDate?: string;
    _documentOpenUrl?: string;
    gdDocumentId?: string | null;
    _gdFolderUrl?: string;
    gdFolderId?: string | null;
    _lastUpdated?: string;
    _entitiesMain?: EntityData[];
    _entitiesCc?: EntityData[];
    letterFilesCount?: number;
    _editor?: PersonData;
    _fileOrFolderChanged?: boolean;
    editorId?: number;
    _canUserChangeFileOrFolder?: boolean;
    _documentEditUrl?: string;
}

export interface LetterData extends GenericDocumentData {
    number?: string | number;
    registrationDate?: string;
    _editor: Person;
    _cases: CaseData[];
    _lastEvent?: OfferEventData | null;
    status: string;
    relatedLetterNumber?: string | null;
    responseDueDate?: string;
    responseIKNumber?: string | null;
    addedToApprovedDocumentation?: boolean;
    /** Koperta: mail przychodzący, z którego pismo zarejestrowano (Letters.IncomingMailId).
     *  Jeden mail może być kopertą kilku pism. Puste przy pismach wychodzących. */
    incomingMailId?: number | null;
    /** Czy pismo założył agent. Liczone ze zdarzenia utworzenia (CREATED), nie z autora
     *  wiersza ani z ostatniego zdarzenia — autorstwo przechodzi na człowieka przy
     *  zatwierdzeniu, a fakt „ten wpis założył agent” ma zostać na zawsze. */
    _isCreatedByAgent?: boolean;
}

export interface OurLetterData extends LetterData {
    _template?: DocumentTemplateData;
    /** Treść pisma wstawiana w zakres nazwany `contents` dokumentu na GD.
     *  Prefiks `_` trzyma pole poza zapisem do bazy (ToolsDb.prepareFieldsToWrite).
     *  Brak wartości = tag `#ENVI#contents#` zostaje w dokumencie nietknięty. */
    _contents?: string;
    isOur: true;
}

export interface IncomingLetterData extends LetterData {
    isOur: false;
}

export interface IncomingLetterNumberConflictData {
    id: number;
    number: string;
    isOur: boolean;
    description: string;
    creationDate: string;
    registrationDate: string;
    senderNames: string;
    contractNumber: string;
    documentUrl?: string;
}

export interface IncomingLetterNumberCheckData {
    hasConflicts: boolean;
    suggestedNumber: string;
    conflicts: IncomingLetterNumberConflictData[];
}

export interface OurLetterContractData extends OurLetterData {
    _project: ProjectData;
    projectId?: number;
}

export interface IncomingLetterContractData extends IncomingLetterData {
    _project: ProjectData;
    projectId?: number;
}

export interface OurLetterOfferData extends OurLetterData {
    _offer: OurOfferData;
}

export interface IncomingLetterOfferData extends IncomingLetterData {
    _offer: ExternalOfferData;
}

export interface LetterEventData extends RepositoryDataItem {
    letterId?: number;
    editorId?: number;
    _editor: PersonData;
    eventType: string;
    _lastUpdated?: string;
    comment?: string | null;
    additionalMessage?: string | null;
    versionNumber?: number | null;
    _recipients?: PersonData[] | null;
    recipientsJSON?: string | null;
    _gdFilesBasicData?: drive_v3.Schema$File[];
    gdFilesJSON?: string | null;
    /** 1 = zdarzenie zapisał agent osoby (SBZ-1); brak = nie zapisuj kolumny (domyślnie 0). */
    isByAgent?: 1;
}

export interface EntityData extends RepositoryDataItem {
    name?: string;
    shortName?: string;
    address?: string;
    /** GPO-2 / D-GPO-3: `null` znaczy „wyczyść numer w bazie", patrz Entity.taxNumber. */
    taxNumber?: string | null;
    /** GUS-1: REGON z rejestru GUS — 9 znaków (siedziba) albo 14 (jednostka lokalna).
     *  REG-1 / D-REG-2: `null` znaczy „wyczyść numer w bazie". */
    regon?: string | null;
    /** GUS-1: numer KRS, 10 cyfr z wiodącymi zerami, dlatego tekst a nie liczba.
     *  REG-1 / D-REG-2: `null` znaczy „wyczyść numer w bazie". */
    krs?: string | null;
    www?: string;
    email?: string;
    phone?: string;
}

export interface PersonData extends RepositoryDataItem {
    name: string;
    surname: string;
    email: string;
    phone?: string;
    cellPhone?: string;
    comment?: string;
    _alias?: string;
    position?: string;
    _entity?: EntityData;
    _nameSurnameEmail?: string;
    systemEmail?: string;
    /** GLO-P1: flaga konta (PersonAccounts), nie kolumna Persons — patrz Person.ts. */
    fidmanEnabled?: boolean;
    finEnabled?: boolean;
}

export interface PersonAccountV2Payload {
    personId: number;
    systemRoleId?: number;
    systemEmail?: string;
    googleId?: string;
    googleRefreshToken?: string;
    microsoftId?: string;
    microsoftRefreshToken?: string;
    isActive?: boolean;
    /** GLO-P1: osoba jest użytkownikiem FIDmana (logowanie kontem Google z SystemEmail). */
    fidmanEnabled?: boolean;
    finEnabled?: boolean;
    /**
     * Tylko w odpowiedzi PUT /v2/persons/:personId/account (D-PER-10, pack PER): zapis dotyczył
     * WŁASNEJ roli wołającego, więc serwer skasował jego sesję - kolejne żądania dostaną 401,
     * a klient ma powiedzieć człowiekowi, dlaczego, i przejść do logowania. Nigdy nie zapisywane.
     */
    _selfSessionRevoked?: boolean;
}

/**
 * ROD-3 (pack ROD, D-ROD-5 wariant (a)): jedno zdarzenie konta osoby = jedna zmieniona wartość
 * (rola, e-mail logowania, aktywność konta, FIDman, zakres projektów, flaga panelu).
 * Pisze wyłącznie kontroler, w tej samej transakcji co zmiana; autor = osoba z sesji.
 */
export type PersonAccountEventType =
    | 'ACCOUNT'
    | 'PROJECT_ASSIGNMENTS'
    | 'STAFF_FLAGS';

export interface PersonAccountEventData {
    id?: number;
    personId: number;
    /** Autor zmiany (osoba z sesji); null, gdy autora już nie ma w bazie. */
    editorId?: number | null;
    eventType: PersonAccountEventType;
    /** Nazwa zmienionego pola: systemRoleId, systemEmail, isActive, fidmanEnabled, finEnabled, projectOurIds, isDriver, ... */
    field: string;
    /** Wartość przed / po zmianie jako JSON (string); null = brak wartości. */
    valueBefore?: string | null;
    valueAfter?: string | null;
    /** Z bazy (DEFAULT CURRENT_TIMESTAMP); pole z `_`, więc nie jedzie w INSERT. */
    _createdAt?: string;
    _editorName?: string | null;
    _editorSurname?: string | null;
}

export interface PersonProfileV2Payload {
    personId: number;
    headline?: string;
    summary?: string;
    profileIsVisible?: boolean;
}

export interface PersonProfileV2Record extends PersonProfileV2Payload {
    id: number;
}

export interface PersonProfileExperienceV2Payload {
    organizationName?: string;
    positionName?: string;
    description?: string;
    dateFrom?: string;
    dateTo?: string;
    isCurrent?: boolean;
    sortOrder?: number;
}

export interface PersonProfileExperienceV2Record extends PersonProfileExperienceV2Payload {
    id: number;
    personProfileId: number;
}

export interface PersonProfileEducationV2Payload {
    schoolName?: string;
    degreeName?: string;
    fieldOfStudy?: string;
    dateFrom?: string;
    dateTo?: string;
    sortOrder?: number;
}

export interface PersonProfileEducationV2Record extends PersonProfileEducationV2Payload {
    id: number;
    personProfileId: number;
}

export interface SkillDictionaryPayload {
    name: string;
    description?: string | null;
}
export interface SkillDictionaryRecord extends SkillDictionaryPayload {
    id: number;
    nameNormalized: string;
}

export interface PersonProfileSkillV2Payload {
    skillId: number;
    levelCode?: string;
    yearsOfExperience?: number;
    sortOrder?: number;
}
export interface PersonProfileSkillV2Record extends PersonProfileSkillV2Payload {
    id: number;
    personProfileId: number;
    _skill?: SkillDictionaryRecord;
}

export type PublicProfileSubmissionStatus =
    | 'DRAFT'
    | 'SUBMITTED'
    | 'CLOSED'
    | 'EXPIRED';

export type PublicProfileItemType = 'EXPERIENCE' | 'EDUCATION' | 'SKILL';
export type PublicProfileItemStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED';

export interface PublicSubmissionItemDto {
    id: number;
    itemType: PublicProfileItemType;
    itemStatus: PublicProfileItemStatus;
    payload?: any;
    acceptedTargetId?: number;
    reviewedByPersonId?: number;
    reviewedAt?: string;
    reviewComment?: string;
    createdAt?: string;
    updatedAt?: string;
}

export interface PublicSubmissionDraftPayload {
    experiences?: Array<
        PersonProfileExperienceV2Payload & {
            id?: number;
            status?: PublicProfileItemStatus;
        }
    >;
    educations?: Array<
        PersonProfileEducationV2Payload & {
            id?: number;
            status?: PublicProfileItemStatus;
        }
    >;
    skills?: Array<{
        skillName?: string;
        levelCode?: string;
        yearsOfExperience?: number;
        id?: number;
        status?: PublicProfileItemStatus;
    }>;
}

export interface PublicSubmissionViewDto {
    id: number;
    linkId: number;
    personId: number;
    email?: string;
    status: PublicProfileSubmissionStatus;
    copyLink?: {
        url: string;
        expiresAt: string;
    };
    lastDispatch?: {
        recipientEmail?: string;
        status?: 'LINK_GENERATED' | 'LINK_SENT' | 'LINK_SEND_FAILED';
        eventAt: string;
        eventByPersonId?: number;
        sendNowRequested?: boolean;
    };
    submittedAt?: string;
    closedAt?: string;
    createdAt?: string;
    updatedAt?: string;
    items: PublicSubmissionItemDto[];
}

/**
 * Klauzula informacyjna publicznego formularza (ROD-7). Jedno źródło tekstu:
 * src/persons/publicProfileSubmission/publicProfileSubmissionPrivacyNotice.ts.
 * `isPlaceholder: true` = tekst zastępczy do zastąpienia przez administratora danych (front pokazuje plakietkę).
 */
export interface PublicProfilePrivacyNoticeSectionDto {
    heading: string;
    text: string;
}

export interface PublicProfilePrivacyNoticeDto {
    isPlaceholder: boolean;
    title: string;
    sections: PublicProfilePrivacyNoticeSectionDto[];
}

/** Odpowiedź GET /v2/public/experience-update/:token - widok zgłoszenia plus klauzula (tylko trasa publiczna). */
export interface PublicSubmissionPublicInfoDto extends PublicSubmissionViewDto {
    privacyNotice: PublicProfilePrivacyNoticeDto;
}

export interface PublicReviewDecisionPayload {
    decision: 'ACCEPT' | 'REJECT';
    comment?: string;
}

export interface DocumentTemplateData extends RepositoryDataItem {
    name: string;
    description?: string;
    gdId: string;
    _contents?: {
        id?: number;
        gdId?: string;
        alias: string;
        caseTypeId: number | null;
    };
    _nameContentsAlias?: string;
}

/** Uproszczone dane faktury korygującej (do wyświetlenia na liście) */
export interface CorrectionInvoiceSummary {
    id: number;
    number: string | null;
    issueDate: string;
    correctionReason?: string | null;
    _totalNetValue?: number;
}

export interface InvoiceThirdPartyData {
    entityId?: number | null;
    role: number;
    _entity?: EntityData;
}

export interface InvoiceData extends RepositoryDataItem {
    number?: string | null;
    description?: string;
    issueDate: string;
    sentDate?: string | null;
    paymentDeadline?: string | null;
    daysToPay: number;
    status: string;
    gdId?: string | null;
    _contract: OurContractData;
    _editor?: PersonData;
    _owner?: PersonData;
    _entity: EntityData;
    _lastUpdated?: string;
    _documentOpenUrl?: string;
    _totalGrossValue?: number;
    _totalNetValue?: number;
    // KSeF integration fields
    ksefCorrectionType?: 1 | 2 | 3 | null;
    ksefNumber?: string | null;
    ksefStatus?: string | null;
    ksefSessionId?: string | null;
    ksefUpo?: string | null;
    /** Czy faktura dotyczy jednostki podrzędnej JST (KSeF: JST=1) */
    isJstSubordinate?: boolean;
    /** Czy faktura dotyczy członka grupy GV (KSeF: GV=1) */
    isGvMember?: boolean;
    /** Czy należy dodać sekcję Podmiot3 w XML KSeF */
    includeThirdParty?: boolean;
    /** ID encji mapowanej do Podmiot3 */
    thirdPartyEntityId?: number | null;
    /** Dane encji mapowanej do Podmiot3 */
    _thirdParty?: EntityData;
    /** Lista podmiotów trzecich mapowanych do sekcji Podmiot3 */
    _thirdParties?: InvoiceThirdPartyData[];
    // Correction invoice fields
    /** ID faktury korygowanej (jeśli ta faktura jest korektą) */
    correctedInvoiceId?: number | null;
    /** Przyczyna korekty */
    correctionReason?: string | null;
    /** Lista faktur korygujących tę fakturę */
    _corrections?: CorrectionInvoiceSummary[];
    // Payment status (bank sync)
    paymentStatus?: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'NOT_APPLICABLE';
    paidAmount?: number;
    paymentDate?: string | null;
}

export interface InvoiceItemData extends RepositoryDataItem {
    description: string;
    quantity: number;
    unitPrice: number;
    vatTax: number;
    _parent: Invoice;
    _editor: Person;
    _lastUpdated: string;
    _grossValue: number;
    _netValue: number;
    _vatValue: number;
}

export interface SecurityData extends RepositoryDataItem {
    description: string;
    value: number;
    returnedValue: number;
    _remainingValue: number;
    deductionValue: number;
    firstPartRate: number;
    secondPartRate: number;
    firstPartExpiryDate: string;
    secondPartExpiryDate: string;
    isCash: boolean;
    status: string;
    gdFolderId: string;
    gdFolderUrl?: string;
    _contract: OurContract;
    _lastUpdated: string;
    _editor: Person;
}

export interface CityData extends RepositoryDataItem {
    name: string;
    code?: string;
}

export interface OfferData extends RepositoryDataItem {
    creationDate?: string;
    alias: string;
    description?: string;
    comment?: string;
    submissionDeadline?: string;
    _type: ContractTypeData;
    _city: CityData;
    typeId?: number;
    cityId?: number;
    form?: string;
    isOur: boolean;
    bidProcedure?: string;
    employerName?: string;
    _employer?: EntityData;
    status?: string;
    gdFolderId?: string;
    _gdFolderUrl?: string;
    _lastEvent?: OfferEventData | null;
}

export interface OurOfferData extends OfferData {
    gdDocumentId?: string;
    resourcesGdFolderId?: string;
    invitationMailId?: number | null;
    _invitationMail?: OurOfferInvitationMailToProcessData;
}

export interface ExternalOfferData extends OfferData {
    tenderUrl?: string | null;
    _offerBond?: OfferBondData | null;
}

export interface OfferBondData extends RepositoryDataItem {
    offerId?: number;
    offerAlias?: string | null;
    value: string | number;
    form: string;
    paymentData: string;
    comment?: string | null;
    status: string;
    expiryDate?: string | null;
}

export interface MailData extends RepositoryDataItem {
    uid: number;
    subject: string;
    body?: string;
    from: string;
    to: string;
    date: string;
    flags?: Set<string>;
    _lastUpdated?: string;
    editorId?: number | null;
    _editor?: PersonData;
}

/** Koperta pisma przychodzącego. Nie dziedziczy po MailData, bo tożsamością wiadomości jest
 *  RFC Message-ID, a nie UID IMAP — UID jest per-folder i zmienia się przy przeniesieniu. */
export interface IncomingMailData extends RepositoryDataItem {
    messageId: string;
    account: string;
    subject: string;
    body: string;
    from: string;
    to: string;
    /** 'YYYY-MM-DD HH:MM:SS' w UTC; model normalizuje wejście do tego kształtu */
    date: string;
    editorId?: number | null;
    agentRegisteredAt?: string | null;
    _editor?: PersonData;
    _lastUpdated?: string;
    /** liczba pism zarejestrowanych z tej koperty; 0 = mail „do decyzji” (G-PRZ-5) */
    _lettersCount?: number;
    _locationsCount?: number;
}

/** Znacznik ostatniego skanu skrzynki; jeden na (Account, Mailbox), wspólny dla wszystkich operatorów */
export interface MailScanData extends RepositoryDataItem {
    account: string;
    mailbox: string;
    /** 'YYYY-MM-DD HH:MM:SS'; granica faktycznie przetworzonego okna, nigdy z przyszłości */
    scannedUntil: string;
    lastRunAt?: string;
    editorId?: number | null;
}

export interface OfferInvitationMailToProcessData extends MailData {
    status: string;
    _ourOfferId?: number;
    _ourOffer?: OurOfferData;
}

export interface OfferEventData extends RepositoryDataItem {
    offerId?: number;
    editorId?: number;
    _editor: PersonData;
    eventType: string;
    _lastUpdated?: string;
    comment?: string | null;
    additionalMessage?: string | null;
    versionNumber?: number | null;
    _recipients?: PersonData[] | null;
    recipientsJSON?: string | null;
    _gdFilesBasicData?: drive_v3.Schema$File[];
    gdFilesJSON?: string | null;
}

export interface FinancialAidProgrammeData extends RepositoryDataItem {
    name: string;
    alias: string;
    description: string;
    url: string;
    gdFolderId: string;
    _gdFolderUrl?: string;
}

export interface FocusAreaData extends RepositoryDataItem {
    financialAidProgrammeId?: number;
    _financialAidProgramme: FinancialAidProgrammeData;
    name: string;
    alias: string;
    description: string;
    gdFolderId: string;
    _gdFolderUrl?: string;
}

export interface ApplicationCallData extends RepositoryDataItem {
    focusAreaId?: number;
    _focusArea: FocusAreaData;
    description: string;
    url: string;
    startDate: string | null;
    endDate: string | null;
    status: string;
    gdFolderId: string;
    _gdFolderUrl?: string;
}

export interface NeedData extends RepositoryDataItem {
    clientId?: number;
    _client: EntityData;
    name: string;
    description: string;
    status: string;
    applicationCallId?: number | null;
    _applicationCall?: ApplicationCallData | null;
    _focusAreas?: FocusAreaData[];
    _focusAreasNames?: string[] | undefined;
}

export interface NeedsFocusAreasData {
    needId?: number;
    focusAreaId?: number;
    _need: NeedData;
    _focusArea: FocusAreaData;
    comment?: string;
}

export interface ContractRoleData extends RepositoryDataItem {
    id: number;
    personId: number | null;
    _person?: PersonData;
    name: string;
    description: string;
    groupName: string;
    fidmanPhoneConsent?: boolean;
    contractId?: number | null;
    _contract?: OurContract | OtherContract;
}

export interface ProjectRoleData extends ContractRoleData {
    projectOurId?: string | null;
    _project?: ProjectData;
}

export type PersonPrivacyStatus =
    | { status: 'missing'; acknowledgedAt: null }
    | { status: 'confirmed' | 'outdated'; acknowledgedAt: string };
