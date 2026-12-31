import { SystemRoleName } from '../../../types/sessionTypes';
import LetterFilesController, {
    MAX_PREVIEW_BYTES,
} from '../LetterFilesController';

jest.mock('../../../tools/ToolsDb');
const PDF = 'application/pdf',
    DOC = 'application/vnd.google-apps.document',
    FOLDER = 'application/vnd.google-apps.folder';
const pdf = Buffer.from('%PDF-1.7');
const user = (systemRoleName = SystemRoleName.ENVI_EMPLOYEE) =>
    ({ enviId: 1, systemRoleName }) as any;
const folders: Record<string, any[]> = {
    root: [
        { id: 'doc', name: 'Pismo', mimeType: DOC },
        { id: 'map', name: 'Mapa.pdf', mimeType: PDF, size: 8 },
        { id: 'signed', name: 'Pismo_pdp.pdf', mimeType: PDF, size: 8 },
        { id: 'sub', name: 'Załączniki', mimeType: FOLDER },
    ],
    sub: [
        { id: 'zip', name: 'Dane.zip', mimeType: 'application/zip', size: 8 },
        {
            id: 'big',
            name: 'Skan.pdf',
            mimeType: PDF,
            size: MAX_PREVIEW_BYTES + 1,
        },
        { id: 'fake', name: 'Fałsz.pdf', mimeType: PDF, size: 8 },
        { id: 'root', name: 'pętla', mimeType: FOLDER },
    ],
};
const make = (
    letter: any = { id: 7, isOur: 1, document: 'doc', folder: 'root' },
) => {
    const drive = {
        listFolder: jest.fn(async (id: string) => folders[id]),
        getFile: jest.fn(async (id: string) =>
            id === 'doc'
                ? folders.root[0]
                : id === 'single'
                  ? { id, name: 'Skan.pdf', mimeType: PDF, size: 8 }
                  : undefined,
        ),
        downloadFile: jest.fn(async (id: string) =>
            id === 'fake' ? Buffer.from('<html>') : pdf,
        ),
        exportToPdf: jest.fn(async () => pdf),
    };
    const repository = { letter: jest.fn(async () => letter) };
    const signatures = {
        listSignaturesByLetterIds: async () => [
            {
                signedGdFileId: 'signed',
                sourceType: 'LETTER',
                certSubjectCn: 'Jan Testowy',
                signedAt: new Date(0),
            },
        ],
    };
    const comments = jest.fn(async () => [
        {
            author: 'Jan',
            content: 'Popraw',
            createdAt: null,
            quoted: null,
            replies: [],
        },
    ]);
    return {
        controller: new LetterFilesController(
            repository as any,
            drive as any,
            signatures as any,
            comments as any,
        ),
        drive,
        repository,
        comments,
    };
};

test('lista zaczyna się od podpisanego pisma i obejmuje podfoldery', async () => {
    const { files } = await make().controller.list(user(), undefined, '7');
    expect(files.map((f) => [f.gdFileId, f.folderPath, f.preview])).toEqual([
        ['signed', null, true],
        ['doc', null, true],
        ['map', null, true],
        ['zip', 'Załączniki', false],
        ['fake', 'Załączniki', true],
        ['big', 'Załączniki', false],
    ]);
    expect(files[0].signature).toMatchObject({
        isLetter: true,
        signerName: 'Jan Testowy',
    });
});
test('pismo przychodzące z jednym plikiem bez folderu ma listę i podgląd', async () => {
    const { controller, drive } = make({
        id: 8,
        isOur: 0,
        document: 'single',
        folder: null,
    });
    expect((await controller.list(user(), undefined, 8)).files).toMatchObject([
        { gdFileId: 'single', isDocument: true, preview: true },
    ]);
    expect(
        await controller.content(user(), undefined, 8, 'single'),
    ).toMatchObject({ contentType: PDF, bytes: pdf });
    expect(drive.listFolder).not.toHaveBeenCalled();
});
test('Dokument Google wychodzi jako PDF, obcy plik i niezgodna treść nie wychodzą', async () => {
    const { controller, drive } = make();
    expect(await controller.content(user(), undefined, 7, 'doc')).toMatchObject(
        { name: 'Pismo.pdf', contentType: PDF },
    );
    await expect(
        controller.content(user(), undefined, 7, 'cudzy'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
        controller.content(user(), undefined, 7, 'zip'),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
        controller.content(user(), undefined, 7, 'fake'),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
        controller.content(user(), undefined, 7, 'big'),
    ).rejects.toMatchObject({ status: 413 });
    drive.exportToPdf.mockRejectedValueOnce(
        new Error('exportSizeLimitExceeded'),
    );
    await expect(
        controller.content(user(), undefined, 7, 'doc'),
    ).rejects.toMatchObject({ status: 422 });
});
test('role: klient nie dostaje plików, współpracownik nie dostaje komentarzy, niewidoczne pismo to 404', async () => {
    const { controller, repository, comments } = make();
    for (const role of [
        SystemRoleName.CLIENT,
        SystemRoleName.CONTRACT_WORKER,
        SystemRoleName.EXTERNAL_USER,
    ])
        await expect(
            controller.list(user(role), undefined, 7),
        ).rejects.toMatchObject({ status: 403 });
    const scope = { projectOurIds: ['TST.01'] };
    await controller.list(user(SystemRoleName.ENVI_COOPERATOR), scope, 7);
    expect(repository.letter).toHaveBeenLastCalledWith(
        7,
        expect.anything(),
        scope,
    );
    await expect(
        controller.comments(user(SystemRoleName.ENVI_COOPERATOR), scope, 7),
    ).rejects.toMatchObject({ status: 403 });
    expect(comments).not.toHaveBeenCalled();
    repository.letter.mockResolvedValue(undefined);
    await expect(
        controller.content(user(), undefined, 7, 'doc'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
        controller.list(user(), undefined, '7 OR 1'),
    ).rejects.toMatchObject({ status: 404 });
});
test('komentarze tylko naszego pisma, a błąd Google nie udaje pustej listy', async () => {
    const { controller, comments, drive } = make();
    expect(
        (await controller.comments(user(), undefined, 7)).comments,
    ).toHaveLength(1);
    // 401 z Google nie może wyglądać jak wygasła sesja w PS.
    comments.mockRejectedValueOnce(
        Object.assign(new Error('Invalid Credentials'), { status: 401 }),
    );
    await expect(
        controller.comments(user(), undefined, 7),
    ).rejects.toMatchObject({ status: 502 });
    drive.listFolder.mockRejectedValueOnce(
        Object.assign(new Error('Invalid Credentials'), { status: 401 }),
    );
    await expect(controller.list(user(), undefined, 7)).rejects.toMatchObject({
        status: 502,
    });
    expect(
        (
            await make({
                id: 8,
                isOur: 0,
                document: 'single',
                folder: null,
            }).controller.comments(user(), undefined, 8)
        ).comments,
    ).toEqual([]);
});
