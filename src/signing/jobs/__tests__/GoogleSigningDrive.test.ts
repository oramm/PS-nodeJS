import { google } from 'googleapis';
import GoogleSigningDrive from '../GoogleSigningDrive';
import { MIME_DOCX, MIME_GOOGLE_DOC, MIME_GOOGLE_FOLDER, MIME_PDF } from '../SigningJobsConfig';

jest.mock('googleapis', () => ({ google: { drive: jest.fn() } }));
jest.mock('../../../setup/Sessions/ToolsGapi', () => ({
    __esModule: true,
    default: { getBackgroundAuth: jest.fn() },
}));

describe('konwersja Word do PDF dla ENVI Podpis', () => {
    const adapter = new GoogleSigningDrive();
    const docx = Buffer.from('Zawartość źródłowa');
    const pdf = Buffer.from('%PDF-1.7');
    const files = {
        get: jest.fn(),
        create: jest.fn(),
        export: jest.fn(),
        update: jest.fn(),
    };

    beforeEach(() => {
        jest.clearAllMocks();
        (google.drive as jest.Mock).mockReturnValue({ files });
        files.get.mockResolvedValue({ data: docx });
        files.create.mockResolvedValue({ data: { id: 'temporary-google-doc' } });
        files.export.mockResolvedValue({ data: pdf });
        files.update.mockResolvedValue({ data: { trashed: true } });
    });

    it('importuje prywatną kopię DOCX, eksportuje PDF i usuwa kopię do kosza', async () => {
        await expect(adapter.convertDocxToPdf('original-docx')).resolves.toEqual(pdf);
        expect(files.get).toHaveBeenCalledWith(
            { fileId: 'original-docx', alt: 'media', supportsAllDrives: true },
            { responseType: 'arraybuffer' }
        );
        const upload = files.create.mock.calls[0][0];
        expect(upload).toMatchObject({
            requestBody: { mimeType: MIME_GOOGLE_DOC },
            media: { mimeType: MIME_DOCX },
            ignoreDefaultVisibility: true,
        });
        expect(upload.requestBody).not.toHaveProperty('parents');
        expect(upload.requestBody.name).not.toContain('original-docx');
        const chunks: Buffer[] = [];
        for await (const chunk of upload.media.body) chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(docx);
        expect(files.export).toHaveBeenCalledWith(
            { fileId: 'temporary-google-doc', mimeType: MIME_PDF },
            { responseType: 'arraybuffer' }
        );
        expect(files.update).toHaveBeenCalledWith(expect.objectContaining({
            fileId: 'temporary-google-doc', requestBody: { trashed: true },
        }));
    });

    it('usuwa kopię tymczasową także gdy eksport się nie powiódł', async () => {
        files.export.mockRejectedValueOnce(new Error('eksport nieudany'));
        await expect(adapter.convertDocxToPdf('original-docx')).rejects.toThrow('eksport nieudany');
        expect(files.update).toHaveBeenCalledWith(expect.objectContaining({
            fileId: 'temporary-google-doc', requestBody: { trashed: true },
        }));
    });

    it('tworzy podfolder i przenosi plik przez zmianę rodzica na dysku współdzielonym', async () => {
        files.create.mockResolvedValueOnce({ data: { id: 'archive' } });
        files.update.mockResolvedValueOnce({ data: { parents: ['archive'] } });

        await expect(adapter.createFolder('offer', 'Przed podpisem')).resolves.toBe('archive');
        await adapter.moveFile('source', 'offer', 'archive');

        expect(files.create).toHaveBeenCalledWith({
            requestBody: { name: 'Przed podpisem', parents: ['offer'], mimeType: MIME_GOOGLE_FOLDER },
            supportsAllDrives: true,
            fields: 'id',
        });
        expect(files.update).toHaveBeenCalledWith({
            fileId: 'source', addParents: 'archive', removeParents: 'offer',
            supportsAllDrives: true, fields: 'parents',
        });
    });
});
