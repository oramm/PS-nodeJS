import type { withMutableLetter } from '../../letters/LetterDispatchGuard';
import { createHash, randomBytes } from 'crypto';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import ProjectScopeGuard from '../../persons/projectAssignments/ProjectScopeGuard';
import { ProjectScope } from '../../types/sessionTypes';
import {
    findContractorSignaturePlaces,
    SignaturePlaceSearch,
} from '../ContractorSignaturePlace';
import { renderPdfPage } from '../PdfPageRenderer';
import { createVerifiedPdfCopy, inspectProtectedPdf, validatePdfStructure } from '../ProtectedPdf';
import { finalize, isEncryptedPdf, prepare, validate } from '../PdfSigning';
import { SigningError } from '../SigningError';
import { SignaturePlacement } from '../SigningTypes';
import { verifySigningCertificate } from './CertificateVerifier';
import { TrustedCa } from './QualifiedCaAllowlist';
import { DriveFileInfo, SigningDrive } from './SigningDrive';
import { SigningJobError } from './SigningJobError';
import SigningJobRepository, {
    ACTIVE_STATUSES,
    JobFileRecord,
    JobRecord,
    JobStatus,
    LetterContext,
    NewJobFile,
    PersonCertificateRecord,
    SignatureMethod,
    SignatureRecord,
    SignatureSourceType,
    SourceKind,
} from './SigningJobRepository';
import SigningJobValidator, { CreateJobDto } from './SigningJobValidator';
import {
    FILE_NAME_TIME_ZONE,
    JOB_TTL_MS,
    MAX_PDF_BYTES,
    MIME_DOCX,
    MIME_GOOGLE_DOC,
    MIME_GOOGLE_FOLDER,
    MIME_GOOGLE_SHEET,
    MIME_PDF,
    MIN_PROGRAM_VERSION,
    PROTOCOL_PREFIX,
    TOKEN_BYTES,
} from './SigningJobsConfig';

type Connection = mysql.PoolConnection;

export interface SigningJobsDeps {
    withMutableLetter: typeof withMutableLetter;
    repository: SigningJobRepository;
    drive: SigningDrive;
    now: () => Date;
    runInTransaction: <T>(callback: (conn: Connection) => Promise<T>) => Promise<T>;
    assertLetterInScope: (letterId: number, scope?: ProjectScope) => Promise<void>;
    /** Tylko testy: inna lista zaufanych CA niz stala produkcyjna. */
    allowlist?: readonly TrustedCa[];
}

/** Wskazanie zrodla plikow do podpisu: pismo, oferta albo dokumenty umowy ENVI. */
export type SigningSourceRef = { type: 'LETTER' | 'OFFER' | 'CONTRACT'; id: number };

/** Nazwa podfolderu z plikami oferty w folderze sprawy "Przygotowanie oferty" (tworzy go PS przy zakladaniu oferty). */
const OFFER_FILES_FOLDER_NAME = 'Oferta';
/** Stary podfolder archiwum ofert (do 2026-12-10); juz nie powstaje, ale jego zawartosc nadal nie trafia na liste. */
const BEFORE_SIGNING_FOLDER_NAME = 'Przed podpisem';

function documentBaseName(name: string): string {
    return name.trim().replace(/\.(pdf|docx)$/i, '').trim().toLowerCase();
}

function isBeforeSigningFolder(file: DriveFileInfo): boolean {
    return file.mimeType === MIME_GOOGLE_FOLDER &&
        file.name.trim().toLowerCase() === BEFORE_SIGNING_FOLDER_NAME.toLowerCase();
}

type SavedJobFile = { file: JobFileRecord; id: string; name: string; folderId: string };

/**
 * To, czym zrodla roznia sie miedzy soba. Reszta przebiegu (zlecenie, certyfikat, przygotowanie,
 * podpis, zapis, "Wgraj podpisany") jest wspolna i nie pyta, co jest podpisywane.
 */
interface SigningSource {
    ref: SigningSourceRef;
    /** Numer do odpowiedzi dla strony i do awaryjnej nazwy pliku. */
    number: string | null;
    /** Folder na Dysku wyznaczający zakres wyboru plików. */
    gdFolderId: string;
    /** Dokument glowny: zawsze z grafika, w miejscu `placement`. null = same pliki z folderu. */
    mainDoc: { gdFileId: string; placement: SignaturePlacement } | null;
    /** Dopelniacz do komunikatow, np. "w folderze pisma". */
    genitive: string;
    signatureTypes: { mainDoc: SignatureSourceType; file: SignatureSourceType };
    /**
     * Grafika w zwyklych plikach folderu: 'lastPageCorner' = serwer stawia ja w prawym dolnym rogu
     * ostatniej strony (zalaczniki pisma); 'explicit' = miejsce musi przyjsc ze zleceniem, bez
     * cichego rogu (pliki oferty, D-SIG-10).
     */
    fileGraphic: 'lastPageCorner' | 'explicit';
    /** Rozpoznawanie podpisanej kopii przy nadawaniu nazwy recznie wgranego pliku. */
    isSignedCopy: (name: string) => boolean;
    /** Tylko oferta: czy pliki leza w podfolderze "Oferta", czy wprost w folderze sprawy (gdy podfolderu nie ma). */
    offerFolder?: OfferFolderKind;
    ownOfferDocId?: string;
}

export interface SignableFile {
    kind: SourceKind;
    /** Dla LETTER_DOC: id Dokumentu pisma. */
    gdFileId: string;
    name: string;
    mimeType: string;
    withGraphic: boolean;
    graphicLocked: boolean;
    signedNameHint?: boolean;
    folderPath?: string;
    folderId?: string;
}

export interface NotSignableFile {
    gdFileId: string;
    name: string;
    mimeType: string;
    reason: string;
    folderPath?: string;
}

export interface SignableFilesResult {
    letterId: number;
    letterNumber: string | null;
    files: SignableFile[];
    notSignable: NotSignableFile[];
}

/** Gdzie leza pliki oferty: w podfolderze "Oferta" albo wprost w folderze sprawy "Przygotowanie oferty". */
export type OfferFolderKind = 'OFERTA' | 'CASE';

export interface OfferSignableFilesResult {
    offerId: number;
    offerAlias: string;
    /** Strona PS mowi uzytkownikowi, do ktorego folderu trafia podpisane kopie. */
    folder: OfferFolderKind;
    files: SignableFile[];
    notSignable: NotSignableFile[];
}

/**
 * Gdzie w pliku oferty moze stanac grafika podpisu: rozmiary stron, standardowy rozmiar grafiki
 * i miejsca oznaczone w dokumencie jako podpis wykonawcy. Dokladnie jeden kandydat = strona PS
 * bierze go sama; zero albo kilka = uzytkownik klika miejsce na obrazie strony.
 */
export type GraphicPlaceResult = SignaturePlaceSearch;

export interface CreateJobResult {
    jobId: number;
    protocolUrl: string;
    expiresAt: string;
}

export interface JobStatusResult {
    jobId: number;
    /** Zrodlo zlecenia: jedno z trzech jest ustawione. */
    letterId: number | null;
    offerId: number | null;
    contractId: number | null;
    status: JobStatus;
    expiresAt: string;
    failureMessage: string | null;
    cancelReason: string | null;
    signer: { name: string; serial: string; issuer: string } | null;
    /** true = inny certyfikat niz pierwszy zapamietany dla tej osoby (ostrzezenie, nie blokada). */
    certChangedWarning: boolean;
    files: Array<{
        index: number;
        kind: SourceKind;
        name: string;
        withGraphic: boolean;
        pages: number | null;
        checkCode: string | null;
        previewAvailable: boolean;
        skipped: boolean;
        skipReason?: string;
        signedGdFileId: string | null;
        signedName: string | null;
        signedUrl: string | null;
    }>;
}

export interface ProgramJobView {
    status: JobStatus;
    files: Array<{ name: string }>;
    minProgramVersion: string;
    expiresAt: string;
}

export interface SigningProgress {
    stage: 'preparing' | 'verifying' | 'checkingFolders' | 'saved';
    index: number;
    total: number;
    name: string;
}

interface ProtectedPdfCandidate {
    index: number;
    name: string;
    sha256: string;
    restrictionDescription?: string;
}

interface ProgramPreparation {
    files: ProgramPreparedFile[];
    skippedFiles?: Array<{ index: number; name: string; reason: string }>;
    copyCandidates?: ProtectedPdfCandidate[];
}

export interface ProgramPreparedFile {
    index: number;
    name: string;
    pages: number;
    checkCode: string;
    hashToSign: string;
}

/** Wynik sprawdzenia podpisanego PDF-a: certyfikat, zapamietany certyfikat osoby i czas sprawdzenia. */
interface VerifiedUpload {
    verified: ReturnType<typeof verifySigningCertificate>;
    known: PersonCertificateRecord | undefined;
    changed: boolean;
    now: Date;
}

export interface ManualUploadResult {
    signedGdFileId: string;
    signedName: string;
    signedUrl: string;
    signerName: string;
    certChangedWarning: boolean;
}

/** Podpisany plik pisma (wpis rejestru) w postaci dla strony PS. */
export interface LetterSignatureView {
    id: number;
    sourceType: SignatureSourceType;
    signedGdFileId: string;
    signedName: string;
    signedUrl: string;
    signerName: string;
    method: SignatureMethod;
    signedAt: string;
}

export interface LetterSignaturesResult {
    letterId: number;
    signatures: LetterSignatureView[];
}

export interface ContractSignableFilesResult {
    contractId: number;
    contractLabel: string;
    files: SignableFile[];
    notSignable: NotSignableFile[];
}

export interface ContractSignaturesResult {
    contractId: number;
    signatures: LetterSignatureView[];
}

export interface OfferSignaturesResult {
    offerId: number;
    signatures: LetterSignatureView[];
}

/** Zbiorczo dla listy pism: tylko pisma, ktore maja podpisy, sa w mapie. Najnowszy podpis pierwszy. */
export interface SignatureSummaryResult {
    summary: Record<
        string,
        { count: number; latestSignerName: string; latestSignedAt: string; signatures: LetterSignatureView[] }
    >;
}

// Owner 2026-10-09: short suffix "_pdp" (Szafir uses "_sig").
const SIGNED_SUFFIX = '_pdp';

const SIGNING_ERROR_TEXT: Record<string, string> = {
    INVALID_PDF: 'nie jest poprawnym plikiem PDF',
    ENCRYPTED_PDF: 'jest zabezpieczony szyfrowaniem. Do podpisu w PS wybierz wersję bez szyfrowania',
    PDF_LOCKED: 'jest zabezpieczony przed zmianami przez wcześniejszy podpis - podpisz go w Szafirze i użyj „Wgraj podpisany”',
    PDF_INCREMENTAL_UNSUPPORTED: 'ma budowę, przy której PS nie umie dodać kolejnego podpisu - podpisz go w Szafirze i użyj „Wgraj podpisany”',
    SIGNATURE_WIDGET_OVERLAP: 'ma już podpis w tym miejscu - wskaż inne miejsce na grafikę',
    INVALID_CERTIFICATE: 'certyfikat z karty nie nadaje się do podpisu',
    UNSUPPORTED_KEY: 'karta ma klucz inny niż RSA, a taki nie jest obsługiwany',
    INVALID_PLACEMENT: 'nie da się ustawić grafiki podpisu',
    PLACEMENT_BLOCKED:
        'nie znalazłem wolnego miejsca na grafikę podpisu (spróbuj bez grafiki)',
    INVALID_PREPARED_PDF: 'przygotowany plik nie pasuje do podpisu',
    SIGNATURE_MISMATCH: 'podpis z karty nie pasuje do pliku i certyfikatu',
    PLACEHOLDER_TOO_SMALL: 'podpis nie mieści się w zarezerwowanym miejscu',
};

const sha256Hex = (value: string): string =>
    createHash('sha256').update(value, 'utf8').digest('hex');

const fail = (
    code: ConstructorParameters<typeof SigningJobError>[0],
    message: string,
    status: number
): never => {
    throw new SigningJobError(code, message, status);
};

function describeSigningError(error: unknown): string {
    if (error instanceof SigningError)
        return SIGNING_ERROR_TEXT[error.code] ?? 'nie udało się go przygotować do podpisu';
    return 'nie udało się go przygotować do podpisu';
}

const MAX_FILE_SIZE_MB = Math.floor(MAX_PDF_BYTES / 1024 / 1024);

function stripPdfExtension(name: string): string {
    return name.replace(/\.pdf$/i, '');
}

/** Nazwa pliku wynikowego: `<nazwa>_pdp.pdf`; przy kolizji dodaje znacznik czasu (D-SIG-4). */
export function signedFileName(
    sourceName: string,
    taken: Set<string>,
    now: Date
): string {
    const base = stripPdfExtension(sourceName).replace(/[\\/]/g, '-').trim() || 'dokument';
    const lowerTaken = new Set([...taken].map((n) => n.toLowerCase()));
    const plain = `${base}${SIGNED_SUFFIX}.pdf`;
    if (!lowerTaken.has(plain.toLowerCase())) return plain;
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: FILE_NAME_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
    const stamp = `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}${get('second')}`;
    let candidate = `${base}${SIGNED_SUFFIX}_${stamp}.pdf`;
    let counter = 2;
    while (lowerTaken.has(candidate.toLowerCase())) {
        candidate = `${base}${SIGNED_SUFFIX}_${stamp}_${counter++}.pdf`;
    }
    return candidate;
}

/** Podpisane kopie w folderze pisma: nasze (_pdp), "_sig", wczesniejsze nazewnictwo (_podpisany). Regula z SIG-2, bez zmian. */
const isSignedLetterCopy = (name: string): boolean =>
    /_(pdp|sig|podpisany)(?:_\d{8}-\d{6}(?:_\d+)?)?\b/i.test(name) && /\.pdf$/i.test(name);

/** Podpisane kopie w folderze oferty lub umowy: jak wyzej oraz "-sig" - tak nazywa je Szafir (setki takich plikow na Dysku). */
const isSignedFileCopy = (name: string): boolean =>
    /[-_](pdp|sig|podpisany)(?:_\d{8}-\d{6}(?:_\d+)?)?\b/i.test(name) && /\.pdf$/i.test(name);

/** Nasze kopie: ta sama regula pdp co dotychczas, niezalezna od nazwy cudzych podpisow. */
const isOwnSignedFileCopy = (name: string): boolean =>
    /[-_]pdp(?:_\d{8}-\d{6}(?:_\d+)?)?\b/i.test(name) && /\.pdf$/i.test(name);

const hasSignedNameHint = (name: string): boolean =>
    /[-_](sig|podpisany)(?:_\d{8}-\d{6}(?:_\d+)?)?(?:\.pdf)?$/i.test(name);

/** Nazwa pliku z przegladarki: multer oddaje ja jako latin1, a sciezka i znaki sterujace sa zbedne. */
function uploadedFileName(original: unknown): string | null {
    if (typeof original !== 'string' || original.length === 0) return null;
    const utf8 = Buffer.from(original, 'latin1').toString('utf8');
    const name = (utf8.includes('\uFFFD') ? original : utf8)
        .replace(/^.*[\\/]/, '')
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, 150);
    return name.length > 0 ? name : null;
}

const driveUrl = (id: string): string => `https://drive.google.com/file/d/${id}/view`;

/**
 * Zlecenia podpisu pism (SIG-2). Orkiestruje: baze (przez repozytorium), Dysk Google (przez
 * interfejs SigningDrive), biblioteke podpisu (SIG-1) i sprawdzenie certyfikatu. Zarzadza
 * transakcjami. Zasada naczelna: KAZDA odmowa zapada przed jakimkolwiek zapisem na Dysku;
 * zapisy na Dysk to ostatni krok, po przejsciu wszystkich sprawdzen.
 */
export default class SigningJobsController {
    constructor(private readonly deps: SigningJobsDeps) {}

    // ------------------------------------------------------------------ pismo i jego pliki

    private async requireLetter(
        letterId: number,
        scope: ProjectScope | undefined,
        conn?: Connection
    ): Promise<LetterContext & { gdDocumentId: string; gdFolderId: string }> {
        await this.deps.assertLetterInScope(letterId, scope);
        const letter = await this.deps.repository.getLetterContext(letterId, conn);
        if (!letter) return fail('NOT_FOUND', 'Nie znaleziono pisma.', 404);
        if (!letter.isOur)
            return fail('BAD_REQUEST', 'Podpisujemy tylko pisma wychodzące.', 400);
        if (!letter.gdDocumentId || !letter.gdFolderId)
            return fail(
                'BAD_REQUEST',
                'To pismo nie ma dokumentu albo folderu na Dysku Google.',
                400
            );
        return letter as LetterContext & { gdDocumentId: string; gdFolderId: string };
    }

    private letterSource(
        letter: LetterContext & { gdDocumentId: string; gdFolderId: string }
    ): SigningSource {
        return {
            ref: { type: 'LETTER', id: letter.id },
            number: letter.number,
            gdFolderId: letter.gdFolderId,
            mainDoc: { gdFileId: letter.gdDocumentId, placement: 'letterClosing' },
            genitive: 'pisma',
            signatureTypes: { mainDoc: 'LETTER', file: 'LETTER_ATTACHMENT' },
            fileGraphic: 'lastPageCorner',
            isSignedCopy: isSignedLetterCopy,
        };
    }

    /**
     * Oferta -> folder sprawy "Przygotowanie oferty" -> podfolder "Oferta", a gdy go nie ma - sam
     * folder sprawy (decyzja wlasciciela 2026-10-10). PS tworzy podfolder tylko ofertom zewnetrznym;
     * w ofercie wlasnej dokument oferty lezy wprost w folderze sprawy, a ludzie bywa, ze przenosza
     * foldery recznie. Id podfolderu nie ma w bazie, wiec szukamy go po nazwie (tylko odczyt Dysku).
     */
    private async offerSource(offerId: number): Promise<SigningSource> {
        if (!SigningJobValidator.isPositiveId(offerId))
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator oferty.', 400);
        const offer = await this.deps.repository.getOfferContext(offerId);
        if (!offer) return fail('NOT_FOUND', 'Nie znaleziono oferty.', 404);
        if (offer.makeOfferCaseFolderIds.length !== 1)
            return fail(
                'BAD_REQUEST',
                offer.makeOfferCaseFolderIds.length === 0
                    ? 'Ta oferta nie ma na Dysku Google folderu sprawy „Przygotowanie oferty”, w którym PS trzyma pliki oferty.'
                    : 'Ta oferta ma więcej niż jedną sprawę „Przygotowanie oferty” - nie wiem, w której szukać plików oferty.',
                409
            );
        const caseFolderId = offer.makeOfferCaseFolderIds[0];
        const folders = (await this.deps.drive.listFolder(caseFolderId)).filter(
            (child) =>
                child.mimeType === MIME_GOOGLE_FOLDER &&
                child.name.trim().toLowerCase() === OFFER_FILES_FOLDER_NAME.toLowerCase()
        );
        if (folders.length > 1)
            return fail(
                'BAD_REQUEST',
                'W folderze sprawy „Przygotowanie oferty” jest więcej niż jeden podfolder „Oferta”. Zostaw jeden i spróbuj ponownie.',
                409
            );
        return {
            ref: { type: 'OFFER', id: offer.id },
            number: offer.alias || null,
            gdFolderId: folders[0]?.id ?? caseFolderId,
            offerFolder: folders[0] ? 'OFERTA' : 'CASE',
            ownOfferDocId: offer.isOur ? offer.gdDocumentId || undefined : undefined,
            mainDoc: null,
            genitive: 'oferty',
            signatureTypes: { mainDoc: 'OFFER_DOCUMENT', file: 'OFFER_DOCUMENT' },
            fileGraphic: 'explicit',
            isSignedCopy: isSignedFileCopy,
        };
    }

    private async contractSource(contractId: number): Promise<SigningSource> {
        if (!SigningJobValidator.isPositiveId(contractId))
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator kontraktu.', 400);
        const contract = await this.deps.repository.getContractContext(contractId);
        if (!contract) return fail('NOT_FOUND', 'Nie znaleziono kontraktu.', 404);
        if (!contract.isOur)
            return fail('BAD_REQUEST', 'Podpisujemy tylko dokumenty umów ENVI. Ten kontrakt nie jest umową ENVI.', 400);
        if (contract.documentFolderIds.length !== 1)
            return fail(
                'BAD_REQUEST',
                contract.documentFolderIds.length === 0
                    ? 'Ten kontrakt nie ma na Dysku Google folderu sprawy „Umowa i zmiany”, w którym PS trzyma dokumenty umowy.'
                    : 'Ten kontrakt ma więcej niż jedną sprawę „Umowa i zmiany” z osobnymi folderami - nie wiem, w której szukać dokumentów umowy.',
                409
            );
        return {
            ref: { type: 'CONTRACT', id: contract.id },
            number: contract.label || null,
            gdFolderId: contract.documentFolderIds[0],
            mainDoc: null,
            genitive: 'umowy',
            signatureTypes: { mainDoc: 'CONTRACT_DOCUMENT', file: 'CONTRACT_DOCUMENT' },
            fileGraphic: 'explicit',
            isSignedCopy: isSignedFileCopy,
        };
    }

    /** Zrodlo dla zalogowanego uzytkownika: sprawdza zakres i komplet danych na Dysku. */
    private async resolveSource(
        ref: SigningSourceRef,
        scope: ProjectScope | undefined
    ): Promise<SigningSource> {
        if (ref.type === 'CONTRACT') {
            if (scope) return fail('FORBIDDEN', 'Brak uprawnień do podpisywania dokumentów umów.', 403);
            return this.contractSource(ref.id);
        }
        if (ref.type === 'OFFER') {
            // Oferty nie maja modelu zakresu projektu: rola zakresowa nie podpisuje ich wcale.
            // Polityka tras odmawia jej juz wczesniej; to drugi zamek na wypadek zmiany allowlisty.
            if (scope) return fail('FORBIDDEN', 'Brak uprawnień do podpisywania plików ofert.', 403);
            return this.offerSource(ref.id);
        }
        return this.letterSource(await this.requireLetter(ref.id, scope));
    }

    /** Zrodlo dla trwajacego zlecenia (trasy programu): bez sesji, wiec bez sprawdzania zakresu. */
    private async resolveSourceForJob(job: JobRecord): Promise<SigningSource> {
        if (job.contractId !== null) return this.contractSource(job.contractId);
        if (job.offerId !== null) return this.offerSource(job.offerId);
        return this.letterSource(await this.requireLetterForJob(job));
    }

    private isSourceSubfolder(source: SigningSource, folder: DriveFileInfo, parentId: string): boolean {
        // Gdy oferta korzysta z całej sprawy, SWZ jest osobnym folderem dokumentów zamawiającego.
        return source.ref.type !== 'CONTRACT' && !folder.trashed &&
            folder.mimeType === MIME_GOOGLE_FOLDER && !isBeforeSigningFolder(folder) &&
            !(source.offerFolder === 'CASE' && parentId === source.gdFolderId &&
                folder.name.trim().toLowerCase() === 'swz');
    }

    private async *listSourceFiles(source: SigningSource) {
        const folders = [{ id: source.gdFolderId, path: '' }];
        const seen = new Set([source.gdFolderId]);
        for (const folder of folders) {
            for (const file of await this.deps.drive.listFolder(folder.id)) {
                if (seen.has(file.id) || file.trashed) continue;
                seen.add(file.id);
                if (this.isSourceSubfolder(source, file, folder.id)) {
                    const path = folder.path ? folder.path + ' / ' + file.name : file.name;
                    folders.push({ id: file.id, path });
                } else if (file.mimeType !== MIME_GOOGLE_FOLDER) {
                    yield { file, folder };
                }
            }
        }
    }

    /** Do podglądu i podpisu ponownie sprawdza aktualnych rodziców pliku, aż do folderu źródła. */
    private async getSourceFile(source: SigningSource, fileId: string) {
        const meta = await this.deps.drive.getFile(fileId);
        const folderId = meta?.parents?.[0];
        if (!meta || meta.trashed || !folderId) return undefined;
        let parentId = folderId;
        const seen = new Set([fileId]);
        while (parentId !== source.gdFolderId) {
            if (source.ref.type === 'CONTRACT' || seen.has(parentId)) return undefined;
            seen.add(parentId);
            const parent = await this.deps.drive.getFile(parentId);
            const nextId = parent?.parents?.[0];
            if (!parent || !nextId || !this.isSourceSubfolder(source, parent, nextId)) return undefined;
            parentId = nextId;
        }
        return { meta, folderId };
    }

    private supportsDocx(source: SigningSource, mimeType: string): boolean {
        return source.ref.type !== 'CONTRACT' && mimeType === MIME_DOCX;
    }

    private async buildSignable(
        source: SigningSource
    ): Promise<{ files: SignableFile[]; notSignable: NotSignableFile[] }> {
        const files: SignableFile[] = [];
        let doc: DriveFileInfo | undefined;
        if (source.mainDoc) {
            doc = await this.deps.drive.getFile(source.mainDoc.gdFileId);
            if (!doc || doc.trashed)
                return fail(
                    'BAD_REQUEST',
                    `Dokument ${source.genitive} nie istnieje już na Dysku Google.`,
                    409
                );
            files.push({
                kind: 'LETTER_DOC',
                gdFileId: doc.id,
                name: doc.name,
                mimeType: doc.mimeType,
                withGraphic: true,
                graphicLocked: true,
            });
        }
        const notSignable: NotSignableFile[] = [];
        // Pobrany z Dokumentow Google PDF ma znaki zakazane w nazwie pliku zamienione na "_" (pismo 6922: ":" -> "_").
        const exportKey = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_').toLowerCase();
        const exportName = doc ? exportKey(`${doc.name}.pdf`) : undefined;

        const children = [];
        const pdfNames = new Set<string>();
        for await (const entry of this.listSourceFiles(source)) {
            children.push(entry);
            if (entry.file.mimeType === MIME_PDF)
                pdfNames.add(entry.folder.id + ':' + documentBaseName(entry.file.name));
        }

        for (const { file: child, folder } of children) {
            if (child.id === doc?.id) continue;
            const location = folder.path ? { folderPath: folder.path, folderId: folder.id } : {};
            const hiddenCopy = source.ref.type === 'LETTER'
                ? source.isSignedCopy(child.name)
                : isOwnSignedFileCopy(child.name);
            if (child.mimeType === MIME_PDF && (hiddenCopy || (!folder.path && exportKey(child.name) === exportName)))
                continue;

            const binary = child.mimeType === MIME_PDF || this.supportsDocx(source, child.mimeType);
            if (child.mimeType === MIME_DOCX && pdfNames.has(folder.id + ':' + documentBaseName(child.name))) {
                notSignable.push({
                    ...location,
                    gdFileId: child.id,
                    name: child.name,
                    mimeType: child.mimeType,
                    reason: 'Obok leży PDF o tej samej nazwie – podpisujemy PDF',
                });
            } else if (binary && child.size !== undefined && child.size > MAX_PDF_BYTES) {
                notSignable.push({
                    ...location,
                    gdFileId: child.id,
                    name: child.name,
                    mimeType: child.mimeType,
                    reason: 'Plik jest za duży (limit ' + MAX_FILE_SIZE_MB + ' MB).',
                });
            } else if (binary || child.mimeType === MIME_GOOGLE_DOC || child.mimeType === MIME_GOOGLE_SHEET) {
                files.push({
                    ...this.asAttachment(child),
                    ...location,
                    ...(child.mimeType === MIME_PDF && source.ref.type !== 'LETTER' &&
                        hasSignedNameHint(child.name) ? { signedNameHint: true } : {}),
                });
            } else {
                notSignable.push({
                    ...location,
                    gdFileId: child.id,
                    name: child.name,
                    mimeType: child.mimeType,
                    reason: source.ref.type === 'CONTRACT'
                        ? 'Ten format nie jest podpisywany w PS. Podpisujemy PDF oraz Dokumenty i Arkusze Google.'
                        : 'Ten format nie jest podpisywany w PS. Podpisujemy PDF, DOCX oraz Dokumenty i Arkusze Google.',
                });
            }
        }
        return { files, notSignable };
    }

    private asAttachment(child: DriveFileInfo): SignableFile {
        return {
            kind: 'DRIVE_FILE',
            gdFileId: child.id,
            name: child.name,
            mimeType: child.mimeType,
            withGraphic: false,
            graphicLocked: false,
        };
    }

    async listSignableFiles(
        letterId: number,
        scope?: ProjectScope
    ): Promise<SignableFilesResult> {
        const source = await this.resolveSource({ type: 'LETTER', id: letterId }, scope);
        const { files, notSignable } = await this.buildSignable(source);
        return { letterId, letterNumber: source.number, files, notSignable };
    }

    // ------------------------------------------------------------------ oferta i jej pliki

    async listOfferSignableFiles(
        offerId: number,
        scope?: ProjectScope
    ): Promise<OfferSignableFilesResult> {
        const source = await this.resolveSource({ type: 'OFFER', id: offerId }, scope);
        const { files, notSignable } = await this.buildSignable(source);
        return {
            offerId,
            offerAlias: source.number ?? '',
            folder: source.offerFolder ?? 'OFERTA',
            files,
            notSignable,
        };
    }

    /** PDF ze źródła do wyznaczenia miejsca grafiki i wyświetlenia strony. */
    private async readSourceFilePdf(
        ref: SigningSourceRef,
        gdFileId: unknown,
        scope: ProjectScope | undefined
    ): Promise<{ bytes: Buffer; name: string; source: SigningSource }> {
        const source = await this.resolveSource(ref, scope);
        if (!SigningJobValidator.isDriveId(gdFileId))
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator pliku z Dysku Google.', 400);
        const origin = await this.getSourceFile(source, gdFileId);
        if (!origin)
            return fail('PREPARE_FAILED', 'Wybranego pliku nie ma już w folderze ' + source.genitive + '.', 409);
        const name = origin.meta.name;
        const bytes = await this.readPdf(origin.meta, source, name);
        return { bytes, name, source };
    }

    /** Miejsca na podpis wykonawcy w pliku oferty (propozycja) i rozmiary stron do wskazania wlasnego. */
    async locateOfferGraphicPlace(
        offerId: number,
        gdFileId: unknown,
        scope?: ProjectScope
    ): Promise<GraphicPlaceResult> {
        return this.locateGraphicPlace({ type: 'OFFER', id: offerId }, gdFileId, scope);
    }

    private async locateGraphicPlace(
        ref: SigningSourceRef,
        gdFileId: unknown,
        scope?: ProjectScope
    ): Promise<GraphicPlaceResult> {
        const { bytes, name, source } = await this.readSourceFilePdf(ref, gdFileId, scope);
        try {
            return ref.type === 'CONTRACT'
                ? await findContractorSignaturePlaces(bytes, { partyHeadings: true })
                : await findContractorSignaturePlaces(bytes, { ownOfferApproval: gdFileId === source.ownOfferDocId });
        } catch (error) {
            return fail('PREPARE_FAILED', `Plik „${name}” ${describeSigningError(error)}.`, 422);
        }
    }

    /** Obraz jednej strony pliku oferty (PNG) - na nim uzytkownik klika miejsce grafiki. */
    async renderOfferFilePage(
        offerId: number,
        gdFileId: unknown,
        page: number,
        scope?: ProjectScope
    ): Promise<Buffer> {
        return this.renderSourceFilePage({ type: 'OFFER', id: offerId }, gdFileId, page, scope);
    }

    private async renderSourceFilePage(
        ref: SigningSourceRef,
        gdFileId: unknown,
        page: number,
        scope?: ProjectScope
    ): Promise<Buffer> {
        if (!SigningJobValidator.isPositiveId(page))
            return fail('BAD_REQUEST', 'Nieprawidłowy numer strony.', 400);
        const { bytes, name } = await this.readSourceFilePdf(ref, gdFileId, scope);
        try {
            return (await renderPdfPage(bytes, page)).png;
        } catch (error) {
            if (error instanceof SigningError && error.code === 'INVALID_PLACEMENT')
                return fail('NOT_FOUND', `Plik „${name}” nie ma strony ${page}.`, 404);
            console.error(`[Signing] Obraz strony ${page} pliku ${String(gdFileId)} nieudany:`, error);
            return fail(
                'PREPARE_FAILED',
                `Nie udało się pokazać strony ${page} pliku „${name}”. Możesz podpisać ten plik bez grafiki.`,
                422
            );
        }
    }

    /** Podpisane pliki jednej oferty (ostrzezenie w oknie podpisu przed kolejnym podpisem). */
    async listOfferSignatures(
        offerId: number,
        scope?: ProjectScope
    ): Promise<OfferSignaturesResult> {
        if (!SigningJobValidator.isPositiveId(offerId))
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator oferty.', 400);
        if (scope) return fail('FORBIDDEN', 'Brak uprawnień do podpisywania plików ofert.', 403);
        const records = await this.deps.repository.listSignaturesByOfferId(offerId);
        return { offerId, signatures: records.map((r) => this.toSignatureView(r)) };
    }

    // ------------------------------------------------------------------ dokumenty umowy ENVI

    async listContractSignableFiles(
        contractId: number,
        scope?: ProjectScope
    ): Promise<ContractSignableFilesResult> {
        const source = await this.resolveSource({ type: 'CONTRACT', id: contractId }, scope);
        const { files, notSignable } = await this.buildSignable(source);
        return { contractId, contractLabel: source.number ?? '', files, notSignable };
    }

    async locateContractGraphicPlace(
        contractId: number,
        gdFileId: unknown,
        scope?: ProjectScope
    ): Promise<GraphicPlaceResult> {
        return this.locateGraphicPlace({ type: 'CONTRACT', id: contractId }, gdFileId, scope);
    }

    async renderContractFilePage(
        contractId: number,
        gdFileId: unknown,
        page: number,
        scope?: ProjectScope
    ): Promise<Buffer> {
        return this.renderSourceFilePage({ type: 'CONTRACT', id: contractId }, gdFileId, page, scope);
    }

    async listContractSignatures(
        contractId: number,
        scope?: ProjectScope
    ): Promise<ContractSignaturesResult> {
        if (!SigningJobValidator.isPositiveId(contractId))
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator kontraktu.', 400);
        if (scope) return fail('FORBIDDEN', 'Brak uprawnień do podpisywania dokumentów umów.', 403);
        const records = await this.deps.repository.listSignaturesByContractId(contractId);
        return { contractId, signatures: records.map((r) => this.toSignatureView(r)) };
    }

    // ------------------------------------------------------------------ podpisane pliki pisma

    private toSignatureView(record: SignatureRecord): LetterSignatureView {
        return {
            id: record.id,
            sourceType: record.sourceType,
            signedGdFileId: record.signedGdFileId,
            signedName: record.signedName,
            signedUrl: driveUrl(record.signedGdFileId),
            signerName: record.certSubjectCn,
            method: record.method,
            signedAt: record.signedAt.toISOString(),
        };
    }

    /** Podpisane pliki jednego pisma (okno podpisu, odnosnik z plakietki). */
    async listLetterSignatures(
        letterId: number,
        scope?: ProjectScope
    ): Promise<LetterSignaturesResult> {
        if (!Number.isInteger(letterId) || letterId <= 0)
            return fail('BAD_REQUEST', 'Nieprawidłowy identyfikator pisma.', 400);
        await this.deps.assertLetterInScope(letterId, scope);
        const records = await this.deps.repository.listSignaturesByLetterIds([letterId]);
        return { letterId, signatures: records.map((r) => this.toSignatureView(r)) };
    }

    /**
     * Podpisy wielu pism jednym zapytaniem - plakietki na liscie pism bez N+1. Role zakresowe i tak
     * nie dochodza do tej trasy (polityka zakresu), ale gdy zakres jest ustawiony, sprawdzamy kazde pismo.
     */
    async summarizeLetterSignatures(
        body: unknown,
        scope?: ProjectScope
    ): Promise<SignatureSummaryResult> {
        const letterIds = SigningJobValidator.parseLetterIds(body);
        if (scope)
            for (const id of letterIds) await this.deps.assertLetterInScope(id, scope);
        const records = await this.deps.repository.listSignaturesByLetterIds(letterIds);
        const summary: SignatureSummaryResult['summary'] = {};
        for (const record of records) {
            const view = this.toSignatureView(record);
            const key = String(record.letterId);
            if (!summary[key])
                summary[key] = {
                    count: 0,
                    latestSignerName: view.signerName,
                    latestSignedAt: view.signedAt,
                    signatures: [],
                };
            summary[key].count++;
            summary[key].signatures.push(view);
        }
        return { summary };
    }

    // ------------------------------------------------------------------ zakladanie zlecenia

    async createJob(
        personId: number,
        body: unknown,
        scope?: ProjectScope
    ): Promise<CreateJobResult> {
        const dto: CreateJobDto = SigningJobValidator.parseCreateJob(body);
        const source = await this.resolveSource(dto.source, scope);
        const { files: signable } = await this.buildSignable(source);

        const main = signable.find((file) => file.kind === 'LETTER_DOC');
        const attachments = new Map(signable.filter((file) => file.kind === 'DRIVE_FILE')
            .map((file) => [file.gdFileId, file]));

        const chosen: NewJobFile[] = dto.files.map((requested, fileIndex) => {
            const match = requested.kind === 'LETTER_DOC' ? main : attachments.get(requested.gdFileId ?? '');
            if (!match)
                return fail(
                    'BAD_REQUEST',
                    `Wybrany plik nie jest już dostępny do podpisu w folderze ${source.genitive}. Odśwież listę.`,
                    409
                );
            // Pismo zawsze z grafika (decyzja ownera); zalaczniki wg wyboru.
            const withGraphic = match.graphicLocked ? true : requested.withGraphic;
            // Jawne miejsce bierzemy tylko tam, gdzie zrodlo go wymaga; pismo ma wlasne reguly.
            const graphicPlacement =
                withGraphic && match.kind === 'DRIVE_FILE' && source.fileGraphic === 'explicit'
                    ? (requested.placement ?? null)
                    : null;
            if (withGraphic && source.fileGraphic === 'explicit' && !graphicPlacement)
                return fail(
                    'BAD_REQUEST',
                    `Wskaż miejsce grafiki podpisu w pliku „${match.name}” albo wyłącz dla niego grafikę.`,
                    400
                );
            return {
                fileIndex,
                sourceKind: match.kind,
                sourceGdFileId: match.gdFileId,
                displayName: match.name,
                withGraphic,
                graphicPlacement,
            };
        });

        const token = randomBytes(TOKEN_BYTES).toString('base64url');
        const now = this.deps.now();
        const expiresAt = new Date(now.getTime() + JOB_TTL_MS);

        await this.deps.repository.expireOverdue(now);
        const jobId = await this.deps.runInTransaction(async (conn) => {
            const id = await this.deps.repository.insertJob(
                {
                    tokenHash: sha256Hex(token),
                    letterId: source.ref.type === 'LETTER' ? source.ref.id : null,
                    offerId: source.ref.type === 'OFFER' ? source.ref.id : null,
                    contractId: source.ref.type === 'CONTRACT' ? source.ref.id : null,
                    createdByPersonId: personId,
                    minProgramVersion: MIN_PROGRAM_VERSION,
                    createdAt: now,
                    expiresAt,
                },
                conn
            );
            for (const file of chosen) await this.deps.repository.insertFile(id, file, conn);
            return id;
        });

        return {
            jobId,
            protocolUrl: `${PROTOCOL_PREFIX}${token}`,
            expiresAt: expiresAt.toISOString(),
        };
    }

    // ------------------------------------------------------------------ trasy sesyjne (PS)

    private async loadOwnJob(jobId: number, personId: number): Promise<JobRecord> {
        const job = Number.isInteger(jobId)
            ? await this.deps.repository.findJobById(jobId)
            : undefined;
        // Nieistniejace i cudze zlecenie wygladaja tak samo (jak w ProjectScopeGuard).
        if (!job || job.createdByPersonId !== personId)
            return fail('FORBIDDEN', 'Brak uprawnień do tego zlecenia.', 403);
        return this.expireIfOverdue(job);
    }

    /** Leniwe wygasanie: zlecenie po terminie przechodzi w 'expired' przy pierwszym dotknieciu. */
    private async expireIfOverdue(job: JobRecord): Promise<JobRecord> {
        const now = this.deps.now();
        if (!ACTIVE_STATUSES.includes(job.status) || job.status === 'finalizing')
            return job;
        if (now.getTime() <= new Date(job.expiresAt).getTime()) return job;
        const won = await this.deps.repository.transition(
            job.id,
            ['created', 'preparing', 'prepared'],
            'expired',
            { finishedAt: now }
        );
        if (won) await this.deps.repository.clearSensitive(job.id);
        const fresh = await this.deps.repository.findJobById(job.id);
        return fresh ?? { ...job, status: 'expired' };
    }

    async getJobStatus(jobId: number, personId: number): Promise<JobStatusResult> {
        const job = await this.loadOwnJob(jobId, personId);
        const files = await this.deps.repository.listFiles(job.id, false);
        return {
            jobId: job.id,
            letterId: job.letterId,
            offerId: job.offerId,
            contractId: job.contractId,
            status: job.status,
            expiresAt: new Date(job.expiresAt).toISOString(),
            failureMessage: job.failureMessage,
            cancelReason: job.cancelReason,
            signer: job.certSubjectCn
                ? {
                      name: job.certSubjectCn,
                      serial: job.certSerial ?? '',
                      issuer: job.certIssuer ?? '',
                  }
                : null,
            certChangedWarning: job.certChangedWarning,
            files: files.map((f) => ({
                index: f.fileIndex,
                kind: f.sourceKind,
                name: f.displayName,
                withGraphic: f.withGraphic,
                pages: f.pages,
                checkCode: f.checkCode,
                previewAvailable:
                    f.checkCode !== null &&
                    (job.status === 'prepared' || job.status === 'finalizing'),
                skipped: !!f.skipReason || (f.checkCode === null &&
                    (job.status === 'prepared' || job.status === 'finalizing' || job.status === 'done')),
                ...(f.skipReason ? { skipReason: f.skipReason } : {}),
                signedGdFileId: f.signedGdFileId,
                signedName: f.signedName,
                signedUrl: f.signedGdFileId ? driveUrl(f.signedGdFileId) : null,
            })),
        };
    }

    async getPreview(
        jobId: number,
        personId: number,
        fileIndex: number
    ): Promise<{ bytes: Buffer; fileName: string }> {
        const job = await this.loadOwnJob(jobId, personId);
        if (job.status !== 'prepared' && job.status !== 'finalizing')
            return fail(
                'WRONG_STATE',
                'Podgląd jest dostępny dopiero po przygotowaniu plików i do końca podpisywania.',
                409
            );
        const file = await this.deps.repository.findFile(job.id, fileIndex);
        if (!file || !file.preparedPdf)
            return fail('NOT_FOUND', 'Nie ma takiego pliku w zleceniu.', 404);
        return {
            bytes: file.preparedPdf,
            fileName: `${stripPdfExtension(file.displayName)}_podglad.pdf`,
        };
    }

    async cancelOwnJob(
        jobId: number,
        personId: number,
        reason: string | null
    ): Promise<{ status: JobStatus }> {
        const job = await this.loadOwnJob(jobId, personId);
        return this.cancel(job, reason ?? 'Anulowane w PS');
    }

    private async cancel(
        job: JobRecord,
        reason: string
    ): Promise<{ status: JobStatus }> {
        if (job.status === 'cancelled' || job.status === 'expired')
            return { status: job.status };
        const won = await this.deps.repository.transition(
            job.id,
            ['created', 'preparing', 'prepared'],
            'cancelled',
            { cancelReason: reason, finishedAt: this.deps.now() }
        );
        if (!won) {
            const current = await this.deps.repository.findJobById(job.id);
            return fail(
                'WRONG_STATE',
                current?.status === 'done'
                    ? 'Zlecenie zostało już podpisane.'
                    : 'Zlecenia nie można teraz anulować.',
                409
            );
        }
        await this.deps.repository.clearSensitive(job.id);
        return { status: 'cancelled' };
    }

    // ------------------------------------------------------------------ trasy programu (token)

    private async loadJobByToken(token: unknown): Promise<JobRecord> {
        // Nieznany token i token w zlym formacie wygladaja tak samo: nic nie zdradzamy.
        const job = SigningJobValidator.isTokenFormat(token)
            ? await this.deps.repository.findJobByTokenHash(sha256Hex(token))
            : undefined;
        if (!job) return fail('NOT_FOUND', 'Nie znaleziono takiego zlecenia podpisu.', 404);
        return this.expireIfOverdue(job);
    }

    private assertState(job: JobRecord, expected: JobStatus): void {
        if (job.status === expected) return;
        if (job.status === 'expired')
            return fail('EXPIRED', 'Zlecenie wygasło. Zacznij podpisywanie od nowa w PS.', 410);
        if (job.status === 'cancelled')
            return fail('WRONG_STATE', 'Zlecenie zostało anulowane.', 409);
        if (job.status === 'done')
            return fail('WRONG_STATE', 'Zlecenie zostało już podpisane.', 409);
        if (job.status === 'failed')
            return fail(
                'WRONG_STATE',
                job.failureMessage ?? 'Zlecenie zakończyło się błędem.',
                409
            );
        return fail(
            'WRONG_STATE',
            'To zlecenie jest już w użyciu. Zacznij podpisywanie od nowa w PS.',
            409
        );
    }

    async getJobForProgram(token: unknown): Promise<ProgramJobView> {
        const job = await this.loadJobByToken(token);
        const files = await this.deps.repository.listFiles(job.id, false);
        return {
            status: job.status,
            files: files.map((f) => ({ name: f.displayName })),
            minProgramVersion: job.minProgramVersion,
            expiresAt: new Date(job.expiresAt).toISOString(),
        };
    }

    async cancelByProgram(token: unknown, body: unknown): Promise<{ status: JobStatus }> {
        const job = await this.loadJobByToken(token);
        const reason = SigningJobValidator.parseCancelReason(body) ?? 'Anulowane w programie';
        return this.cancel(job, reason);
    }

    /** Oznacza zlecenie jako nieudane (stan koncowy) i zwalnia zamrozone dane. */
    private async failJob(
        job: JobRecord,
        from: JobStatus[],
        message: string
    ): Promise<void> {
        const won = await this.deps.repository.transition(job.id, from, 'failed', {
            failureMessage: message.slice(0, 500),
            finishedAt: this.deps.now(),
        });
        if (won) await this.deps.repository.clearSensitive(job.id);
    }

    private async findProtectedPdfCandidates(
        job: JobRecord,
        onProgress?: (progress: SigningProgress) => void
    ): Promise<ProgramPreparation> {
        const source = await this.resolveSourceForJob(job);
        const files = await this.deps.repository.listFiles(job.id, false);
        const copyCandidates: ProtectedPdfCandidate[] = [];
        for (const file of files) {
            onProgress?.({ stage: 'preparing', index: file.fileIndex + 1, total: files.length, name: file.displayName });
            try {
                const meta = await this.sourcePdfFile(file, source);
                if (meta.mimeType !== MIME_PDF) continue;
                const bytes = await this.readPdf(meta, source, file.displayName);
                if (!await isEncryptedPdf(bytes)) continue;
                const restrictions = await inspectProtectedPdf(bytes);
                if (restrictions !== null) {
                    copyCandidates.push({
                        index: file.fileIndex,
                        name: file.displayName,
                        sha256: createHash('sha256').update(bytes).digest('hex'),
                        ...(restrictions.length && {
                            restrictionDescription: 'Autor pliku zabronił ' + restrictions.join(', ') + '.',
                        }),
                    });
                }
            } catch (error) {
                if (!(error instanceof SigningError || error instanceof SigningJobError)) throw error;
                // Właściwe przygotowanie poda przyczynę pominięcia dla aktualnych bajtów.
            }
        }
        return { files: [], copyCandidates };
    }

    /**
     * Krok 2 kontraktu: program przysyla certyfikat. Serwer (1) sprawdza go kryptograficznie,
     * (2) zajmuje zlecenie (created -> preparing, tylko jeden zwyciezca), (3) zamraza tresc:
     * pobiera/eksportuje pliki i przygotowuje PDF-y z miejscem na podpis.
     * Przy DOCX tworzy prywatną kopię wyłącznie na czas konwersji.
     * Odrzucony certyfikat zostawia zlecenie w 'created' (mozna wybrac inny w programie).
     */
    async submitCertificate(
        token: unknown,
        body: unknown,
        onProgress?: (progress: SigningProgress) => void
    ): Promise<ProgramPreparation> {
        const request = body as { allowPartial?: unknown; protectedPdf?: unknown; copyDecisions?: unknown } | null;
        const extended = request?.protectedPdf === true;
        const allowPartial = extended || request?.allowPartial === true;
        const decisions = new Map<number, { sha256: string; accept: boolean }>();
        if (extended && request.copyDecisions !== undefined) {
            if (!Array.isArray(request.copyDecisions)) return fail('BAD_REQUEST', 'Nieczytelna zgoda na kopię PDF.', 400);
            for (const item of request.copyDecisions) {
                if (!item || !Number.isSafeInteger(item.index) || item.index < 0 ||
                    typeof item.sha256 !== 'string' || item.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(item.sha256) ||
                    typeof item.accept !== 'boolean' || decisions.has(item.index)) {
                    return fail('BAD_REQUEST', 'Nieczytelna zgoda na kopię PDF.', 400);
                }
                decisions.set(item.index, { accept: item.accept, sha256: item.sha256 });
            }
        }
        const job = await this.loadJobByToken(token);
        this.assertState(job, 'created');
        const chain = SigningJobValidator.parseCertificateChain(body);
        const now = this.deps.now();
        const verified = verifySigningCertificate(chain, {
            now,
            allowlist: this.deps.allowlist,
        });

        if (extended && request.copyDecisions === undefined) {
            return this.findProtectedPdfCandidates(job, onProgress);
        }

        // Czy to ten sam certyfikat co zapamietany dla osoby? Roznica = ostrzezenie, nie blokada.
        const known = await this.deps.repository.findPersonCertificate(job.createdByPersonId);
        const changed =
            !!known &&
            (known.certSerial !== verified.serial ||
                known.certIssuerSha256 !== verified.issuerSha256);

        let expiresAt = new Date(now.getTime() + JOB_TTL_MS);
        const claimed = await this.deps.repository.transition(
            job.id,
            ['created'],
            'preparing',
            {
                certSerial: verified.serial,
                certSubjectCn: verified.subjectCn,
                certIssuer: verified.issuerCn,
                certChain: chain,
                certChangedWarning: changed,
                expiresAt,
            }
        );
        if (!claimed)
            return fail(
                'WRONG_STATE',
                'To zlecenie jest już w użyciu. Zacznij podpisywanie od nowa w PS.',
                409
            );
        if (!known) {
            await this.deps.repository.rememberPersonCertificate({
                personId: job.createdByPersonId,
                certSerial: verified.serial,
                certIssuerSha256: verified.issuerSha256,
                certSubjectCn: verified.subjectCn,
                firstJobId: job.id,
            });
        }

        const files = await this.deps.repository.listFiles(job.id, false);
        const prepared: ProgramPreparedFile[] = [];
        const skippedFiles: Array<{ index: number; name: string; reason: string }> = [];
        try {
            const source = await this.resolveSourceForJob(job);
            for (const file of files) {
                const currentTime = this.deps.now().getTime();
                if (expiresAt.getTime() - currentTime < JOB_TTL_MS / 2) {
                    expiresAt = new Date(currentTime + JOB_TTL_MS);
                    const renewed = await this.deps.repository.transition(job.id, ['preparing'], 'preparing', { expiresAt });
                    if (!renewed) {
                        await this.deps.repository.clearSensitive(job.id);
                        return fail('WRONG_STATE', 'Zlecenie zmieniło stan w trakcie przygotowania.', 409);
                    }
                }
                onProgress?.({ stage: 'preparing', index: file.fileIndex + 1, total: files.length, name: file.displayName });
                let result;
                let sourceSha256: string | null = null;
                try {
                    const bytes = await this.fetchSourcePdf(file, source);
                    const decision = decisions.get(file.fileIndex);
                    if (decision && !decision.accept) {
                        throw new SigningError('PDF_COPY_NOT_APPROVED', 'Brak zgody na przygotowanie osobnej kopii bez szyfrowania.');
                    }
                    if (decision && decision.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
                        throw new SigningError('PDF_COPY_NOT_APPROVED', 'Plik zmienił się po udzieleniu zgody na kopię bez szyfrowania.');
                    }
                    const placement = this.placementFor(file, source);
                    const options = { now, requireValidPriorSignatures: extended };
                    if (extended && await isEncryptedPdf(bytes)) {
                        if (await inspectProtectedPdf(bytes) === null) {
                            throw new SigningError('PDF_PROTECTION_UNCERTAIN', 'Nie udało się potwierdzić zabezpieczeń PDF.');
                        }
                        if (!decision) {
                            throw new SigningError('PDF_COPY_NOT_APPROVED', 'Brak zgody na przygotowanie osobnej kopii bez szyfrowania.');
                        }
                        sourceSha256 = decision.sha256;
                        const copy = await createVerifiedPdfCopy(bytes);
                        result = await prepare(copy, chain, placement, options);
                    } else {
                        if (extended) await validatePdfStructure(bytes);
                        result = await prepare(bytes, chain, placement, options);
                    }
                } catch (error) {
                    const skippablePdfError = error instanceof SigningError && [
                        'INVALID_PDF', 'ENCRYPTED_PDF', 'PDF_LOCKED', 'ALREADY_SIGNED',
                        'PDF_INCREMENTAL_UNSUPPORTED', 'SIGNATURE_WIDGET_OVERLAP', 'INVALID_PLACEMENT',
                        'PLACEMENT_BLOCKED', 'PDF_PASSWORD_REQUIRED', 'PDF_PROTECTION_UNCERTAIN',
                        'PDF_COPY_MISMATCH', 'PDF_COPY_NOT_APPROVED',
                    ].includes(error.code);
                    const documentError = error instanceof SigningJobError
                        && error.code === 'PREPARE_FAILED' && error.status === 422;
                    if (allowPartial && (skippablePdfError || documentError)) {
                        let reason = documentError ? error.message : describeSigningError(error) + '.';
                        if (extended && error instanceof SigningError) {
                            switch (error.code) {
                                case 'ENCRYPTED_PDF':
                                    reason = 'Nie udało się potwierdzić zabezpieczeń PDF.';
                                    break;
                                case 'PDF_PASSWORD_REQUIRED':
                                case 'PDF_PROTECTION_UNCERTAIN':
                                case 'PDF_COPY_MISMATCH':
                                case 'PDF_COPY_NOT_APPROVED':
                                case 'ALREADY_SIGNED':
                                    reason = error.message;
                                    break;
                                case 'PDF_LOCKED':
                                    reason = ['DocMDP', 'FieldMDP', 'Lock'].includes(error.message)
                                        ? 'Wcześniejszy podpis blokuje zmiany (' + error.message + ').'
                                        : error.message;
                                    break;
                                case 'PDF_INCREMENTAL_UNSUPPORTED':
                                    reason = 'Nie udało się potwierdzić, że PDF dopuszcza kolejny podpis bez naruszenia wcześniejszych podpisów.';
                                    break;
                                case 'INVALID_PDF':
                                    reason = 'Plik PDF jest uszkodzony lub nie można go poprawnie odczytać.';
                                    break;
                            }
                        }
                        if (extended) await this.deps.repository.saveFileSkipped(file.id, reason);
                        skippedFiles.push({ index: file.fileIndex, name: file.displayName, reason });
                        continue;
                    }
                    if (!(error instanceof SigningError)) throw error;
                    throw new SigningJobError(
                        'PREPARE_FAILED',
                        'Plik „' + file.displayName + '” ' + describeSigningError(error) + '.',
                        422
                    );
                }
                await this.deps.repository.saveFilePrepared(file.id, {
                    preparedPdf: result.preparedPdf,
                    signedAttrsDer: result.signedAttrsDer,
                    checkCode: result.checkCode,
                    pages: result.pages,
                    sourceSha256,
                });
                prepared.push({
                    index: file.fileIndex,
                    name: file.displayName,
                    pages: result.pages,
                    checkCode: result.checkCode,
                    hashToSign: result.hashToSign.toString('hex'),
                });
            }
            if (extended && prepared.length === 0) {
                await this.failJob(job, ['preparing'], 'Wszystkie wybrane pliki zostały pominięte.');
                return { files: prepared, skippedFiles };
            }
            if (prepared.length === 0)
                return fail(
                    'PREPARE_FAILED',
                    'Żadnego wybranego pliku nie da się przygotować do podpisu. ' +
                        (skippedFiles[0] ? skippedFiles[0].name + ': ' + skippedFiles[0].reason : ''),
                    422
                );
        } catch (error) {
            const message =
                error instanceof SigningJobError
                    ? error.message
                    : 'Nie udało się pobrać plików z Dysku Google. Spróbuj ponownie za chwilę.';
            await this.failJob(job, ['preparing'], message);
            throw error instanceof SigningJobError
                ? error
                : new SigningJobError('DRIVE_FAILED', message, 502);
        }

        const preparedAt = this.deps.now();
        const ready = await this.deps.repository.transition(job.id, ['preparing'], 'prepared', {
            preparedAt,
            expiresAt: new Date(preparedAt.getTime() + JOB_TTL_MS),
        });
        if (!ready) {
            // Anulowane albo wygasle w trakcie: zapisane wyzej PDF-y nie moga zostac w zleceniu.
            await this.deps.repository.clearSensitive(job.id);
            return fail('WRONG_STATE', 'Zlecenie zmieniło stan w trakcie przygotowania.', 409);
        }
        return skippedFiles.length ? { files: prepared, skippedFiles } : { files: prepared };
    }

    private placementFor(file: JobFileRecord, source: SigningSource): SignaturePlacement {
        if (file.sourceKind === 'LETTER_DOC' && source.mainDoc) return source.mainDoc.placement;
        if (!file.withGraphic) return 'none';
        if (source.fileGraphic === 'lastPageCorner') return 'lastPageCorner';
        // Bez cichego rogu (D-SIG-10): zlecenie bez miejsca nie powinno powstac, a gdyby powstalo - stop.
        if (!file.graphicPlacement)
            throw new SigningJobError(
                'PREPARE_FAILED',
                `Plik „${file.displayName}” ma mieć grafikę podpisu, ale nie wskazano jej miejsca. Zacznij od nowa.`,
                409
            );
        return file.graphicPlacement;
    }

    private async requireLetterForJob(
        job: JobRecord
    ): Promise<LetterContext & { gdDocumentId: string; gdFolderId: string }> {
        const letter =
            job.letterId === null
                ? undefined
                : await this.deps.repository.getLetterContext(job.letterId);
        if (!letter || !letter.gdDocumentId || !letter.gdFolderId)
            return fail('BAD_REQUEST', 'Pismo nie ma już dokumentu albo folderu na Dysku.', 409);
        return letter as LetterContext & { gdDocumentId: string; gdFolderId: string };
    }

    /** Przygotowuje PDF źródła, sprawdzając jego aktualne położenie przed odczytem. */
    private async fetchSourcePdf(
        file: Pick<JobFileRecord, 'sourceKind' | 'sourceGdFileId' | 'displayName'>,
        source: SigningSource
    ): Promise<Buffer> {
        return this.readPdf(await this.sourcePdfFile(file, source), source, file.displayName);
    }

    private async sourcePdfFile(
        file: Pick<JobFileRecord, 'sourceKind' | 'sourceGdFileId' | 'displayName'>,
        source: SigningSource
    ): Promise<DriveFileInfo> {
        if (file.sourceKind === 'LETTER_DOC') {
            if (file.sourceGdFileId !== source.mainDoc?.gdFileId)
                return fail(
                    'PREPARE_FAILED',
                    'Dokument ' + source.genitive + ' został zmieniony po założeniu zlecenia. Zacznij od nowa.',
                    409
                );
            const meta = await this.deps.drive.getFile(file.sourceGdFileId);
            if (!meta || meta.trashed)
                return fail('PREPARE_FAILED', 'Dokument ' + source.genitive + ' nie istnieje już na Dysku Google.', 409);
            return meta;
        }
        const origin = await this.getSourceFile(source, file.sourceGdFileId);
        if (!origin)
            return fail('PREPARE_FAILED', 'Pliku „' + file.displayName + '” nie ma już w folderze ' + source.genitive + '.', 409);
        return origin.meta;
    }

    private async readPdf(meta: DriveFileInfo, source: SigningSource, name: string): Promise<Buffer> {
        const docx = this.supportsDocx(source, meta.mimeType);
        const tooLarge = () => fail('PREPARE_FAILED', 'Plik „' + name + '” jest za duży do podpisania w PS (limit ' + MAX_FILE_SIZE_MB + ' MB).', 422);
        if ((meta.mimeType === MIME_PDF || docx) && meta.size !== undefined && meta.size > MAX_PDF_BYTES)
            return tooLarge();
        let bytes: Buffer;
        if (meta.mimeType === MIME_PDF) {
            bytes = await this.deps.drive.downloadFile(meta.id);
        } else if (meta.mimeType === MIME_GOOGLE_DOC || meta.mimeType === MIME_GOOGLE_SHEET) {
            bytes = await this.deps.drive.exportToPdf(meta.id);
        } else if (docx) {
            try {
                bytes = await this.deps.drive.convertDocxToPdf(meta.id);
            } catch {
                return fail('PREPARE_FAILED', 'Nie udało się zamienić pliku Word „' + name + '” na PDF.', 422);
            }
        } else {
            return fail('PREPARE_FAILED', 'Plik „' + name + '” ma format, którego nie podpisujemy.', 422);
        }
        if (bytes.length > MAX_PDF_BYTES) return tooLarge();
        return bytes;
    }

    /**
     * Krok 3 kontraktu: program odsyla podpisy wszystkich przygotowanych plikow naraz.
     * najpierw skladamy i sprawdzamy KAZDY podpisany plik osobno, dopiero potem zapisujemy
     * pliki na Dysk, czytamy z powrotem folder nadrzedny, zapisujemy rejestr i konczymy zlecenie.
     */
    async submitSignatures(
        token: unknown,
        body: unknown,
        onProgress?: (progress: SigningProgress) => void
    ): Promise<{ status: JobStatus; warnings?: string[] }> {
        const job = await this.loadJobByToken(token);
        return this.deps.withMutableLetter(job.letterId, () => this.submitPrepared(job,body,onProgress));
    }

    private async submitPrepared(job: JobRecord, body: unknown, onProgress?: (progress: SigningProgress) => void): Promise<{ status: JobStatus; warnings?: string[] }> {
        this.assertState(job, 'prepared');
        const files = (await this.deps.repository.listFiles(job.id, false)).filter((file) => file.checkCode !== null);
        const signatures = SigningJobValidator.parseSignatures(body, files.length);

        const claimed = await this.deps.repository.transition(
            job.id,
            ['prepared'],
            'finalizing'
        );
        if (!claimed)
            return fail(
                'WRONG_STATE',
                'To zlecenie jest już w użyciu. Zacznij podpisywanie od nowa w PS.',
                409
            );

        // Sprawdzamy wszystkie podpisy przed wysyłką, trzymając w pamięci tylko jeden PDF.
        const chain = job.certChain;
        const signedPaths: string[] = [];
        let stagingDir: string | undefined;
        const cleanStaging = async () => {
            if (stagingDir) {
                await rm(stagingDir, { recursive: true, force: true }).catch((error) =>
                    console.error('[Signing] Nie udało się posprzątać plików tymczasowych zlecenia ' + job.id, error)
                );
            }
        };
        try {
            if (!chain || chain.length === 0)
                throw new SigningJobError('SIGNATURE_REJECTED', 'Brak certyfikatu w zleceniu.', 422);
            const directory = await mkdtemp(join(tmpdir(), 'envi-signed-'));
            stagingDir = directory;
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                onProgress?.({ stage: 'verifying', index: i + 1, total: files.length, name: file.displayName });
                const prepared = await this.deps.repository.findFile(job.id, file.fileIndex);
                if (!prepared?.preparedPdf || !prepared.signedAttrsDer)
                    throw new SigningJobError(
                        'SIGNATURE_REJECTED',
                        `Plik „${file.displayName}” nie ma przygotowanej zawartości.`,
                        409
                    );
                let output: Buffer;
                try {
                    output = finalize(prepared.preparedPdf, prepared.signedAttrsDer, signatures[i], chain);
                } catch (error) {
                    throw new SigningJobError(
                        'SIGNATURE_REJECTED',
                        `Podpis pod plikiem „${file.displayName}” jest nieprawidłowy: ${describeSigningError(error)}.`,
                        422
                    );
                }
                const check = validate(output);
                const lastSignature = check.signatures[check.signatures.length - 1];
                if (!lastSignature?.valid || !lastSignature.byteRangeCoversFile || lastSignature.certSerial !== job.certSerial)
                    throw new SigningJobError(
                        'SIGNATURE_REJECTED',
                        `Po złożeniu podpisu plik „${file.displayName}” nie przeszedł sprawdzenia.`,
                        422
                    );
                const stagedPath = join(directory, String(i));
                await writeFile(stagedPath, output, { mode: 0o600 });
                signedPaths.push(stagedPath);
            }
        } catch (error) {
            await cleanStaging();
            await this.failJob(
                job,
                ['finalizing'],
                error instanceof SigningJobError
                    ? error.message
                    : 'Nie udało się złożyć podpisanych plików.'
            );
            throw error;
        }

        // --- Faza 2: zapis podpisanych kopii na Dysku. ---
        const uploaded: SavedJobFile[] = [];
        try {
            const source = await this.resolveSourceForJob(job);
            const destinations: Array<{ folderId: string; name: string }> = [];
            for (const [index, file] of files.entries()) {
                onProgress?.({ stage: 'checkingFolders', index: index + 1, total: files.length, name: file.displayName });
                if (file.sourceKind === 'LETTER_DOC') {
                    const main = source.mainDoc?.gdFileId === file.sourceGdFileId
                        ? await this.deps.drive.getFile(file.sourceGdFileId)
                        : undefined;
                    if (!main || main.trashed)
                        return fail('DRIVE_FAILED', 'Dokument ' + source.genitive + ' zmienił się w trakcie podpisywania.', 409);
                    destinations.push({
                        folderId: source.gdFolderId,
                        name: main.mimeType === MIME_DOCX ? file.displayName.replace(/\.docx$/i, '') : file.displayName,
                    });
                    continue;
                }
                const origin = await this.getSourceFile(source, file.sourceGdFileId);
                if (!origin)
                    return fail(
                        'DRIVE_FAILED',
                        'Pliku „' + file.displayName + '” nie ma już w folderze ' + source.genitive +
                            '. Nic nie zostało zapisane. Zacznij od nowa.',
                        409
                    );
                destinations.push({
                    folderId: origin.folderId,
                    name: origin.meta.mimeType === MIME_DOCX ? file.displayName.replace(/\.docx$/i, '') : file.displayName,
                });
            }
            const takenByFolder = new Map<string, Set<string>>();
            const now = this.deps.now();
            for (let i = 0; i < files.length; i++) {
                const { folderId, name: originName } = destinations[i];
                let taken = takenByFolder.get(folderId);
                if (!taken) {
                    taken = new Set((await this.deps.drive.listFolder(folderId)).map((file) => file.name));
                    takenByFolder.set(folderId, taken);
                }
                const name = signedFileName(originName, taken, now);
                taken.add(name);
                const created = await this.deps.drive.uploadPdf({
                    name,
                    parentFolderId: folderId,
                    bytes: await readFile(signedPaths[i]),
                });
                uploaded.push({ file: files[i], id: created.id, name, folderId });
                const back = await this.deps.drive.getFile(created.id);
                if (!back || back.trashed || !(back.parents ?? []).includes(folderId))
                    throw new Error(
                        `Plik „${name}” nie pojawił się w folderze ${source.genitive} po zapisie.`
                    );
                onProgress?.({ stage: 'saved', index: i + 1, total: files.length, name });
            }
            await this.deps.runInTransaction(async (conn) => {
                for (const item of uploaded) {
                    await this.deps.repository.saveFileSigned(
                        item.file.id,
                        item.id,
                        item.name,
                        conn
                    );
                    await this.deps.repository.insertSignature(
                        {
                            sourceType:
                                item.file.sourceKind === 'LETTER_DOC'
                                    ? source.signatureTypes.mainDoc
                                    : source.signatureTypes.file,
                            sourceGdFileId: item.file.sourceGdFileId,
                            ...(item.file.sourceSha256 ? { sourceSha256: item.file.sourceSha256 } : {}),
                            signedGdFileId: item.id,
                            signedName: item.name,
                            letterId: job.letterId,
                            offerId: job.offerId,
                            contractId: job.contractId,
                            method: 'LOCAL_APP',
                            certSubjectCn: job.certSubjectCn as string,
                            certSerial: job.certSerial as string,
                            certIssuer: job.certIssuer as string,
                            signerPersonId: job.createdByPersonId,
                            jobId: job.id,
                            signedAt: now,
                        },
                        conn
                    );
                }
                const done = await this.deps.repository.transition(
                    job.id,
                    ['finalizing'],
                    'done',
                    { finishedAt: now },
                    conn
                );
                if (!done) throw new Error('Zlecenie zmieniło stan w trakcie zapisu.');
                // Zatwierdza podpis samego pisma; podpis tylko zalacznikow statusu pisma nie zmienia.
                if (job.letterId !== null && uploaded.some((item) => item.file.sourceKind === 'LETTER_DOC'))
                    await this.deps.repository.approveLetterAfterSigning(job.letterId, job.createdByPersonId, conn);
            });
        } catch (error) {
            // Wszystko albo nic: to, co juz trafilo na Dysk, wraca do kosza (odwracalnie).
            const leftover: string[] = [];
            for (const item of uploaded) {
                try {
                    await this.deps.drive.trashFile(item.id);
                } catch (cleanupError) {
                    leftover.push(item.name);
                    console.error(
                        `[Signing] Nie udało się wyrzucić do kosza ${item.id} po nieudanym zleceniu ${job.id}:`,
                        cleanupError
                    );
                }
            }
            const refused = error instanceof SigningJobError ? error : undefined;
            // Gdy sprzatanie tez zawiodlo, nie wolno twierdzic, ze nic nie zapisano.
            const message =
                leftover.length > 0
                    ? `Nie udało się zapisać podpisanych plików na Dysku Google, a po przerwanym zapisie na Dysku został plik: ${leftover.map((n) => `„${n}”`).join(', ')}. Usuń go ręcznie i spróbuj ponownie.`
                    : (refused?.message ??
                      'Nie udało się zapisać podpisanych plików na Dysku Google. Nic nie zostało zapisane - spróbuj ponownie.');
            await this.failJob(job, ['finalizing'], message);
            console.error(`[Signing] Zapis zlecenia ${job.id} nieudany:`, error);
            throw new SigningJobError('DRIVE_FAILED', message, refused?.status ?? 502);
        } finally {
            await cleanStaging();
        }
        const warnings = await this.trashSignedSources(job.id, uploaded);
        // Po zatwierdzeniu: blad sprzatania nie moze cofac zapisanych plikow (dokonczy go sprzatanie zbiorcze).
        try {
            await this.deps.repository.clearSensitive(job.id);
        } catch (error) {
            console.error(`[Signing] Czyszczenie danych zlecenia ${job.id} po podpisie nieudane:`, error);
        }
        return { status: 'done', ...(warnings.length ? { warnings } : {}) };
    }

    /**
     * Owner 2026-12-10: po udanym podpisie (pismo, oferta, umowa) niepodpisane zrodla i ich
     * blizniaki PDF/DOCX ida do kosza Dysku (odwracalnie przez 30 dni). Dokument glowny pisma
     * i pliki natywne Google zostaja. Blad sprzatania nie cofa podpisow - tylko ostrzezenie.
     */
    private async trashSignedSources(jobId: number, uploaded: SavedJobFile[]): Promise<string[]> {
        const drive = this.deps.drive;
        const byFolder = new Map<string, SavedJobFile[]>();
        for (const item of uploaded) {
            if (item.file.sourceKind === 'LETTER_DOC') continue;
            const items = byFolder.get(item.folderId) ?? [];
            items.push(item);
            byFolder.set(item.folderId, items);
        }
        const signedIds = new Set(uploaded.map((item) => item.id));
        const warnings: string[] = [];
        for (const [folderId, items] of byFolder) {
            let names = items.map((item) => item.file.displayName);
            try {
                const children = await drive.listFolder(folderId);
                const sourceIds = new Set(items.map((item) => item.file.sourceGdFileId));
                const candidates = children.filter((file) => !signedIds.has(file.id) &&
                    !file.mimeType.startsWith('application/vnd.google-apps.') &&
                    !isOwnSignedFileCopy(file.name.trim()));
                const twins = new Set<string>();
                for (const file of candidates) {
                    if (!sourceIds.has(file.id)) continue;
                    if (file.mimeType === MIME_PDF) twins.add(MIME_DOCX + ':' + documentBaseName(file.name));
                    if (file.mimeType === MIME_DOCX) twins.add(MIME_PDF + ':' + documentBaseName(file.name));
                }
                const toTrash = candidates.filter((file) => sourceIds.has(file.id) ||
                    twins.has(file.mimeType + ':' + documentBaseName(file.name)));
                names = toTrash.map((file) => file.name);
                const failed: string[] = [];
                for (const file of toTrash) {
                    try {
                        await drive.trashFile(file.id);
                    } catch (error) {
                        failed.push(file.name);
                        console.error(`[Signing] Przeniesienie do kosza pliku ${file.id} zlecenia ${jobId} nieudane:`, error);
                    }
                }
                if (failed.length > 0)
                    warnings.push(`Podpisy zapisane. Nie udało się przenieść do kosza: ${failed.join(', ')}.`);
            } catch (error) {
                console.error(`[Signing] Porządkowanie folderu ${folderId} zlecenia ${jobId} nieudane:`, error);
                warnings.push(`Podpisy zapisane. Nie udało się przenieść do kosza: ${names.join(', ')}.`);
            }
        }
        return warnings;
    }

    // ------------------------------------------------------------------ "Wgraj podpisany"

    /**
     * Reczne wgranie PDF podpisanego gdzie indziej. Podpis jest sprawdzany kryptograficznie
     * (validate z SIG-1) i tym samym zestawem kontroli certyfikatu co podpis z programu.
     * Zawartosc nie jest dopasowywana do pisma - wybor nalezy do uzytkownika. `kind` mowi, co wgrano:
     * tylko samo pismo je zatwierdza. Bez `kind` (strona sprzed tej zmiany) powstaje sam wpis.
     */
    async uploadSigned(
        personId: number,
        letterId: number,
        file: { buffer?: Buffer; size?: number; originalname?: string } | undefined,
        scope?: ProjectScope,
        byAgent = false,
        kind?: unknown
    ): Promise<ManualUploadResult> {
        return this.deps.withMutableLetter(letterId, async () => {
            return this.uploadSignedTo(
                { type: 'LETTER', id: letterId },
                personId,
                file,
                scope,
                byAgent,
                kind === undefined ? undefined : SigningJobValidator.parseSignedKind(kind)
            );
        });
    }

    /**
     * Rejestracja podpisanego PDF-a, ktory juz lezy w folderze pisma (podpisany poza PS).
     * Nic nie wgrywa, nie przenosi i nie wyrzuca do kosza: dopisuje tylko wpis o podpisie.
     * Podpis i certyfikat sprawdzane tak samo jak przy wgraniu pliku.
     */
    async registerSignedFromDrive(
        personId: number,
        letterId: number,
        body: unknown,
        scope?: ProjectScope,
        byAgent = false
    ): Promise<ManualUploadResult> {
        return this.deps.withMutableLetter(letterId, () => this.registerFromDrive(personId,letterId,body,scope,byAgent));
    }

    private async registerFromDrive(personId: number, letterId: number, body: unknown, scope: ProjectScope | undefined, byAgent: boolean): Promise<ManualUploadResult> {
        const { gdFileId, kind } = SigningJobValidator.parseRegisterSigned(body);
        const source = await this.resolveSource({ type: 'LETTER', id: letterId }, scope);
        const located = await this.getSourceFile(source, gdFileId);
        if (!located)
            return fail('NOT_FOUND', 'Tego pliku nie ma w folderze pisma (albo jest w koszu).', 404);
        const meta = located.meta;
        if (meta.mimeType !== MIME_PDF)
            return fail('UPLOAD_REJECTED', 'To nie jest plik PDF. Wskaż podpisany PDF.', 422);
        if (meta.size !== undefined && meta.size > MAX_PDF_BYTES)
            return fail('UPLOAD_REJECTED', `Plik jest za duży (limit ${MAX_FILE_SIZE_MB} MB).`, 422);

        // Ponowienie po zerwanym polaczeniu: ten plik jest juz zarejestrowany przy tym pismie.
        const existing = (await this.deps.repository.listSignaturesByLetterIds([letterId]))
            .find((record) => record.signedGdFileId === meta.id);
        const isLetterDoc = kind === 'LETTER_DOC';
        const sourceType = isLetterDoc ? source.signatureTypes.mainDoc : source.signatureTypes.file;
        if (existing && existing.sourceType !== sourceType)
            return fail(
                'UPLOAD_REJECTED',
                `Ten plik jest już zarejestrowany jako ${isLetterDoc ? 'załącznik, a nie samo pismo' : 'samo pismo, a nie załącznik'}. Nic nie zmieniono.`,
                409
            );
        if (existing)
            return {
                signedGdFileId: existing.signedGdFileId,
                signedName: existing.signedName,
                signedUrl: driveUrl(existing.signedGdFileId),
                signerName: existing.certSubjectCn,
                certChangedWarning: false,
            };

        const bytes = SigningJobValidator.assertPdfUpload({
            buffer: await this.deps.drive.downloadFile(meta.id),
        });
        const check = await this.verifySignedPdf(bytes, personId, byAgent);
        try {
            await this.deps.runInTransaction((conn) =>
                this.saveManualSignature(
                    source,
                    personId,
                    check,
                    {
                        sourceType,
                        sourceGdFileId: isLetterDoc ? source.mainDoc?.gdFileId ?? null : null,
                        signedGdFileId: meta.id,
                        signedName: meta.name,
                        approveLetter: isLetterDoc,
                    },
                    conn
                )
            );
        } catch (error) {
            console.error('[Signing] Rejestracja podpisanego pliku z Dysku nieudana:', error);
            return fail(
                'DRIVE_FAILED',
                'Nie udało się zapisać podpisu w PS. Plik na Dysku został bez zmian - spróbuj ponownie.',
                500
            );
        }
        return this.manualUploadResult(meta.id, meta.name, check);
    }

    /** "Wgraj podpisany" dla oferty: plik trafia do folderu "Oferta" pod wlasna nazwa. */
    async uploadSignedToOffer(
        personId: number,
        offerId: number,
        file: { buffer?: Buffer; size?: number; originalname?: string } | undefined,
        scope?: ProjectScope
    ): Promise<ManualUploadResult> {
        return this.uploadSignedTo({ type: 'OFFER', id: offerId }, personId, file, scope);
    }

    async uploadSignedToContract(
        personId: number,
        contractId: number,
        file: { buffer?: Buffer; size?: number; originalname?: string } | undefined,
        scope?: ProjectScope
    ): Promise<ManualUploadResult> {
        return this.uploadSignedTo({ type: 'CONTRACT', id: contractId }, personId, file, scope);
    }

    /**
     * Sprawdza podpis w PDF (validate z SIG-1) i certyfikat tym samym zestawem kontroli dla
     * kazdej drogi wejscia. Agent osoby rejestruje tylko podpis wystawiony na jej imie i nazwisko z PS;
     * zapamietany certyfikat nie wystarcza, bo pierwszy wgrany w przegladarce mogl byc cudzy.
     */
    private async verifySignedPdf(
        bytes: Buffer,
        personId: number,
        byAgent: boolean
    ): Promise<VerifiedUpload> {
        let check;
        try {
            check = validate(bytes);
        } catch {
            return fail('UPLOAD_REJECTED', 'Nie udało się odczytać podpisu w tym pliku PDF.', 422);
        }
        if (!check.valid || !check.byteRangeCoversFile) {
            const unsigned = check.reasons.some((r) => /no signature/i.test(r));
            return fail(
                'UPLOAD_REJECTED',
                unsigned
                    ? 'Ten PDF nie ma podpisu elektronicznego.'
                    : 'Podpis w tym PDF jest uszkodzony albo plik zmieniono po podpisaniu.',
                422
            );
        }
        const now = this.deps.now();
        const verified = verifySigningCertificate(check.chainDer, {
            now,
            allowlist: this.deps.allowlist,
        });
        if (verified.serial !== check.certSerial)
            return fail('UPLOAD_REJECTED', 'Certyfikat w podpisie nie zgadza się z łańcuchem.', 422);

        const known = await this.deps.repository.findPersonCertificate(personId);
        if (
            byAgent &&
            !certificateNamesPerson(
                verified.subjectCn,
                await this.deps.repository.findPersonName(personId)
            )
        )
            return fail(
                'UPLOAD_REJECTED',
                `Agent rejestruje tylko podpis osoby, w której imieniu działa, a ten złożył(a): ${verified.subjectCn}. Jeśli to właściwy podpis, wgraj plik sam w PS.`,
                422
            );
        const changed =
            !!known &&
            (known.certSerial !== verified.serial ||
                known.certIssuerSha256 !== verified.issuerSha256);
        return { verified, known, changed, now };
    }

    /** Wpis o podpisie, zapamietanie pierwszego certyfikatu i zatwierdzenie pisma - w jednej transakcji. */
    private async saveManualSignature(
        source: SigningSource,
        personId: number,
        check: VerifiedUpload,
        entry: {
            sourceType: SignatureSourceType;
            sourceGdFileId: string | null;
            signedGdFileId: string;
            signedName: string;
            approveLetter: boolean;
        },
        conn: Connection
    ): Promise<void> {
        const { verified, known, now } = check;
        // Przed wpisem o podpisie: jego klucz obcy blokuje pismo wspoldzielenie, a zatwierdzenie
        // na wylacznosc, wiec odwrotna kolejnosc zakleszcza dwa rownolegle wgrania.
        if (entry.approveLetter)
            await this.deps.repository.approveLetterAfterSigning(source.ref.id, personId, conn);
        await this.deps.repository.insertSignature(
            {
                sourceType: entry.sourceType,
                sourceGdFileId: entry.sourceGdFileId,
                signedGdFileId: entry.signedGdFileId,
                signedName: entry.signedName,
                letterId: source.ref.type === 'LETTER' ? source.ref.id : null,
                offerId: source.ref.type === 'OFFER' ? source.ref.id : null,
                contractId: source.ref.type === 'CONTRACT' ? source.ref.id : null,
                method: 'MANUAL_UPLOAD',
                certSubjectCn: verified.subjectCn,
                certSerial: verified.serial,
                certIssuer: verified.issuerCn,
                signerPersonId: personId,
                jobId: null,
                signedAt: now,
            },
            conn
        );
        if (!known) {
            await this.deps.repository.rememberPersonCertificate(
                {
                    personId,
                    certSerial: verified.serial,
                    certIssuerSha256: verified.issuerSha256,
                    certSubjectCn: verified.subjectCn,
                    firstJobId: null,
                },
                conn
            );
        }
    }

    private manualUploadResult(
        signedGdFileId: string,
        signedName: string,
        check: VerifiedUpload
    ): ManualUploadResult {
        return {
            signedGdFileId,
            signedName,
            signedUrl: driveUrl(signedGdFileId),
            signerName: check.verified.subjectCn,
            certChangedWarning: check.changed,
        };
    }

    private async uploadSignedTo(
        ref: SigningSourceRef,
        personId: number,
        file: { buffer?: Buffer; size?: number; originalname?: string } | undefined,
        scope?: ProjectScope,
        byAgent = false,
        kind?: SourceKind
    ): Promise<ManualUploadResult> {
        const isAttachment = kind === 'DRIVE_FILE';
        const source = await this.resolveSource(ref, scope);
        const bytes = SigningJobValidator.assertPdfUpload(file);
        const check = await this.verifySignedPdf(bytes, personId, byAgent);
        const { now } = check;

        // --- Dopiero tu zapis na Dysk. ---
        const mainDocId = source.mainDoc?.gdFileId ?? null;
        const doc = mainDocId ? await this.deps.drive.getFile(mainDocId) : undefined;
        const taken = new Set(
            (await this.deps.drive.listFolder(source.gdFolderId)).map((f) => f.name)
        );
        // Zrodlo z dokumentem glownym: nazwa od niego. Bez niego (oferta) i zalacznik: nazwa wgranego pliku;
        // gdy juz wyglada na podpisana kopie ("…-sig.pdf") i jest wolna, zostaje bez zmian.
        const uploadedName = source.mainDoc && !isAttachment ? null : uploadedFileName(file?.originalname);
        const lowerTaken = new Set([...taken].map((n) => n.toLowerCase()));
        const name =
            uploadedName && source.isSignedCopy(uploadedName) && !lowerTaken.has(uploadedName.toLowerCase())
                ? uploadedName
                : signedFileName(
                      uploadedName || doc?.name || source.number || 'pismo',
                      taken,
                      now
                  );
        let createdId: string | undefined;
        try {
            const created = await this.deps.drive.uploadPdf({
                name,
                parentFolderId: source.gdFolderId,
                bytes,
            });
            createdId = created.id;
            const back = await this.deps.drive.getFile(created.id);
            if (!back || back.trashed || !(back.parents ?? []).includes(source.gdFolderId))
                throw new Error(`Plik nie pojawił się w folderze ${source.genitive} po zapisie.`);
            await this.deps.runInTransaction((conn) =>
                this.saveManualSignature(
                    source,
                    personId,
                    check,
                    {
                        sourceType: isAttachment
                            ? source.signatureTypes.file
                            : source.signatureTypes.mainDoc,
                        sourceGdFileId: isAttachment ? null : mainDocId,
                        signedGdFileId: created.id,
                        signedName: name,
                        approveLetter: kind === 'LETTER_DOC',
                    },
                    conn
                )
            );
        } catch (error) {
            if (createdId) {
                try {
                    await this.deps.drive.trashFile(createdId);
                } catch (cleanupError) {
                    console.error('[Signing] Nie udało się wyrzucić do kosza pliku:', cleanupError);
                }
            }
            console.error('[Signing] Wgranie podpisanego pliku nieudane:', error);
            return fail(
                'DRIVE_FAILED',
                'Nie udało się zapisać pliku na Dysku Google. Spróbuj ponownie.',
                502
            );
        }
        return this.manualUploadResult(createdId as string, name, check);
    }
}

/** Imie i nazwisko z PS zawarte w nazwie z certyfikatu; certyfikat moze miec tez drugie imie. */
function certificateNamesPerson(subjectCn: string, personName: string): boolean {
    const words = (text: string) =>
        text
            .toLowerCase()
            .replace(/ł/g, 'l')
            .normalize('NFD')
            .replace(/\p{M}/gu, '')
            .split(/[^a-z]+/)
            .filter(Boolean);
    const inCertificate = new Set(words(subjectCn));
    const person = words(personName);
    return person.length > 1 && person.every((word) => inCertificate.has(word));
}

/** Domyslne zaleznosci produkcyjne (bez Dysku: tego dostarcza router). */
export function defaultTransaction<T>(
    callback: (conn: Connection) => Promise<T>
): Promise<T> {
    return ToolsDb.transaction<T>(callback);
}

export function defaultScopeGuard(
    letterId: number,
    scope?: ProjectScope
): Promise<void> {
    return ProjectScopeGuard.assertLetterInScope(letterId, scope);
}
