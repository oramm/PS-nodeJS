import { drive_v3, google } from 'googleapis';
import { Readable } from 'stream';
import ToolsGapi from '../../setup/Sessions/ToolsGapi';
import { DriveFileInfo, SigningDrive } from './SigningDrive';
import { MAX_PDF_BYTES, MIME_DOCX, MIME_GOOGLE_DOC, MIME_GOOGLE_FOLDER } from './SigningJobsConfig';

const FILE_FIELDS = 'id, name, mimeType, size, parents, trashed';

function toInfo(file: drive_v3.Schema$File): DriveFileInfo {
    return {
        id: file.id as string,
        name: file.name ?? '',
        mimeType: file.mimeType ?? '',
        size: file.size != null ? Number(file.size) : undefined,
        parents: file.parents ?? undefined,
        trashed: file.trashed ?? undefined,
    };
}

/**
 * Dysk Google dla zlecen podpisu. Autoryzacja jak w eksporcie pism (ToolsGapi: wspolny
 * REFRESH_TOKEN serwera) - trasy programu nie maja sesji, wiec nie ma tokenu uzytkownika.
 * Dostep do folderu pisma wynika z konta serwera, a to, czy dana osoba wolno podpisywac to pismo,
 * rozstrzyga zakres projektu sprawdzany na trasach sesyjnych.
 */
export default class GoogleSigningDrive implements SigningDrive {
    private async drive(): Promise<drive_v3.Drive> {
        const auth = await ToolsGapi.getBackgroundAuth();
        return google.drive({ version: 'v3', auth });
    }

    async getFile(fileId: string): Promise<DriveFileInfo | undefined> {
        const drive = await this.drive();
        try {
            const res = await drive.files.get({
                fileId,
                fields: FILE_FIELDS,
                supportsAllDrives: true,
            });
            return toInfo(res.data);
        } catch (error: any) {
            if (error?.code === 404 || error?.status === 404) return undefined;
            throw error;
        }
    }

    async listFolder(folderId: string): Promise<DriveFileInfo[]> {
        const drive = await this.drive();
        const escaped = folderId.replace(/'/g, "\\'");
        const files: DriveFileInfo[] = [];
        let pageToken: string | undefined;
        do {
            const res: { data: drive_v3.Schema$FileList } = await drive.files.list({
                q: `'${escaped}' in parents and trashed = false`,
                fields: `nextPageToken, files(${FILE_FIELDS})`,
                pageSize: 200,
                pageToken,
                supportsAllDrives: true,
                includeItemsFromAllDrives: true,
            });
            for (const file of res.data.files ?? []) files.push(toInfo(file));
            pageToken = res.data.nextPageToken ?? undefined;
        } while (pageToken);
        return files;
    }

    async downloadFile(fileId: string): Promise<Buffer> {
        const drive = await this.drive();
        const res = await drive.files.get(
            { fileId, alt: 'media', supportsAllDrives: true },
            { responseType: 'arraybuffer' }
        );
        return Buffer.from(res.data as ArrayBuffer);
    }

    async exportToPdf(fileId: string): Promise<Buffer> {
        const drive = await this.drive();
        const res = await drive.files.export(
            { fileId, mimeType: 'application/pdf' },
            { responseType: 'arraybuffer' }
        );
        return Buffer.from(res.data as ArrayBuffer);
    }

    async convertDocxToPdf(fileId: string): Promise<Buffer> {
        const bytes = await this.downloadFile(fileId);
        if (bytes.length > MAX_PDF_BYTES) throw new Error('Plik DOCX przekracza limit rozmiaru.');

        const drive = await this.drive();
        // Tworzymy kopię na prywatnym Dysku konta PS, poza folderami współdzielonymi.
        const created = await drive.files.create({
            requestBody: {
                name: 'Tymczasowa konwersja ENVI Podpis',
                mimeType: MIME_GOOGLE_DOC,
            },
            media: { mimeType: MIME_DOCX, body: Readable.from(bytes) },
            ignoreDefaultVisibility: true,
            fields: 'id',
        });
        const temporaryId = created.data.id;
        if (!temporaryId) throw new Error('Dysk Google nie zwrócił identyfikatora kopii do konwersji.');
        try {
            return await this.exportToPdf(temporaryId);
        } finally {
            try {
                await this.trashFile(temporaryId);
            } catch (error) {
                console.error('[Signing] Nie udało się przenieść kopii do kosza:', temporaryId);
                throw error;
            }
        }
    }

    async uploadPdf(params: {
        name: string;
        parentFolderId: string;
        bytes: Buffer;
    }): Promise<{ id: string }> {
        const drive = await this.drive();
        const created = await drive.files.create({
            requestBody: {
                name: params.name,
                parents: [params.parentFolderId],
                mimeType: 'application/pdf',
            },
            media: {
                mimeType: 'application/pdf',
                body: Readable.from(params.bytes),
            },
            fields: 'id',
            supportsAllDrives: true,
        });
        if (!created.data.id)
            throw new Error('Dysk Google nie zwrócił identyfikatora pliku.');
        return { id: created.data.id };
    }

    async createFolder(parentId: string, name: string): Promise<string> {
        const drive = await this.drive();
        const created = await drive.files.create({
            requestBody: { name, parents: [parentId], mimeType: MIME_GOOGLE_FOLDER },
            supportsAllDrives: true,
            fields: 'id',
        });
        if (!created.data.id) throw new Error('Dysk Google nie zwrócił identyfikatora folderu.');
        return created.data.id;
    }

    async moveFile(fileId: string, fromParentId: string, toParentId: string): Promise<void> {
        const drive = await this.drive();
        const result = await drive.files.update({
            fileId,
            addParents: toParentId,
            removeParents: fromParentId,
            supportsAllDrives: true,
            fields: 'parents',
        });
        const parents = result.data.parents;
        if (!parents?.includes(toParentId) || parents.includes(fromParentId))
            throw new Error('Dysk Google nie potwierdził zmiany folderu pliku.');
    }

    async trashFile(fileId: string): Promise<void> {
        const drive = await this.drive();
        const result = await drive.files.update({
            fileId,
            requestBody: { trashed: true },
            supportsAllDrives: true,
            fields: 'trashed',
        });
        if (result.data.trashed !== true) throw new Error('Dysk Google nie potwierdził przeniesienia do kosza.');
    }
}
