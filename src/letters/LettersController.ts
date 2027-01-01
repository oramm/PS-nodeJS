import { canReadConfidential } from '../mailboxes/mailboxAccessPolicy';
import Lifecycle from '../contracts/milestones/sharing/MilestoneLifecycleController';
import ToolsDb from '../tools/ToolsDb';
import EnviErrors from '../tools/Errors';
import ConsolidationGuard from '../contracts/milestones/consolidation/ConsolidationWriteGuardController';
import Letter from './Letter';
import OurOldTypeLetter from './OurOldTypeLetter';
import OurLetterContract from './OurLetterContract';
import IncomingLetterOffer from './IncomingLetterOffer';
import IncomingLetterContract from './IncomingLetterContract';
import OurLetterOffer from './OurLetterOffer';
import LetterEvent from './letterEvent/LetterEvent';
import { UserData, SystemRoleName } from '../types/sessionTypes';
import LetterRepository, {
    LetterApprovalResult,
    LetterSearchParams,
} from './LetterRepository';
import OurLetter from './OurLetter';
import { OAuth2Client } from 'google-auth-library';
import PersonsController from '../persons/PersonsController';
import { withMutableLetter } from './LetterDispatchGuard';
import Setup from '../setup/Setup';
import BaseController from '../controllers/BaseController';
import mysql from 'mysql2/promise';
import LetterEntity from './associations/LetterEntity';
import LetterCase from './associations/LetterCase';
import LetterCaseRepository from './associations/LetterCaseRepository';
import ToolsGd from '../tools/ToolsGd';
import ToolsMail from '../tools/ToolsMail';
import IncomingLetter from './IncomingLetter';
import LetterValidator from './LetterValidator';
import LetterEntityAssociationsController from './associations/LetterEntityAssociationsController';
import ToolsAI from '../tools/ToolsAI';
import {
    CaseData,
    EntityData,
    IncomingLetterNumberCheckData,
} from '../types/types';
import {
    createCaseShortcuts,
    reconcileCaseShortcuts,
    syncCaseShortcutNames,
} from './resolveShortcutParentId';
import { isCasesOnlyEdit, LetterDbEditContext, stampDispatchDate } from './letterEditScope';
import { linkLetterMail } from './letterMails';
import EntitiesController from '../entities/EntitiesController';
import LetterCaseAssociationsController from './associations/LetterCaseAssociationsController';
import MilestoneRepository from '../contracts/milestones/MilestoneRepository';
import ProjectRepository from '../projects/ProjectRepository';
import ApprovedDocsController from '../contracts/milestones/approvedDocs/ApprovedDocsController';
import { ProjectScope } from '../types/sessionTypes';
import {
    generatedNumberPrefix,
    nextDuplicateNumber,
    nextGeneratedNumber,
} from './incomingLetterNumber';

export default class LettersController extends BaseController<
    Letter,
    LetterRepository
> {
    private static readonly LETTER_NUMBER_MAX_LENGTH = 64;
    private static instance: LettersController;

    constructor() {
        super(new LetterRepository());
    }

    // Singleton pattern dla zachowania kompatybilności ze statycznymi metodami
    static getInstance(): LettersController {
        if (!this.instance) {
            this.instance = new LettersController();
        }
        return this.instance;
    }

    /**
     * Pobiera listę listów na podstawie warunków wyszukiwania
     * @param orConditions - warunki wyszukiwania połączone operatorem OR
     * @param milestoneParentType - typ rodzica kamienia milowego (CONTRACT lub OFFER)
     * @param userData - dane użytkownika
     * @returns lista listów (instancje odpowiednich klas Letter)
     */
    static async find(
        orConditions: LetterSearchParams[],
        milestoneParentType: 'CONTRACT' | 'OFFER',
        userData: UserData,
        scope?: ProjectScope
    ): Promise<Letter[]> {
        const instance = this.getInstance();
        const found = instance.repository.find({
            orConditions,
            milestoneParentType,
            userData,
            scope,
        });
        // Znane numery pism pozwalają pytać o sprawy i podmioty od razu; dołączamy je tylko do pism, które przeszły zakres.
        const known = orConditions.length === 1 && orConditions[0].ids?.length ? orConditions[0].ids : undefined;
        const early = known && this.associations(known, userData, scope);
        early?.catch(() => undefined);
        const letters = await found;
        if (!letters.length) return letters;
        const letterIds = letters
            .map((letter) => letter.id)
            .filter((id): id is number => id !== undefined);
        const [cases, entities] = await (early ?? this.associations(letterIds, userData, scope));
        for (const letter of letters) {
            letter._cases = cases
                .filter((item) => item.letterId === letter.id)
                .map((item) => item._case);
            letter._entitiesMain = entities
                .filter((item) => item.letterId === letter.id && item.letterRole === 'MAIN')
                .map((item) => item._entity);
            letter._entitiesCc = entities
                .filter((item) => item.letterId === letter.id && item.letterRole === 'CC')
                .map((item) => item._entity);
        }
        return letters;
    }

    private static associations(letterIds: number[], userData: UserData, scope?: ProjectScope) {
        return Promise.all([
            LetterCaseAssociationsController.find({
                letterIds,
                scope,
                personId:
                    userData.systemRoleName === SystemRoleName.EXTERNAL_USER
                        ? userData.enviId
                        : undefined,
            }),
            LetterEntityAssociationsController.getLetterEntityAssociationsList({
                letterIds,
                scope,
            }),
        ]);
    }

    static async responseFor(letter: Letter, user: UserData) {
        if (canReadConfidential(user.systemRoleName)) return letter;
        const refs = letter.id && await this.getInstance().repository.references(letter.id, user);
        return Object.assign(letter, refs || { relatedLetterNumber: null, responseIKNumber: null });
    }

    static async checkIncomingNumber(
        number: unknown,
        scope?: ProjectScope, user?: UserData
    ): Promise<IncomingLetterNumberCheckData> {
        const baseNumber = String(number ?? '').trim();
        if (!baseNumber) {
            return { hasConflicts: false, suggestedNumber: '', conflicts: [] };
        }
        if (baseNumber.length > this.LETTER_NUMBER_MAX_LENGTH) {
            throw new Error(
                `Numer może mieć maksymalnie ${this.LETTER_NUMBER_MAX_LENGTH} znaki.`
            );
        }

        const instance = this.getInstance();
        const [existingNumbers, conflicts] = await Promise.all([
            instance.repository.findNumberSeries(baseNumber),
            instance.repository.findIncomingNumberConflicts(baseNumber, scope, user),
        ]);
        const hasConflicts = existingNumbers.length > 0;
        return {
            hasConflicts,
            suggestedNumber: hasConflicts
                ? nextDuplicateNumber(baseNumber, existingNumbers)
                : baseNumber,
            conflicts: conflicts.map(({ gdDocumentId, ...conflict }) => ({
                ...conflict,
                documentUrl: gdDocumentId
                    ? ToolsGd.createDocumentOpenUrl(gdDocumentId)
                    : undefined,
            })),
        };
    }

    static async previewIncomingNumber(contractIdValue: unknown): Promise<string> {
        const contractId = Number(contractIdValue);
        if (!Number.isInteger(contractId) || contractId <= 0) {
            throw new Error('Wybierz kontrakt, aby wygenerować numer pisma.');
        }

        const instance = this.getInstance();
        const contractNumber =
            await instance.repository.findContractNumber(contractId);
        if (!contractNumber) {
            throw new Error('Wybrany kontrakt nie ma numeru.');
        }

        const prefix = generatedNumberPrefix(contractNumber);
        const existingNumbers = await instance.repository.findNumberSeries(prefix);
        const number = nextGeneratedNumber(prefix, existingNumbers);
        if (number.length > this.LETTER_NUMBER_MAX_LENGTH) {
            throw new Error(
                `Numer „${number}” przekracza limit ${this.LETTER_NUMBER_MAX_LENGTH} znaków.`
            );
        }
        return number;
    }

    static async prepareIncomingNumber(initParam: any): Promise<void> {
        const instance = this.getInstance();
        const hasNoNumber =
            initParam.hasNoNumber === true ||
            initParam.hasNoNumber === 1 ||
            initParam.hasNoNumber === '1';

        if (hasNoNumber) {
            initParam.number = await this.previewIncomingNumber(
                initParam?._contract?.id
            );
        } else {
            const baseNumber = String(initParam.number ?? '').trim();
            if (!baseNumber) throw new Error('Numer pisma jest wymagany.');

            const existingNumbers =
                await instance.repository.findNumberSeries(baseNumber);
            if (existingNumbers.length) {
                const confirmedFor = String(
                    initParam.duplicateNumberConfirmedFor ?? ''
                ).trim();
                if (confirmedFor !== baseNumber) {
                    const suggested = nextDuplicateNumber(
                        baseNumber,
                        existingNumbers
                    );
                    throw Object.assign(new Error(`Numer zajęty. Potwierdź rejestrację jako „${suggested}”.`), { status: 409 });
                }
                initParam.number = nextDuplicateNumber(
                    baseNumber,
                    existingNumbers
                );
            } else {
                initParam.number = baseNumber;
            }
        }

        if (
            String(initParam.number).length >
            this.LETTER_NUMBER_MAX_LENGTH
        ) {
            throw new Error(
                `Numer „${initParam.number}” przekracza limit ${this.LETTER_NUMBER_MAX_LENGTH} znaków.`
            );
        }
    }

    /**
     * Tworzy obiekt odpowiedniej podklasy Letter na podstawie atrybutów
     *
     * REFAKTORING: Dodano walidację przez LetterValidator przed utworzeniem instancji
     *
     * @param initParam - dane z klienta
     * @returns instancja odpowiedniego typu Letter
     * @throws Error jeśli dane są niepełne lub niespójne
     */
    static createProperLetter(initParam: any): Letter {
        // 1. WALIDACJA TYPU - przez LetterValidator
        const validation = LetterValidator.validateLetterTypeData(initParam);
        console.log('🔍 Validation result:', validation);

        if (!validation.isValid) {
            const errorMessage = LetterValidator.formatValidationError(
                initParam,
                validation
            );
            throw new Error(errorMessage);
        }

        // 2. TWORZENIE INSTANCJI (z log diagnostycznym)
        console.log(`✅ Creating ${validation.expectedType}`);

        let item:
            | OurLetterContract
            | OurOldTypeLetter
            | OurLetterOffer
            | IncomingLetterContract
            | IncomingLetterOffer;

        const isNewLetter = !initParam.id;

        // Our Letter Contract (nowy typ) - nowe pismo lub edycja gdy id == number
        if (
            initParam.isOur &&
            initParam._project?.id &&
            (isNewLetter || initParam.id == initParam.number)
        ) {
            item = new OurLetterContract(initParam);
            if (initParam._contract)
                item.setContractFromClientData(initParam._contract);
            return item;
        }

        // Our Letter Contract (stary typ - OurOldTypeLetter) - tylko edycja istniejącego pisma
        if (
            initParam.isOur &&
            !isNewLetter &&
            initParam.id != initParam.number
        ) {
            return new OurOldTypeLetter(initParam);
        }

        // Our Letter Offer
        if (initParam.isOur && initParam._offer?.id) {
            item = new OurLetterOffer(initParam);
            return item;
        }

        // Incoming Letter Contract
        if (!initParam.isOur && initParam._project) {
            item = new IncomingLetterContract(initParam);
            if (initParam._contract)
                item.setContractFromClientData(initParam._contract);
            return item;
        }

        // Incoming Letter Offer
        if (!initParam.isOur && initParam._offer?.id) {
            item = new IncomingLetterOffer(initParam);
            return item;
        }

        // Ten kod nigdy nie powinien być osiągnięty (walidacja wyżej to wyłapie)
        throw new Error(
            `INTERNAL ERROR: Validation passed but no matching type found. ` +
                `This should never happen! Expected type: ${validation.expectedType}`
        );
    }

    /**
     * PUBLIC API: Zatwierdza pismo wychodzące
     * Regułę (status, autor, zdarzenie APPROVED) trzyma `LetterRepository.approve`;
     * tu tylko transakcja i uzgodnienie obiektu `letter` z tym, co jest w bazie.
     * Status z ciała żądania nie ma znaczenia: pismo zatwierdzone lub wysłane zostaje bez zmian.
     *
     * @param letter - instancja pisma wychodzącego do zatwierdzenia
     * @param userData - dane użytkownika zatwierdzającego
     * @param editedFrom - tylko ścieżka edycji: status SPRZED edycji (edit() zapisał już nowy)
     */
    static async approveLetter(
        letter: OurLetter,
        userData: UserData,
        editedFrom?: string | null
    ): Promise<void> {
        const _editor = await PersonsController.getPersonFromSessionUserData(
            userData
        );
        const letterId = letter.id as number;
        const result = await ToolsDb.transaction<LetterApprovalResult>((conn) =>
            LettersController.getInstance().repository.approve(
                letterId,
                _editor.id as number,
                null,
                conn,
                editedFrom
            )
        );
        letter.status = result.status;
        if (!result.approved) return;

        // Autorstwo przechodzi na osobę zatwierdzającą — decyzja właściciela z 2026-07-31:
        // w rejestrze figuruje ten, kto wziął za pismo odpowiedzialność, a bierze ją ten,
        // kto je zatwierdził. Dotyczy to zwłaszcza pism zarejestrowanych bezgłowo przez
        // konto agenta: do zatwierdzenia autorem jest agent i tak ma być, bo dopóki nikt
        // pisma nie zatwierdził, rejestr nie ma powodu wskazywać człowieka.
        //
        // `LetterEvents` zostaje nietknięte: historia ma dalej pokazywać, kto pismo
        // UTWORZYŁ (CREATED) i kto je ZATWIERDZIŁ (APPROVED). Autorstwo to stan bieżący,
        // historia to zapis faktów.
        //
        // Świadomie NIE dotyczy to `LetterRepository.autoApprove()` — ten dopisuje brakujące
        // zdarzenia APPROVED hurtowo, z zaszytym `125 AS EditorId`, więc jeden przelot
        // porządkowy przepisałby autorstwo setek pism na jedną osobę. Autorstwo przenosi
        // wyłącznie zatwierdzenie wykonane przez człowieka tą drogą.
        letter._editor = _editor;
        letter.editorId = _editor.id;
        if (result.eventAdded)
            letter._lastEvent = new LetterEvent({
                letterId,
                eventType: Setup.LetterEventType.APPROVED,
                _editor,
                _lastUpdated: new Date().toISOString(),
            });
    }

    /**
     * Dodaje wpisy APPROVED do listów, które nie mają jeszcze takiego wpisu
     * (delegacja do Repository)
     */
    static async autoApprove(): Promise<void> {
        const instance = this.getInstance();
        return instance.repository.autoApprove();
    }

    /**
     * Dodaje nowy list do bazy danych wraz z asocjacjami
     *
     * ORKIESTRACJA: Zarządza transakcją i wywołuje odpowiednie metody
     * REFAKTORING: Funkcjonalność przeniesiona z Letter.addInDb()
     *
     * Proces:
     * 1. Dodaje główny rekord Letter do bazy (przez Repository)
     * 2. Dla OurLetter: ustawia number = id
     * 3. Dodaje asocjacje Letter-Entity (MAIN i CC)
     * 4. Dodaje asocjacje Letter-Case
     *
     * Wszystko w ramach jednej transakcji - jeśli coś się nie powiedzie, rollback.
     *
     * @param letter - instancja Letter do dodania (OurLetter lub IncomingLetter)
     * @returns letter z ustawionym ID i asocjacjami
     */
    static async addNew(letter: Letter, withinWorkflow = false): Promise<Letter> {
        const instance = this.getInstance();

        return await ConsolidationGuard.letterCreate(letter._cases.map(item => item.id), async (conn: mysql.PoolConnection) => {
            // 1. Dodaj główny rekord Letter do bazy
            await instance.repository.addInDb(letter, conn, true);
            if (letter._incomingMailId)
                await linkLetterMail(conn, letter.id!, letter._incomingMailId, 'CARRIES', letter.editorId ?? null);

            // 2. Dla OurLetter: ustaw number = id
            // WAŻNE: Nowy OurLetter przychodzi bez number (undefined) - ustawiamy go tutaj po zapisie
            //        Edycja OurLetter: Validator sprawdził że number już istnieje
            // Ten krok zapewnia że number === id dla wszystkich OurLetterContract
            if (letter instanceof OurLetter) {
                letter.number = letter.id;
            }

            // 3. Dodaj asocjacje z Entities (MAIN i CC)
            await this.addEntitiesAssociations(letter, conn);

            // 4. Dodaj asocjacje z Cases
            await this.addCaseAssociations(letter, conn);

            return letter;
        }, withinWorkflow);
    }

    /**
     * Dodaje asocjacje Letter-Entity (MAIN i CC)
     *
     * REFAKTORING: Logika przeniesiona z Letter.addEntitiesAssociationsInDb()
     * Prywatna metoda pomocnicza dla addNew() - wykonywana w ramach transakcji
     *
     * @param letter - Letter z wypełnionymi _entitiesMain i _entitiesCc
     * @param conn - połączenie do bazy (część transakcji)
     */
    private static async addEntitiesAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        const entityAssociations: LetterEntity[] = [];

        // Asocjacje MAIN
        letter._entitiesMain.forEach((item) => {
            entityAssociations.push(
                new LetterEntity({
                    letterRole: 'MAIN',
                    _letter: letter,
                    _entity: item,
                })
            );
        });

        // Asocjacje CC
        letter._entitiesCc.forEach((item) => {
            entityAssociations.push(
                new LetterEntity({
                    letterRole: 'CC',
                    _letter: letter,
                    _entity: item,
                })
            );
        });

        // Zapis do bazy w ramach transakcji
        for (const association of entityAssociations) {
            await LetterEntityAssociationsController.add(
                association,
                conn,
                true
            );
        }
    }

    /**
     * Dodaje asocjacje Letter-Case
     *
     * REFAKTORING: Logika przeniesiona z Letter.addCaseAssociationsInDb()
     * Prywatna metoda pomocnicza dla addNew() - wykonywana w ramach transakcji
     *
     * @param letter - Letter z wypełnionymi _cases
     * @param conn - połączenie do bazy (część transakcji)
     */
    private static async addCaseAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        const caseAssociations: LetterCase[] = [];

        letter._cases.forEach((item) => {
            caseAssociations.push(
                new LetterCase({
                    _letter: letter,
                    _case: item,
                })
            );
        });

        // Zapis do bazy w ramach transakcji
        for (const association of caseAssociations) {
            await new LetterCaseRepository().addInDb(association, conn, true);
        }
    }

    /**
     * PUBLIC API: Dodaje nowy OurLetter (pismo wychodzące)
     *
     * @param letter - instancja OurLetter do dodania
     * @param files - załączniki
     * @param userData - dane użytkownika
     * @param auth - opcjonalny OAuth2Client (jeśli nie przekazany, withAuth pobierze token)
     */
    static async addNewOurLetter(
        letter: OurLetter,
        files: Express.Multer.File[] = [],
        userData: UserData,
        auth?: OAuth2Client
    ): Promise<void> {
        return await ConsolidationGuard.letterCreationWorkflow(letter._cases.map(item => item.id), () => this.withAuth<void>(
            async (
                instance: LettersController,
                authClient: OAuth2Client
            ): Promise<void> => {
                return await instance.addNewOurLetterPrivate(
                    authClient,
                    letter,
                    files,
                    userData
                );
            },
            auth
        ));
    }

    /**
     * PRIVATE: Logika dodawania OurLetter
     * Przeniesiona z OurLetter.addNewController()
     */
    private async addNewOurLetterPrivate(
        auth: OAuth2Client,
        letter: OurLetter,
        files: Express.Multer.File[] = [],
        userData: UserData
    ): Promise<void> {
        await LettersController.prepareNewContractLetter(letter);
        try {
            // 1. Zapis do bazy PRZED Dyskiem. Numer pisma nadaje baza, więc dopóki
            //    wiersza nie ma, nie da się nazwać ani folderu, ani dokumentu.
            //    Wcześniej kolejność była odwrotna: folder powstawał jako
            //    „NO_NUMBER_YET <data>: Wychodzące”, dokument jako „undefined <data>”,
            //    a zaraz po zapisie oba trzeba było przemianować — dwa zapytania do
            //    Google (~1,6 s każde) wyłącznie po to, żeby naprawić nazwy nadane
            //    chwilę wcześniej. Kolumny GdFolderId i GdDocumentId dopuszczają
            //    puste, więc wiersz może chwilę poczekać na identyfikatory z Dysku.
            await LettersController.addNew(letter, true);
            await LettersController.hydrateCreatedCases(letter);

            // Validator gwarantuje że number istnieje, addNew() ustawia number = id
            if (!letter.number || !letter.creationDate) {
                throw new Error(
                    `Letter number or creationDate not set for: ${letter.id}`
                );
            }

            // Ta sama nazwa dla folderu i dokumentu — dokładnie ta, którą wcześniej
            // nadawało przemianowanie po zapisie.
            const folderName = letter._letterGdController.makeFolderName(
                letter.number.toString(),
                letter.creationDate
            );

            // 2. Folder pisma — od razu pod nazwą docelową
            const gdFolder =
                await letter._letterGdController.createLetterFolder(auth, letter);
            letter.gdFolderId = <string>gdFolder.id;
            letter._gdFolderUrl = ToolsGd.createGdFolderUrl(letter.gdFolderId);

            // 3. Dokument pisma — również od razu pod nazwą docelową
            const letterGdFile = await letter.createLetterFile(auth, folderName);
            letter.gdDocumentId = <string>letterGdFile.documentId;
            letter._documentOpenUrl = ToolsGd.createDocumentOpenUrl(
                letter.gdDocumentId
            );

            // 4. Dopisz identyfikatory z Dysku do zapisanego już wiersza
            await LettersController.edit(letter, [
                'gdFolderId',
                'gdDocumentId',
            ]);

            // 5. Przygotuj operacje po utworzeniu dokumentu
            const ourLetterGdFile = letter.makeLetterGdFileController(
                letter._template
            );

            // Observe every started effect before cleanup or lifecycle unlock.
            const postDbPromises = [
                Promise.resolve().then(() => ourLetterGdFile.updateTextRunsInNamedRanges(auth)),
                Promise.resolve().then(() => createCaseShortcuts(auth, letter)),
            ];
            if (files.length > 0) {
                postDbPromises.push(Promise.resolve().then(() => letter.appendAttachmentsHandler(auth, files)));
            }
            const results = await Promise.allSettled(postDbPromises);
            for (const result of results) {
                if (result.status === 'rejected') throw result.reason;
            }
            console.log('Finished all post-DB operations including shortcuts.');

            // 7b. Rejestr „Dokumentacja zatwierdzona” (best-effort, po zapisie pisma)
            await this.registerApprovedDocumentation(auth, letter);

            // 8. Utwórz Letter Event
            await letter.createNewLetterEvent(userData);
        } catch (err) {
            // Wycofanie. Obie części sprzątamy NIEZALEŻNIE od siebie: wcześniej
            // kasowanie wiersza szło pierwsze i bez zabezpieczenia, więc jego błąd
            // zabierał ze sobą sprzątanie Dysku i zostawał osierocony folder.
            // Kasowanie na Dysku nie było też oczekiwane (`await`), przez co jego
            // błąd stawał się nieobsłużonym odrzuceniem obietnicy. Po odwróceniu
            // kolejności wiersz w bazie istnieje ZANIM powstanie cokolwiek na
            // Dysku, więc `gdFolderId` bywa tu teraz puste i trzeba to sprawdzić —
            // bez tego `deleteFromGd` rzucałoby NoGdIdError zamiast prawdziwej
            // przyczyny błędu.
            if (letter.gdFolderId) {
                try {
                    await letter._letterGdController.deleteFromGd(
                        auth,
                        null,
                        letter.gdFolderId
                    );
                } catch (cleanupErr) {
                    console.error(
                        `Pismo ${letter.id}: nie udało się usunąć folderu ${letter.gdFolderId} z Dysku:`,
                        cleanupErr
                    );
                }
            }
            if (letter.id) {
                try {
                    await this.repository.deleteFromDb(letter);
                } catch (cleanupErr) {
                    console.error(
                        `Pismo ${letter.id}: nie udało się wycofać wiersza z bazy:`,
                        cleanupErr
                    );
                }
            }
            throw err;
        }
    }

    /**
     * PUBLIC API: Dodaje nowy IncomingLetter (pismo przychodzące)
     *
     * @param letter - instancja IncomingLetter do dodania
     * @param files - załączniki
     * @param userData - dane użytkownika
     * @param auth - opcjonalny OAuth2Client (jeśli nie przekazany, withAuth pobierze token)
     */
    static async addNewIncomingLetter(
        letter: IncomingLetter,
        files: Express.Multer.File[] = [],
        userData: UserData,
        auth?: OAuth2Client
    ): Promise<void> {
        return await ConsolidationGuard.letterCreationWorkflow(letter._cases.map(item => item.id), () => this.withAuth<void>(
            async (
                instance: LettersController,
                authClient: OAuth2Client
            ): Promise<void> => {
                return await instance.addNewIncomingLetterPrivate(
                    authClient,
                    letter,
                    files,
                    userData
                );
            },
            auth
        ));
    }

    /**
     * PRIVATE: Logika dodawania IncomingLetter
     * Przeniesiona z IncomingLetter.addNewController()
     */
    private async addNewIncomingLetterPrivate(
        auth: OAuth2Client,
        letter: IncomingLetter,
        files: Express.Multer.File[] = [],
        userData: UserData
    ): Promise<void> {
        await LettersController.prepareNewContractLetter(letter);
        try {
            // 1. Obsłuż pliki
            letter.letterFilesCount = files.length;
            if (files.length > 1) {
                await letter.initAttachmentsHandler(auth, files);
            } else {
                const letterGdFile = await letter.createLetterFile(
                    auth,
                    files[0]
                );
                if (!letterGdFile.id)
                    throw new Error('IncomingLetter: GD file id not created');
                letter.setDataToSingleFileState(letterGdFile.id);
            }

            // 2. Dodaj do bazy danych pod blokadą całego cyklu pisma
            await LettersController.addNew(letter, true);
            await LettersController.hydrateCreatedCases(letter);

            // 3. Utwórz skróty w folderach Cases
            await createCaseShortcuts(auth, letter);

            // 3b. Rejestr „Dokumentacja zatwierdzona” (best-effort, po zapisie pisma)
            await this.registerApprovedDocumentation(auth, letter);

            // 4. Utwórz Letter Event
            await letter.createNewLetterEvent(userData);
        } catch (err) {
            if (letter.gdFolderId || letter.gdDocumentId) {
                try {
                    await letter._letterGdController.deleteFromGd(
                        auth,
                        letter.gdDocumentId,
                        letter.gdFolderId
                    );
                } catch (cleanupErr) {
                    console.error('Nie udało się wycofać pliku pisma:', cleanupErr);
                }
            }
            if (letter.id) {
                try {
                    await this.repository.deleteFromDb(letter);
                } catch (cleanupErr) {
                    console.error('Nie udało się wycofać pisma z bazy:', cleanupErr);
                }
            }
            throw err;
        }
    }

    private static async prepareNewContractLetter(
        letter: Letter
    ): Promise<void> {
        if (
            !(letter instanceof OurLetterContract) &&
            !(letter instanceof IncomingLetterContract)
        )
            return;

        const caseIds = letter._cases.map((caseItem) => Number(caseItem.id));
        if (caseIds.some((id) => !Number.isInteger(id) || id <= 0))
            throw new Error('Nieprawidłowa sprawa pisma');
        const uniqueCaseIds = [...new Set(caseIds)];
        const assignments =
            await this.getInstance().repository.findProjectIdsForCases(
                uniqueCaseIds
            );
        if (assignments.length !== uniqueCaseIds.length)
            throw new Error('Nie znaleziono wszystkich spraw pisma');
        const projectIds = new Set(assignments.map((item) => item.projectId));
        if (projectIds.size > 1)
            throw new Error('Sprawy pisma należą do różnych projektów');

        const projectId = assignments[0]?.projectId ?? letter.projectId;
        if (!projectId)
            throw new Error('Pismo nie ma projektu');
        const [project] = await new ProjectRepository().find([
            { id: projectId },
        ]);
        if (!project || !project.lettersGdFolderId)
            throw new Error('Projekt pisma nie ma folderu pism');
        letter.projectId = projectId;
        letter._project = { ...letter._project, ...project };
    }

    private static async hydrateCreatedCases(letter: Letter): Promise<void> {
        if (
            !(letter instanceof OurLetterContract) &&
            !(letter instanceof IncomingLetterContract)
        )
            return;
        if (!letter.id || !letter._cases.length) return;
        const cases =
            await LetterCaseAssociationsController.findCasesByLetterId(
                letter.id
            );
        if (
            cases.length !== new Set(letter._cases.map((item) => item.id)).size
        )
            throw new Error('Nie udało się odczytać spraw zapisanego pisma');
        letter._cases = cases;
    }

    /**
     * Rejestruje pismo w „Dokumentacji zatwierdzonej” kamieni projektowanie-nadzór.
     *
     * Best-effort: pismo jest już zapisane, więc błąd rejestru jest tylko logowany
     * i NIE wywołuje rollbacku. Dane kamienia (folder, typ, flaga kontraktu)
     * domykane są z bazy (MilestoneRepository.findById), a nie z DTO klienta.
     */
    private async registerApprovedDocumentation(
        auth: OAuth2Client,
        letter: Letter
    ): Promise<void> {
        if (!letter.addedToApprovedDocumentation || !letter._cases?.length)
            return;

        try {
            if (!letter.id || !await this.repository.canExport(letter.id)) return;
            const milestoneRepo = new MilestoneRepository();
            const milestoneIds = [
                ...new Set(
                    letter._cases
                        .map((caseItem) => caseItem._parent?.id)
                        .filter((id): id is number => typeof id === 'number')
                ),
            ];

            for (const milestoneId of milestoneIds) {
                try {
                    const milestone = await milestoneRepo.findById(milestoneId);
                    if (!milestone) continue;
                    if (!ApprovedDocsController.isApplicable(milestone)) continue;
                    await ApprovedDocsController.registerLetter(
                        auth,
                        milestone,
                        letter
                    );
                } catch (err) {
                    console.error(
                        `Rejestr „Dokumentacja zatwierdzona” — kamień ${milestoneId} pominięty:`,
                        err
                    );
                }
            }
        } catch (err) {
            console.error(
                'Rejestr „Dokumentacja zatwierdzona” — pominięto z powodu błędu:',
                err
            );
        }
    }

    /**
     * Edytuje Letter w bazie danych wraz z aktualizacją asocjacji
     *
     * REFAKTORING: Logika przeniesiona z Letter.editInDb()
     * ORKIESTRACJA: Zarządza transakcją i selektywną aktualizacją asocjacji
     *
     * @param letter - Letter do edycji (z zaktualizowanymi danymi)
     * @param fieldsToUpdate - opcjonalna lista pól do aktualizacji
     * @returns Promise<void>
     */
    static async edit(
        letter: Letter,
        fieldsToUpdate?: string[],
        user?: UserData
    ): Promise<void> {
        const instance = this.getInstance();
        console.log('Letter edit in Db Start');

        const shouldUpdateCases =
            !fieldsToUpdate || fieldsToUpdate.includes('_cases');
        const editInTransaction = async (conn: mysql.PoolConnection) => {
            const shouldUpdateEntities =
                !fieldsToUpdate ||
                fieldsToUpdate.includes('_entitiesMain') ||
                fieldsToUpdate.includes('_entitiesCc');

            // NULL w projekcji oznacza zamaskowane pole. Nie odtwarzamy numeru w obiekcie
            // odpowiedzi i pomijamy kolumnę również przy pełnym zapisie formularza.
            if (user && !canReadConfidential(user.systemRoleName) && letter.id) {
                const refs = await instance.repository.references(letter.id, user, conn);
                if (!refs) throw Object.assign(new Error('Nie znaleziono pisma.'), { status: 404 });
                for (const field of ['relatedLetterNumber', 'responseIKNumber'] as const) {
                    if (refs[field] !== null) continue;
                    delete letter[field];
                    fieldsToUpdate = fieldsToUpdate?.filter(k => k.toLowerCase() !== field.toLowerCase());
                    if (fieldsToUpdate?.length === 0) return;
                }
            }

            // Lista pól ograniczona do samych powiązań (`_cases`, `_entitiesMain`,
            // `_entitiesCc`) nie ma ani jednej kolumny do zapisania. Bez tego
            // odsiania `dynamicUpdatePreparedStmt` buduje `UPDATE Letters SET`
            // z pustą listą przypisań i zapytanie kończy się błędem składni —
            // czyli edycja samych spraw była trasą nieprzejezdną.
            // Pusta tablica przechodzi dalej celowo: `ToolsDb.editInDb` rzuca
            // wtedy „No fields to update!" i tak ma zostać. Cichy brak zapisu
            // byłby gorszy od błędu.
            // Mail niosący pismo to powiązanie, nie kolumna.
            const isMail = (field: string) => field.toLowerCase() === 'incomingmailid';
            const hasDbColumnsToUpdate =
                !fieldsToUpdate ||
                fieldsToUpdate.length === 0 ||
                fieldsToUpdate.some((field) => !field.startsWith('_') && !isMail(field));

            // Sekwencyjnie, nie `Promise.all`. Gdy zapis wiersza pisma padnie,
            // `Promise.all` odrzuca od razu, transakcja jest wycofywana, ale
            // rozpoczęte już operacje na powiązaniach biegną dalej i ich zapisy
            // trafiają do bazy PO wycofaniu — czyli poza transakcją.
            if (hasDbColumnsToUpdate) {
                await instance.repository.editInDb(
                    letter,
                    conn,
                    true,
                    fieldsToUpdate?.filter((field) => !isMail(field))
                );
                console.log('letterData edited');
            }
            if (letter._incomingMailId && (!fieldsToUpdate || fieldsToUpdate.some(isMail)))
                await linkLetterMail(conn, letter.id!, letter._incomingMailId, 'CARRIES', letter.editorId ?? null);

            if (shouldUpdateCases) {
                await this.editCaseAssociations(letter, conn);
            }
            if (shouldUpdateEntities) {
                await this.editEntitiesAssociations(letter, conn);
            }
            console.log('associations renewed');
        };
        if (shouldUpdateCases) {
            await ConsolidationGuard.letterEdit(
                letter.id,
                letter._cases.map(item => item.id),
                editInTransaction
            );
        } else {
            await ToolsDb.transaction(editInTransaction);
        }
    }

    /**
     * Edytuje asocjacje Letter-Entity
     *
     * REFAKTORING: Logika przeniesiona z Letter.editEntitiesAssociationsInDb()
     * Kasuje stare asocjacje i tworzy nowe
     *
     * @param letter - Letter z zaktualizowanymi _entitiesMain i _entitiesCc
     * @param conn - połączenie do bazy (część transakcji)
     */
    private static async editEntitiesAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        // GUARD: pusty zestaw podmiotów oznacza niekompletny payload, a nie
        // świadome usunięcie wszystkich powiązań (formularz wymaga ≥1 podmiotu).
        // Bez tego DELETE+rebuild skasowałby Letters_Entities i pismo zniknęłoby
        // z wyszukiwarki (INNER JOIN Letters_Entities).
        if (
            letter._entitiesMain.length === 0 &&
            letter._entitiesCc.length === 0
        ) {
            this.reportEmptyAssociations(letter, 'Letters_Entities');
            return;
        }
        await this.deleteEntitiesAssociations(letter, conn);
        await this.addEntitiesAssociations(letter, conn);
    }

    /**
     * Edytuje asocjacje Letter-Case
     *
     * REFAKTORING: Logika przeniesiona z Letter.editCasesAssociationsInDb()
     * Kasuje stare asocjacje i tworzy nowe
     *
     * @param letter - Letter z zaktualizowanymi _cases
     * @param conn - połączenie do bazy (część transakcji)
     */
    private static async editCaseAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        // GUARD: pusta lista spraw oznacza niekompletny payload, a nie świadome
        // usunięcie wszystkich powiązań (formularz wymaga ≥1 sprawy). Bez tego
        // DELETE+rebuild skasowałby Letters_Cases i pismo zniknęłoby z
        // wyszukiwarki (INNER JOIN Letters_Cases).
        if (letter._cases.length === 0) {
            this.reportEmptyAssociations(letter, 'Letters_Cases');
            return;
        }
        await this.deleteCaseAssociations(letter, conn);
        await this.addCaseAssociations(letter, conn);
    }

    /**
     * Wysyła mailowy raport o próbie aktualizacji asocjacji pisma z pustym
     * zestawem powiązań (pominiętej przez guard). Sygnalizuje niekompletny
     * payload, który wcześniej powodował trwałe usuwanie rekordów z
     * Letters_Cases / Letters_Entities i znikanie pism z wyszukiwarki.
     */
    private static reportEmptyAssociations(
        letter: Letter,
        table: 'Letters_Cases' | 'Letters_Entities'
    ): void {
        const message =
            `LettersController: pominięto aktualizację ${table} dla pisma ` +
            `id=${letter.id}, number=${letter.number} — pusty zestaw powiązań ` +
            `w payloadzie (_cases=${letter._cases.length}, ` +
            `_entitiesMain=${letter._entitiesMain.length}, ` +
            `_entitiesCc=${letter._entitiesCc.length}). ` +
            `Powiązania NIE zostały usunięte, ale należy zweryfikować źródło edycji.`;
        console.warn(message);
        void ToolsMail.sendServerErrorReport(new Error(message));
    }

    /**
     * Usuwa wszystkie asocjacje Letter-Entity dla danego Letter
     *
     * REFAKTORING: Logika przeniesiona z Letter.deleteEntitiesAssociationsFromDb()
     *
     * @param letter - Letter którego asocjacje mają być usunięte
     */
    private static async deleteEntitiesAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        const sql = `DELETE FROM Letters_Entities WHERE LetterId = ?`;
        await ToolsDb.executePreparedStmt(sql, [letter.id], letter, conn, true);
    }

    /**
     * Usuwa wszystkie asocjacje Letter-Case dla danego Letter
     *
     * REFAKTORING: Logika przeniesiona z Letter.deleteCasesAssociationsFromDb()
     *
     * @param letter - Letter którego asocjacje mają być usunięte
     */
    private static async deleteCaseAssociations(
        letter: Letter,
        conn: mysql.PoolConnection
    ): Promise<void> {
        const sql = `DELETE FROM Letters_Cases WHERE LetterId = ?`;
        await ToolsDb.executePreparedStmt(sql, [letter.id], letter, conn, true);
    }

    /**
     * PUBLIC API: Edytuje Letter (zarówno DB jak i GD)
     *
     * @param letter - Letter do edycji
     * @param files - nowe pliki/załączniki
     * @param userData - dane użytkownika
     * @param fieldsToUpdate - opcjonalna lista pól do aktualizacji
     * @param auth - opcjonalny OAuth2Client (jeśli nie przekazany, withAuth pobierze token)
     */
    static async editLetter(
        letter: Letter,
        files: Express.Multer.File[],
        userData: UserData,
        fieldsToUpdate?: string[],
        auth?: OAuth2Client
    ): Promise<void> {
        return Lifecycle.queued(() => withMutableLetter(letter.id, async (_conn, state) => {
            if (state === 'SENT' || state === 'ATTEMPTED') {
                // Kopia może zostać potwierdzona w trakcie edycji. Nie zapisuj starej koperty z DTO.
                delete letter._incomingMailId;
                fieldsToUpdate = fieldsToUpdate?.filter(field => field.toLowerCase() !== 'incomingmailid');
                if (fieldsToUpdate?.length === 0) return;
            }
            return await this.withAuth<void>(
                async (
                    instance: LettersController,
                    authClient: OAuth2Client
                ): Promise<void> => {
                    return await instance.editLetterPrivate(
                        authClient,
                        letter,
                        files,
                        userData,
                        fieldsToUpdate
                    );
                },
                auth
            );
        }));
    }

    /**
     * PRIVATE: Logika edycji Letter
     * REFAKTORING: Logika przeniesiona z Letter.editController()
     * ORKIESTRACJA: Decyduje czy aktualizować tylko DB czy też GD
     */
    private async editLetterPrivate(
        auth: OAuth2Client,
        letter: Letter,
        files: Express.Multer.File[],
        userData: UserData,
        fieldsToUpdate?: string[]
    ): Promise<void> {
        // Pola, których zmiana NIE dotyka dokumentu ani folderu pisma na Dysku.
        // `_cases` jest tu, bo zmiana sprawy przenosi skrót (patrz niżej), ale nie
        // ma prawa uruchamiać `editLetterGdElements` — to przepisuje zakresy nazwane
        // dokumentu i nadpisuje nagłówek, w tym sekcję „dotyczy".
        const onlyDbFields = [
            'status',
            'description',
            'number',
            'name',
            'editorId',
            '_cases',
            // Pola obsługi odpowiedzi: nie trafiają do dokumentu ani nazwy folderu.
            // Poza tą listą edycja szła ścieżką Dysku i utrwalała letterFilesCount
            // z payloadu (brak pola = 0) — pismo 6795, 2026-12-04.
            'responseIKNumber',
            'relatedLetterNumber',
            'responseDueDate',
            // Data nadania nie trafia do dokumentu ani nazwy folderu (tam idzie data utworzenia).
            'registrationDate',
        ];
        const isOnlyDbFields =
            fieldsToUpdate &&
            fieldsToUpdate?.length > 0 &&
            fieldsToUpdate.every((field) => onlyDbFields.includes(field));

        console.group('Letter edit');

        // 1a. Stan SPRZED edycji — wyłącznie z bazy. Dwa powody, oba twarde:
        // (1) sprawa zdejmowana z powiązań nie występuje w payloadzie, więc jej
        //     folder na Dysku można poznać tylko tutaj;
        // (2) o tym, czy ruszać dokument, nie może decydować deklaracja klienta
        //     w `_fieldsToUpdate` — front pism jej nie wysyła.
        const shouldUpdateCases =
            !fieldsToUpdate || fieldsToUpdate.includes('_cases');
        let previousCases: CaseData[] = [];
        let dbEditContext: LetterDbEditContext | undefined;
        if (letter.id) {
            dbEditContext = await LettersController.getInstance()
                .repository.findEditContextById(letter.id);
            if (!dbEditContext) throw new Error('Nie znaleziono pisma do edycji');
            if (dbEditContext.isOur !== (letter instanceof OurLetter))
                throw new Error('Niezgodny typ pisma');
            fieldsToUpdate = stampDispatchDate(letter, dbEditContext, fieldsToUpdate);
            // Tożsamość istniejącego pliku i projektu pochodzi wyłącznie z DB.
            letter.gdDocumentId = dbEditContext.gdDocumentId;
            letter.gdFolderId = dbEditContext.gdFolderId;
            if (letter instanceof OurLetterContract ||
                letter instanceof IncomingLetterContract) {
                if (!dbEditContext.projectId)
                    throw new Error('Pismo nie ma projektu');
                letter.projectId = dbEditContext.projectId;
            }
            if (shouldUpdateCases)
                previousCases =
                    await LetterCaseAssociationsController.findCasesByLetterId(
                        letter.id
                    );
            else if (letter instanceof OurLetterContract ||
                letter instanceof IncomingLetterContract)
                letter._cases =
                    await LetterCaseAssociationsController.findCasesByLetterId(
                        letter.id
                    );
        }

        if (shouldUpdateCases && dbEditContext?.projectId && letter._cases.length) {
            const caseIds = [...new Set(letter._cases.map((item) => Number(item.id)))];
            if (caseIds.some((id) => !Number.isInteger(id) || id <= 0))
                throw new Error('Nieprawidłowa sprawa pisma');
            const assignments = await LettersController.getInstance()
                .repository.findProjectIdsForCases(caseIds);
            if (assignments.length !== caseIds.length ||
                assignments.some((item) => item.projectId !== dbEditContext.projectId))
                throw new Error('Sprawy pisma należą do innego projektu');
        }
        if (letter instanceof OurLetterContract ||
            letter instanceof IncomingLetterContract)
            await LettersController.prepareNewContractLetter(letter);

        // Zmiana samych powiązań ze sprawami nie ma prawa ruszyć dokumentu.
        // Rozstrzygane porównaniem pola po polu (baza vs żądanie), nie listą
        // pól od klienta — inaczej ochrona działałaby tylko dla tych wywołań,
        // które same o nią poproszą.
        const casesOnlyEdit =
            shouldUpdateCases &&
            isCasesOnlyEdit(dbEditContext, letter, files?.length ?? 0);
        if (casesOnlyEdit)
            console.log(
                'Letter edit: zmiana dotyczy wyłącznie spraw — dokument na Dysku nietknięty'
            );

        // 1. Edytuj w bazie danych
        await LettersController.edit(letter, fieldsToUpdate, userData);
        console.log('Letter edited in DB');

        // 1a. Zatwierdzenie zaraz po zapisie statusu, przed Dyskiem: po błędzie Dysku
        // ponowiona edycja zastaje już "Zatwierdzony" i nie odtworzyłaby zdarzenia APPROVED.
        // Błąd zatwierdzenia, jak błąd Dysku niżej, oddajemy dopiero po uzgodnieniu skrótów (2b).
        let approvalError: unknown;
        const statusChanged =
            !fieldsToUpdate || fieldsToUpdate.includes('status');
        if (
            statusChanged &&
            (letter.status === 'Zatwierdzony' ||
                letter.status === Setup.LetterStatus.APPROVED)
        ) {
            if (letter instanceof OurLetter) {
                try {
                    await LettersController.approveLetter(
                        letter,
                        userData,
                        // edit() zapisał już nowy status; liczy się ten sprzed edycji.
                        dbEditContext ? dbEditContext.status ?? '' : undefined
                    );
                } catch (err) {
                    approvalError = err;
                    console.error('Zatwierdzenie pisma nieudane:', err);
                }
            }
        }

        if (letter instanceof OurLetterContract ||
            letter instanceof IncomingLetterContract)
            letter._cases =
                await LetterCaseAssociationsController.findCasesByLetterId(letter.id!);

        // 2. Jeśli zmieniono więcej niż tylko pola DB, edytuj też GD.
        //
        // Błąd tego kroku NIE MOŻE przerwać funkcji przed uzgodnieniem skrótów
        // (2b). Powiązania ze sprawami są w tym miejscu już zapisane i
        // zacommitowane, więc pominięcie 2b zostawia bazę mówiącą „sprawa C"
        // i Dysk mówiący „sprawa B" — trwale, bo uzgadnianie pracuje na różnicy
        // zestawów spraw i kolejna edycja tej różnicy już nie zobaczy.
        // Na produkcji wystarczy do tego 429 albo 5xx z Dysku, cofnięte
        // uprawnienie, dokument bez zakresów nazwanych albo folder w koszu.
        // Wyjątek oddajemy dalej dopiero po 2b, żeby zachować dotychczasowe
        // zachowanie trasy: użytkownik nadal dostaje błąd, a kroki 3-4 się
        // nie wykonują.
        let gdElementsError: unknown;
        if (!isOnlyDbFields && !casesOnlyEdit) {
            try {
                await letter.editLetterGdElements(auth, files);
                console.log('Letter folder and file in GD edited');

                // Po operacjach na Google Drive mogą zmienić się identyfikatory
                // plików/folderów (gdDocumentId, gdFolderId) oraz liczba plików.
                // Zapisujemy WYŁĄCZNIE te pola. Nie wolno wołać edit() bez listy
                // pól, bo wtedy edit() kasuje i odtwarza WSZYSTKIE asocjacje
                // (Letters_Cases / Letters_Entities) na podstawie obiektu z payloadu
                // — a to wywołanie służy tylko utrwaleniu pól GD.
                try {
                    await LettersController.edit(letter, [
                        'gdDocumentId',
                        'gdFolderId',
                        'letterFilesCount',
                    ]);
                    console.log('Letter GD-related fields persisted to DB');
                } catch (err) {
                    console.error('Failed to persist GD changes to DB:', err);
                }
            } catch (err) {
                gdElementsError = err;
                console.error(
                    'Letter GD elements edit failed — skróty i tak zostaną uzgodnione, błąd oddany dalej po kroku 2b:',
                    err
                );
            }
        }

        // 2b. Uzgodnij skróty w folderach spraw (best-effort: pismo jest już
        // zapisane, błąd Dysku nie cofa edycji). Stan „po" czytany z bazy, nie
        // z payloadu — dopiero tam widać, które sprawy naprawdę zostały zapisane,
        // z ich folderami i flagą podfolderu „Pisma". Identyfikatory dokumentu
        // i folderu też z bazy, i to po ewentualnym zapisie pól GD wyżej.
        if (shouldUpdateCases && letter.id) {
            try {
                const dbAfter = await LettersController.getInstance()
                    .repository.findEditContextById(letter.id);
                const currentCases =
                    await LetterCaseAssociationsController.findCasesByLetterId(
                        letter.id
                    );
                if (dbAfter)
                    await reconcileCaseShortcuts(
                        auth,
                        {
                            id: dbAfter.id,
                            number: dbAfter.number,
                            description: dbAfter.description,
                            gdDocumentId: dbAfter.gdDocumentId,
                            gdFolderId: dbAfter.gdFolderId,
                        },
                        previousCases,
                        currentCases
                    );
            } catch (err) {
                console.error(
                    'Nie udało się uzgodnić skrótów po zmianie spraw pisma:',
                    err
                );
            }
        }

        // Dopiero teraz oddajemy błąd kroku 1a albo 2 — skróty są już uzgodnione,
        // więc baza i Dysk mówią to samo, cokolwiek zawiodło na Dysku.
        if (gdElementsError || approvalError) {
            console.groupEnd();
            throw gdElementsError ?? approvalError;
        }

        // 3. Nazwy skrótów w folderach spraw (best-effort). Poza blokiem GD wyżej,
        // bo `description` i `number` są na liście onlyDbFields — sama zmiana opisu
        // nie rusza Dysku, a nazwę skrótu zmienia.
        if (
            !fieldsToUpdate ||
            fieldsToUpdate.some((field) =>
                ['number', 'description'].includes(field)
            )
        ) {
            try {
                const dbAfter = await LettersController.getInstance()
                    .repository.findEditContextById(letter.id!);
                const currentCases =
                    await LetterCaseAssociationsController.findCasesByLetterId(letter.id!);
                if (dbAfter)
                    await syncCaseShortcutNames(auth, {
                        ...letter,
                        number: dbAfter.number ?? undefined,
                        description: dbAfter.description ?? undefined,
                        gdDocumentId: dbAfter.gdDocumentId,
                        gdFolderId: dbAfter.gdFolderId,
                        _cases: currentCases,
                    });
            } catch (err) {
                console.error('Nie udało się zsynchronizować nazw skrótów:', err);
            }
        }

        // 4. Rejestr „Dokumentacja zatwierdzona” (best-effort) — również przy edycji,
        // gdy użytkownik zaznaczy opcję na istniejącym piśmie.
        await this.registerApprovedDocumentation(auth, letter);

        console.groupEnd();
    }

    /**
     * Usuwa Letter z bazy danych
     *
     * REFAKTORING: Używa Repository.deleteFromDb() zamiast letter.deleteFromDb()
     * UWAGA: Asocjacje (Letter-Entity, Letter-Case) są usuwane automatycznie przez CASCADE w bazie
     *
     * @param letter - Letter do usunięcia
     */
    static async delete(letter: Letter): Promise<void> {
        const instance = this.getInstance();
        return Lifecycle.queued(() => withMutableLetter(letter.id, async () => {
            await ConsolidationGuard.letterDestruction(letter.id, async stored => {
                await instance.repository.deleteFromDb({ id: stored.Id } as Letter);
            });
        }, true));
    }

    /**
     * PUBLIC API: Dodaje załączniki do istniejącego Letter
     *
     * @param letter - Letter do którego dodajemy załączniki
     * @param blobEnviObjects - obiekty blob do przesłania
     * @param auth - opcjonalny OAuth2Client
     */
    static async appendAttachments(
        letter: Letter,
        blobEnviObjects: any[],
        auth?: OAuth2Client
    ): Promise<void> {
        return withMutableLetter(letter.id, async () => {
            return await this.withAuth<void>(
                async (
                    instance: LettersController,
                    authClient: OAuth2Client
                ): Promise<void> => {
                    return await instance.appendAttachmentsPrivate(
                        authClient,
                        letter,
                        blobEnviObjects
                    );
                },
                auth
            );
        });
    }

    /**
     * PRIVATE: Logika dodawania załączników
     */
    private async appendAttachmentsPrivate(
        auth: OAuth2Client,
        letter: Letter,
        blobEnviObjects: any[]
    ): Promise<void> {
        const context = letter.id ? await this.repository.findEditContextById(letter.id) : undefined;
        if (!context?.gdFolderId) throw new Error('Nie znaleziono folderu pisma.');
        letter.gdFolderId = context.gdFolderId;
        letter.gdDocumentId = context.gdDocumentId;
        // 1. Dodaj załączniki do GD
        await letter.appendAttachmentsHandler(auth, blobEnviObjects);

        // 2. Utrwal TYLKO pola GD (liczba plików / identyfikatory). Bez listy
        // pól edit() skasowałby i odtworzył wszystkie asocjacje na podstawie
        // obiektu z payloadu, który przy dorzucaniu załączników nie musi
        // zawierać kompletnych _cases/_entities.
        await LettersController.edit(letter, [
            'gdDocumentId',
            'gdFolderId',
            'letterFilesCount',
        ]);
    }

    /**
     * PUBLIC API: Usuwa Letter z Google Drive
     *
     * @param letter - Letter do usunięcia z GD
     * @param auth - opcjonalny OAuth2Client
     */
    static async deleteFromGd(
        letter: OurLetter | IncomingLetter,
        auth?: OAuth2Client
    ): Promise<void> {
        return Lifecycle.queued(() => withMutableLetter(letter.id, async () => {
            return ConsolidationGuard.letterDestruction(letter.id, stored =>
                this.withAuth<void>(async (instance, authClient) => {
                    await instance.deleteFromGdPrivate(authClient, {
                        gdDocumentId: stored.GdDocumentId,
                        gdFolderId: stored.GdFolderId,
                    });
                }, auth));
        }, true));
    }

    /** Delete the document and DB row under one guard; recovery of partial effects is separate. */
    static async deleteFromDto(dto: any, auth?: OAuth2Client, user?: UserData): Promise<Letter> {
        return Lifecycle.queued(() => withMutableLetter(Number(dto.id), async () => {
            const letter = this.createProperLetter(dto);
            return ConsolidationGuard.letterDestruction(letter.id, async stored => {
                letter.gdDocumentId = stored.GdDocumentId;
                letter.gdFolderId = stored.GdFolderId;
                await this.withAuth<void>(async (instance, authClient) => {
                    await instance.deleteFromGdPrivate(authClient, letter);
                }, auth);
                await this.getInstance().repository.deleteFromDb(letter);
                return letter;
            });
        }, true, false, user));
    }

    /**
     * PRIVATE: Logika usuwania Letter z Google Drive
     */
    private async deleteFromGdPrivate(
        auth: OAuth2Client,
        letter: Pick<Letter, 'gdDocumentId' | 'gdFolderId'>
    ): Promise<void> {
        const targetId = letter.gdFolderId || letter.gdDocumentId;
        if (!targetId) throw new EnviErrors.NoGdIdError('Document must have folderFdId');
        await ToolsGd.trashFileOrFolder(auth, targetId);
    }

    /**
     * PUBLIC API: Eksportuje OurLetter do PDF
     *
     * @param letter - OurLetter do wyeksportowania
     * @param auth - opcjonalny OAuth2Client (jeśli nie przekazany, withAuth pobierze token)
     */
    static async exportToPDF(
        letter: OurLetter,
        auth?: OAuth2Client
    ): Promise<void> {
        return withMutableLetter(letter.id, async () => {
            return await this.withAuth<void>(
                async (
                    instance: LettersController,
                    authClient: OAuth2Client
                ): Promise<void> => {
                    return await instance.exportToPDFPrivate(authClient, letter);
                },
                auth
            );
        });
    }

    /**
     * PRIVATE: Logika eksportu do PDF
     * ORKIESTRACJA: Deleguje do OurLetter.exportToPDF()
     */
    private async exportToPDFPrivate(
        auth: OAuth2Client,
        letter: OurLetter
    ): Promise<void> {
        if (!letter.id) throw new Error('Brak ID pisma');
        const context = await this.repository.findEditContextById(letter.id);
        if (!context || !context.isOur || !context.gdDocumentId)
            throw new Error('Nie znaleziono dokumentu pisma wychodzącego');
        letter.gdDocumentId = context.gdDocumentId;
        letter.gdFolderId = context.gdFolderId;
        await letter.exportToPDF(auth);
    }

    /**
     * Analizuje przesłany plik (PDF/DOCX) przy użyciu AI i zwraca rozpoznane metadane pisma.
     *
     * @param file - plik przesłany przez multer (buffer)
     * @returns obiekt z polami { value, confidence } dla każdego rozpoznanego pola
     */
    static async analyzeDocument(file: Express.Multer.File, readerId: number | null = null): Promise<any> {
        const { aiResult, text, _model, _usage } = await ToolsAI.analyzeDocument(file, readerId);

        // Normalize AI output into frontend-friendly schema:
        const normalizeValue = (v: any) => {
            if (v === null || v === undefined) return null;
            if (typeof v === 'string') {
                const trimmed = v.trim();
                if (trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase().startsWith('brak')) return null;
                return trimmed;
            }
            return v;
        };

        const fieldConfidence = (v: any) => (v ? 3 : 1);

        const rawSenderNames: string[] = Array.isArray(aiResult.senderNames)
            ? aiResult.senderNames
            : aiResult.senderName
              ? [aiResult.senderName]
              : [];

        const normalizedSenderNames = rawSenderNames
            .map((n) => normalizeValue(n))
            .filter((n): n is string => n !== null);

        const normalized = {
            number: { value: normalizeValue(aiResult.number) ?? null, confidence: fieldConfidence(aiResult.number) },
            creationDate: { value: normalizeValue(aiResult.creationDate) ?? null, confidence: fieldConfidence(aiResult.creationDate) },
            description: { value: normalizeValue(aiResult.description) ?? null, confidence: fieldConfidence(aiResult.description) },
            responseDueDate: { value: normalizeValue(aiResult.responseDueDate) ?? null, confidence: fieldConfidence(aiResult.responseDueDate) },
            senderName: { value: normalizedSenderNames[0] ?? null, confidence: normalizedSenderNames.length > 0 ? 3 : 1 },
        };

        // Wzbogacenie danych: szukaj encji dla każdego nadawcy, deduplikuj po id, odfiltruj ENVI
        const ENVI_ENTITY_NAMES = ['envi', 'envi konsulting'];
        const isEnviEntity = (name: string) =>
            ENVI_ENTITY_NAMES.includes(name.toLowerCase().trim());

        const seenIds = new Set<number>();
        let senderEntity: EntityData[] = [];
        for (const senderValue of normalizedSenderNames) {
            const foundEntities = await EntitiesController.find([{ name: senderValue }]);
            for (const entity of foundEntities) {
                if (!isEnviEntity(entity.name ?? '') && !seenIds.has(entity.id!)) {
                    seenIds.add(entity.id!);
                    senderEntity.push(entity);
                }
            }
        }

        // Zwracamy obiekt w kształcie oczekiwanym przez front-end: każde pole ma { value, confidence }
        const analyzedFile = reqFileToAnalyzedFile(file);
        return {
            number: normalized.number,
            creationDate: normalized.creationDate,
            description: normalized.description,
            responseDueDate: normalized.responseDueDate,
            senderName: normalized.senderName,
            _entitiesMain: {
                value: senderEntity,
                confidence: senderEntity.length > 0 ? 3 : 1,
            },
            _extractedText: text,
            _aiRaw: aiResult,
            _analyzedFile: analyzedFile,
            _model,
            _usage,
        };
    }
}

/**
 * Helper: konwertuje plik Multer na obiekt z base64 dla frontendu
 */
function reqFileToAnalyzedFile(file: Express.Multer.File): { name: string; mime: string; base64: string } {
    const base64 = file && file.buffer ? file.buffer.toString('base64') : '';
    return {
        name: file?.originalname || 'file',
        mime: file?.mimetype || 'application/octet-stream',
        base64,
    };
}
