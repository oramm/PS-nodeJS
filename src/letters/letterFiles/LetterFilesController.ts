import { STAFF_ROLES } from '../../setup/Sessions/requireUserManagementRole';
import GoogleSigningDrive from '../../signing/jobs/GoogleSigningDrive';
import { DriveFileInfo, SigningDrive } from '../../signing/jobs/SigningDrive';
import {
    MIME_GOOGLE_DOC,
    MIME_GOOGLE_FOLDER,
    MIME_GOOGLE_SHEET,
    MIME_PDF,
} from '../../signing/jobs/SigningJobsConfig';
import SigningJobRepository from '../../signing/jobs/SigningJobRepository';
import {
    ProjectScope,
    SystemRoleName,
    UserData,
} from '../../types/sessionTypes';
import { canDisplayInline } from '../incomingMails/canDisplayInline';
import { openComments } from './letterComments';
import LetterFilesRepository, { LetterRef } from './LetterFilesRepository';

/** shortcut: plik podglądu przechodzi przez pamięć serwera; przy większych skanach przejść na strumień. */
export const MAX_PREVIEW_BYTES = 25 * 1024 * 1024;

const EXPORTED = [MIME_GOOGLE_DOC, MIME_GOOGLE_SHEET];
const SHOWN = [MIME_PDF, 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/**
 * Plik oddaje konto serwera, więc osoba może nie mieć go na Dysku. Dlatego tylko zespół ENVI;
 * klient, pracownik kontraktowy i użytkownik zewnętrzny zostają przy odnośniku i prawach Dysku.
 */
const FILE_ROLES = [...STAFF_ROLES, SystemRoleName.ENVI_COOPERATOR];

const refuse = (status: number, message: string) =>
    Object.assign(new Error(message), { status });
/** Błąd Google nie wychodzi surowy: jego 401 strona wzięłaby za koniec sesji w PS. */
const google = <T>(work: Promise<T>) =>
    work.catch((cause: unknown): never => {
        throw Object.assign(
            refuse(502, 'Dysk Google nie odpowiedział. Spróbuj ponownie.'),
            { cause },
        );
    });
type Located = { file: DriveFileInfo; folderPath?: string };

export default class LetterFilesController {
    constructor(
        private readonly repository = new LetterFilesRepository(),
        private readonly drive: Pick<
            SigningDrive,
            'getFile' | 'listFolder' | 'downloadFile' | 'exportToPdf'
        > = new GoogleSigningDrive(),
        private readonly signatures = new SigningJobRepository(),
        private readonly readComments = openComments,
    ) {}

    private async letter(
        user: UserData,
        scope: ProjectScope | undefined,
        id: unknown,
        roles: SystemRoleName[],
    ) {
        if (!roles.includes(user.systemRoleName))
            throw refuse(403, 'Brak uprawnień do plików pisma.');
        const letterId = Number(id);
        const letter =
            Number.isSafeInteger(letterId) &&
            letterId > 0 &&
            (await this.repository.letter(letterId, user, scope));
        if (!letter) throw refuse(404, 'Nie znaleziono pisma.');
        return letter;
    }

    private async tree(letter: LetterRef): Promise<Located[]> {
        const result: Located[] = [];
        const folders = letter.folder ? [{ id: letter.folder, path: '' }] : [];
        const seen = new Set(folders.map((f) => f.id));
        for (const folder of folders) {
            for (const file of await this.drive.listFolder(folder.id)) {
                if (seen.has(file.id)) continue;
                seen.add(file.id);
                if (file.mimeType === MIME_GOOGLE_FOLDER)
                    folders.push({
                        id: file.id,
                        path: folder.path
                            ? `${folder.path} / ${file.name}`
                            : file.name,
                    });
                else
                    result.push({
                        file,
                        ...(folder.path && { folderPath: folder.path }),
                    });
            }
        }
        // Pismo z jednym plikiem nie ma folderu, tylko sam dokument.
        if (letter.document && !seen.has(letter.document)) {
            const file = await this.drive.getFile(letter.document);
            if (file && !file.trashed && file.mimeType !== MIME_GOOGLE_FOLDER)
                result.unshift({ file });
        }
        return result;
    }

    async list(user: UserData, scope: ProjectScope | undefined, id: unknown) {
        const letter = await this.letter(user, scope, id, FILE_ROLES);
        const [files, signatures] = await Promise.all([
            google(this.tree(letter)),
            this.signatures.listSignaturesByLetterIds([letter.id]),
        ]);
        const signed = new Map(signatures.map((s) => [s.signedGdFileId, s]));
        const rank = (f: Located) =>
            signed.get(f.file.id)?.sourceType === 'LETTER'
                ? 0
                : f.file.id === letter.document
                  ? 1
                  : 2;
        return {
            letterId: letter.id,
            checkedAt: new Date().toISOString(),
            files: files
                .sort(
                    (a, b) =>
                        rank(a) - rank(b) ||
                        (a.folderPath ?? '').localeCompare(
                            b.folderPath ?? '',
                            'pl',
                        ) ||
                        a.file.name.localeCompare(b.file.name, 'pl'),
                )
                .map(({ file, folderPath }) => {
                    const signature = signed.get(file.id);
                    return {
                        gdFileId: file.id,
                        name: file.name,
                        mimeType: file.mimeType,
                        size: file.size ?? null,
                        folderPath: folderPath ?? null,
                        isDocument: file.id === letter.document,
                        preview:
                            EXPORTED.includes(file.mimeType) ||
                            (SHOWN.includes(file.mimeType) &&
                                (file.size ?? 0) <= MAX_PREVIEW_BYTES),
                        signature: signature
                            ? {
                                  isLetter: signature.sourceType === 'LETTER',
                                  signerName: signature.certSubjectCn,
                                  signedAt: signature.signedAt.toISOString(),
                              }
                            : null,
                    };
                }),
        };
    }

    async content(
        user: UserData,
        scope: ProjectScope | undefined,
        id: unknown,
        gdFileId: string,
    ) {
        const letter = await this.letter(user, scope, id, FILE_ROLES);
        // Identyfikator z adresu nie wystarcza: plik musi teraz należeć do tego pisma.
        const file =
            gdFileId === letter.document
                ? await google(this.drive.getFile(gdFileId))
                : (await google(this.tree(letter))).find(
                      (f) => f.file.id === gdFileId,
                  )?.file;
        if (!file || file.trashed)
            throw refuse(
                404,
                'Tego pliku nie ma już przy piśmie. Odśwież listę plików.',
            );
        const unsupported = () =>
            refuse(
                415,
                'Tego pliku nie da się pokazać w PS. Otwórz go na Dysku.',
            );
        const tooLarge = () =>
            refuse(
                413,
                'Plik jest za duży na podgląd w PS. Otwórz go na Dysku.',
            );
        if (EXPORTED.includes(file.mimeType)) {
            const bytes = await this.drive.exportToPdf(file.id).catch(() => {
                throw refuse(
                    422,
                    'Google nie przygotował podglądu tego dokumentu. Otwórz go w Google.',
                );
            });
            return { name: file.name + '.pdf', contentType: MIME_PDF, bytes };
        }
        if (!SHOWN.includes(file.mimeType)) throw unsupported();
        if ((file.size ?? 0) > MAX_PREVIEW_BYTES) throw tooLarge();
        const bytes = await google(this.drive.downloadFile(file.id));
        if (!canDisplayInline(file.mimeType, bytes)) throw unsupported();
        return { name: file.name, contentType: file.mimeType, bytes };
    }

    /** Uwagi zespołu do projektu pisma: te same osoby co lista plików do podpisu, nigdy klient ani FIDman. */
    async comments(
        user: UserData,
        scope: ProjectScope | undefined,
        id: unknown,
    ) {
        const letter = await this.letter(user, scope, id, STAFF_ROLES);
        return {
            comments:
                letter.isOur && letter.document
                    ? await google(this.readComments(letter.document))
                    : [],
            checkedAt: new Date().toISOString(),
        };
    }
}
