jest.mock('../../setup/Sessions/ToolsGapi', () => ({ __esModule: true, default: { getBackgroundAuth: jest.fn() } }));
jest.mock('../../tools/ToolsGd', () => ({ __esModule: true, default: {
    getFolderInventory: jest.fn(), getFileOrFolderMetaDataById: jest.fn(), updateFile: jest.fn(),
    moveFileOrFolder: jest.fn(), createGdFolderUrl: (id: string) => `https://drive.google.com/drive/folders/${id}`,
} }));
jest.mock('../../tools/ToolsMail', () => ({ __esModule: true, default: { sendServerErrorReport: jest.fn() } }));
jest.mock('../FolderGuardRepository', () => ({ __esModule: true, default: {
    findFolders: jest.fn(), findAncestorIds: jest.fn(), updateReportState: jest.fn(),
} }));
jest.mock('../../bugEvents/BugEventRepository', () => ({ __esModule: true, default: jest.fn() }));

import { createHash } from 'crypto';
import type { drive_v3 } from 'googleapis';
import BugEventRepository from '../../bugEvents/BugEventRepository';
import ToolsGapi from '../../setup/Sessions/ToolsGapi';
import ToolsGd from '../../tools/ToolsGd';
import ToolsMail from '../../tools/ToolsMail';
import { runFolderGuard } from '../FolderGuard';
import FolderGuardRepository, { GuardFolder } from '../FolderGuardRepository';

const auth = {};
const target: GuardFolder = {
    kind: 'contract', id: 1, folderId: 'contract', parentFolderId: 'project',
    contract: 'ENVI.01 Testowy kontrakt',
};
const metadata = (id: string, parents: string[] = [], extra: Partial<drive_v3.Schema$File> = {}): drive_v3.Schema$File => ({
    id, name: id, parents, mimeType: 'application/vnd.google-apps.folder',
    trashed: false, explicitlyTrashed: false, driveId: 'drive', ...extra,
});
let files: Map<string, drive_v3.Schema$File>;
let report: any;
const saveOccurrence = jest.fn();
const markStatus = jest.fn();
const find = jest.fn();

beforeEach(() => {
    jest.resetAllMocks();
    report = undefined;
    files = new Map([
        ['workspace', metadata('workspace')],
        ['project', metadata('project', ['workspace'])],
        ['contract', metadata('contract', ['project'])],
    ]);
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([target]);
    (FolderGuardRepository.findAncestorIds as jest.Mock).mockResolvedValue(['project']);
    (ToolsGapi.getBackgroundAuth as jest.Mock).mockResolvedValue(auth);
    // Zwracamy kopie, żeby przywrócenie zmieniało stan Dysku, a nie stary spis.
    (ToolsGd.getFolderInventory as jest.Mock).mockImplementation(async (_auth, driveId?: string) =>
        new Map([...files].filter(([, file]) => !driveId || file.driveId === driveId)
            .map(([id, file]) => [id, { ...file }])));
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockImplementation(async (_auth, id) => {
        if (!files.has(id)) throw Object.assign(new Error('Not found'), { code: 404 });
        return { ...files.get(id) };
    });
    (ToolsGd.updateFile as jest.Mock).mockImplementation(async (_auth, body) => {
        const restored = body.id;
        files.set(restored, { ...files.get(restored), trashed: false, explicitlyTrashed: false });
    });
    find.mockImplementation(async () => report ? [report] : []);
    saveOccurrence.mockImplementation(async (payload) => {
        report = { ...payload, id: 1 };
        return 1;
    });
    (BugEventRepository as unknown as jest.Mock).mockImplementation(() => ({ find, saveOccurrence, markStatus }));
    (FolderGuardRepository.updateReportState as jest.Mock).mockImplementation(async (_fingerprint, states) => {
        report.requestContext.folderGuardStates = states;
    });
});

function trash(id: string, explicitlyTrashed = true) {
    files.set(id, { ...files.get(id), trashed: true, explicitlyTrashed });
}

it('przywraca jawnie wyrzucony folder i wysyła jeden czytelny raport', async () => {
    trash('contract');
    const result = await runFolderGuard(false);
    expect(ToolsGd.updateFile).toHaveBeenCalledTimes(1);
    expect(ToolsGd.updateFile).toHaveBeenCalledWith(auth, { id: 'contract', trashed: false });
    expect(result.counts).toEqual({ restored: 1 });
    expect(saveOccurrence).toHaveBeenCalledTimes(1);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledWith(expect.stringContaining('ENVI.01 Testowy kontrakt'));
    expect(report.message).toContain('https://drive.google.com/drive/folders/contract');
});

it('przy koszu dziedziczonym przywraca znany projekt, bez zapisu dziecka', async () => {
    trash('contract', false);
    trash('project');
    await runFolderGuard(false);
    expect(ToolsGd.updateFile).toHaveBeenCalledTimes(1);
    expect(ToolsGd.updateFile).toHaveBeenCalledWith(auth, { id: 'project', trashed: false });
});

it('obcy jawnie wyrzucony przodek zostaje w koszu, nawet przy jawnie wyrzuconym dziecku', async () => {
    files.set('foreign', metadata('foreign', [], { trashed: true, explicitlyTrashed: true }));
    files.set('project', metadata('project', ['foreign'], { trashed: true }));
    trash('contract');
    const result = await runFolderGuard(false);
    expect(result.counts.foreign_trash).toBe(1);
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
    expect(report.message).toContain('/foreign');
});

it('obcy przodek przy koszu dziedziczonym jest tylko zgłoszony', async () => {
    files.set('contract', metadata('contract', ['foreign'], { trashed: true }));
    files.set('foreign', metadata('foreign', [], { trashed: true, explicitlyTrashed: true }));
    const result = await runFolderGuard(false);
    expect(result.counts.foreign_trash).toBe(1);
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it('przywraca dwa znane jawnie usunięte poziomy od góry, raz na folder', async () => {
    trash('project');
    trash('contract');
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([target,
        { ...target, kind: 'milestone', id: 2, folderId: 'milestone', parentFolderId: 'contract' }]);
    files.set('milestone', metadata('milestone', ['contract'], { trashed: true }));
    await runFolderGuard(false);
    expect((ToolsGd.updateFile as jest.Mock).mock.calls.map((call) => call[1].id)).toEqual(['project', 'contract']);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
});

it('przeniesienie na inny dysk jest zgłaszane bez próby przeniesienia', async () => {
    files.set('contract', metadata('contract', ['elsewhere'], { driveId: 'other-drive' }));
    const result = await runFolderGuard(false);
    expect(result.counts).toEqual({ moved: 1 });
    expect(ToolsGd.moveFileOrFolder).not.toHaveBeenCalled();
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(report.message).toContain('/elsewhere');
    expect(report.message).toContain('other-drive');
});

it('poprawny folder nie powoduje zapisów ani zgłoszeń ani osobnego GET', async () => {
    const result = await runFolderGuard(false);
    expect(result.findings).toEqual([]);
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(ToolsGd.getFileOrFolderMetaDataById).not.toHaveBeenCalled();
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(FolderGuardRepository.updateReportState).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
});

it.each([403, 404])('nieosiągalny folder (%s) jest zgłaszany raz w kolejnych przebiegach', async (code) => {
    files.delete('contract');
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockRejectedValue({ code });
    await runFolderGuard(false);
    await runFolderGuard(false);
    expect(find).toHaveBeenCalledTimes(2);
    expect(saveOccurrence).toHaveBeenCalledTimes(1);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(report.message).toContain('[unreachable]');
});

it('nowy problem nie wciąga ponownie historycznych braków do raportu', async () => {
    files.delete('contract');
    await runFolderGuard(false);
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        target, { ...target, id: 2, folderId: 'second', contract: 'Nowy problem' },
    ]);
    await runFolderGuard(false);
    expect(report.message).toContain('Nowy problem');
    expect(report.message).not.toContain('ENVI.01 Testowy kontrakt');
    expect(saveOccurrence).toHaveBeenCalledTimes(2);
});

it('duży raport mieści wiadomość w kolumnie TEXT i zachowuje pełną listę w kontekście i mailu', async () => {
    const targets = Array.from({ length: 250 }, (_, id) => ({
        ...target, id, folderId: `missing-${id}`, contract: `Kontrakt ${id} ${'opis '.repeat(80)}`,
    }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue(targets);
    await runFolderGuard(false);
    expect(Buffer.byteLength(report.message, 'utf8')).toBeLessThan(60_000);
    expect(report.requestContext.findings).toHaveLength(250);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
    expect((ToolsMail.sendServerErrorReport as jest.Mock).mock.calls[0][0]).toContain('/missing-249');
});

it('nowe ustalenia otwierają wcześniej zamknięte zbiorcze zgłoszenie', async () => {
    files.delete('contract');
    await runFolderGuard(false);
    report.status = 'ignored';
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        target, { ...target, id: 2, folderId: 'second' },
    ]);
    await runFolderGuard(false);
    expect(markStatus).toHaveBeenCalledWith(1, 'new');
});

it('limit API 403 przerywa kontrolę, zamiast zgłaszać brak dostępu', async () => {
    files.delete('contract');
    const error = { response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } };
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockRejectedValue(error);
    await expect(runFolderGuard(false)).rejects.toEqual(error);
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
});

it('po usunięciu problemu jego ponowne wystąpienie jest zgłaszane', async () => {
    files.delete('contract');
    await runFolderGuard(false);
    files.set('contract', metadata('contract', ['project']));
    await runFolderGuard(false);
    expect(FolderGuardRepository.updateReportState).toHaveBeenCalledTimes(1);
    files.delete('contract');
    await runFolderGuard(false);
    expect(saveOccurrence).toHaveBeenCalledTimes(2);
});

it('odmowa przywrócenia jest zgłoszona, drugi folder dalej przywracany', async () => {
    trash('contract');
    files.set('second', metadata('second', ['project'], { trashed: true, explicitlyTrashed: true }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([target, { ...target, id: 2, folderId: 'second' }]);
    (ToolsGd.updateFile as jest.Mock).mockRejectedValueOnce(new Error('Brak uprawnień'));
    const result = await runFolderGuard(false);
    expect(result.counts).toEqual({ restore_failed: 1, restored: 1 });
    expect(ToolsGd.updateFile).toHaveBeenCalledTimes(2);
    expect(ToolsMail.sendServerErrorReport).toHaveBeenCalledTimes(1);
});

it('tryb na sucho czyta, wypisuje plan i nie zapisuje do Dysku, bazy ani poczty', async () => {
    trash('contract');
    const result = await runFolderGuard(true);
    expect(result.counts).toEqual({ would_restore: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(ToolsGd.moveFileOrFolder).not.toHaveBeenCalled();
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(FolderGuardRepository.updateReportState).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
    expect(files.get('contract')?.trashed).toBe(true);
});

it('respektuje folder typu sprawy oraz podsprawę pod rodzicem', async () => {
    files.set('type', metadata('type', ['contract'], { name: '01 Korespondencja' }));
    files.set('case', metadata('case', ['type']));
    files.set('subcase', metadata('subcase', ['case']));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        { ...target, kind: 'case', id: 2, folderId: 'case', parentFolderId: 'contract', typeFolderName: '01 Korespondencja' },
        { ...target, kind: 'case', id: 3, folderId: 'subcase', parentFolderId: 'case' },
    ]);
    expect((await runFolderGuard(false)).findings).toEqual([]);
    files.set('case', metadata('case', ['wrong']));
    expect((await runFolderGuard(false)).counts).toEqual({ moved: 1 });
});

it('nie przywraca folderu typu sprawy, którego ID nie ma w bazie PS', async () => {
    files.set('type', metadata('type', ['contract'], { name: '01 Test', trashed: true, explicitlyTrashed: true }));
    files.set('case', metadata('case', ['type'], { trashed: true }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        { ...target, kind: 'case', folderId: 'case', parentFolderId: 'contract', typeFolderName: '01 Test' },
    ]);
    expect((await runFolderGuard(false)).counts).toEqual({ foreign_trash: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it('używa zapisanego rodzica typu sprawy mimo zmiany nazwy i przywraca go jako znanego przodka', async () => {
    files.set('type', metadata('type', ['contract'], { name: 'Zmieniona nazwa', trashed: true, explicitlyTrashed: true }));
    files.set('case', metadata('case', ['type'], { trashed: true }));
    (FolderGuardRepository.findAncestorIds as jest.Mock).mockResolvedValue(['project', 'type']);
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        { ...target, kind: 'case', folderId: 'case', parentFolderId: 'type' },
    ]);
    expect((await runFolderGuard(false)).counts).toEqual({ restored: 1 });
    expect(ToolsGd.updateFile).toHaveBeenCalledTimes(1);
    expect(ToolsGd.updateFile).toHaveBeenCalledWith(auth, { id: 'type', trashed: false });
});

it('urwany łańcuch na dziedziczonym koszu blokuje zapis nawet jawnie usuniętego dziecka', async () => {
    trash('contract');
    files.set('project', metadata('project', [], { trashed: true, explicitlyTrashed: false }));
    expect((await runFolderGuard(false)).counts).toEqual({ foreign_trash: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(report.message).toContain('Niepełny łańcuch');
});

it('brak potwierdzenia po zapisie nie jest raportowany jako przywrócenie', async () => {
    trash('contract');
    (ToolsGd.updateFile as jest.Mock).mockResolvedValue({});
    expect((await runFolderGuard(false)).counts).toEqual({ restore_failed: 1 });
    expect(report.message).toContain('Google nie potwierdził');
});

it('niepełny spis przerywa kontrolę bez raportów i przywracania', async () => {
    (ToolsGd.getFolderInventory as jest.Mock).mockRejectedValue(new Error('Niepełny spis'));
    await expect(runFolderGuard(false)).rejects.toThrow('Niepełny spis');
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
});

it.each([500, 429])('błąd infrastruktury %s nie udaje nieosiągalnych folderów', async (code) => {
    files.delete('contract');
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockRejectedValue({ code });
    await expect(runFolderGuard(false)).rejects.toEqual({ code });
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
});

it('odmawia zapisu, gdy w czasie kontroli zmienił się rodzic', async () => {
    trash('contract');
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockResolvedValue(metadata('contract', ['new'], { trashed: true, explicitlyTrashed: true }));
    expect((await runFolderGuard(false)).counts).toEqual({ restore_failed: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it('nie przywraca dokumentu wskazanego omyłkowo jako folder', async () => {
    files.set('contract', metadata('contract', ['project'], { mimeType: 'text/plain', trashed: true, explicitlyTrashed: true }));
    expect((await runFolderGuard(false)).counts).toEqual({ unreachable: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it.each([true, false])('zawężenie pomija inne dyski i ID spoza spisu bez GET (dryRun=%s)', async (dryRun) => {
    files.set('outside', metadata('outside', ['other-root'], {
        driveId: 'other-drive', trashed: true, explicitlyTrashed: true,
    }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        target, { ...target, id: 2, folderId: 'outside' }, { ...target, id: 3, folderId: 'missing' },
    ]);
    const result = await runFolderGuard(dryRun, 'drive');
    expect(ToolsGd.getFolderInventory).toHaveBeenCalledWith(auth, 'drive');
    expect(result.checked).toBe(1);
    expect(result.findings).toEqual([]);
    expect(ToolsGd.getFileOrFolderMetaDataById).not.toHaveBeenCalled();
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
    expect(saveOccurrence).not.toHaveBeenCalled();
    expect(ToolsMail.sendServerErrorReport).not.toHaveBeenCalled();
});

it('zawężenie przywraca tylko folder z wybranego dysku', async () => {
    trash('contract');
    files.set('outside', metadata('outside', ['other-root'], {
        driveId: 'other-drive', trashed: true, explicitlyTrashed: true,
    }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        target, { ...target, id: 2, folderId: 'outside' },
    ]);
    const result = await runFolderGuard(false, 'drive');
    expect(result.counts).toEqual({ restored: 1 });
    expect(ToolsGd.updateFile).toHaveBeenCalledTimes(1);
    expect(ToolsGd.updateFile).toHaveBeenCalledWith(auth, { id: 'contract', trashed: false });
    expect((ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mock.calls.map((call) => call[1]))
        .toEqual(['contract', 'contract']);
    expect(report.message).not.toContain('/outside');
    expect(files.get('outside')?.trashed).toBe(true);
});

it.each([true, false])('przodek spoza dysku blokuje cały zapis bez GET (trashed=%s)', async (trashed) => {
    trash('contract');
    files.set('project', metadata('project', ['other-root'], { driveId: 'other-drive', trashed, explicitlyTrashed: trashed }));
    const result = await runFolderGuard(false, 'drive');
    expect(result.counts).toEqual({ foreign_trash: 1 });
    expect(ToolsGd.getFileOrFolderMetaDataById).not.toHaveBeenCalled();
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it('korzeń wybranego dysku kończy łańcuch bez GET spoza spisu', async () => {
    files.set('contract', metadata('contract', ['drive'], { trashed: true, explicitlyTrashed: true }));
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([{ ...target, parentFolderId: 'drive' }]);
    expect((await runFolderGuard(false, 'drive')).counts).toEqual({ restored: 1 });
    expect((ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mock.calls.map((call) => call[1]))
        .toEqual(['contract', 'contract']);
    expect(ToolsGd.updateFile).toHaveBeenCalledWith(auth, { id: 'contract', trashed: false });
});

it('zmiana dysku po spisie blokuje zapis nawet bez zmiany rodzica', async () => {
    trash('contract');
    (ToolsGd.getFileOrFolderMetaDataById as jest.Mock).mockResolvedValue(
        metadata('contract', ['project'], { driveId: 'other-drive', trashed: true, explicitlyTrashed: true }),
    );
    expect((await runFolderGuard(false, 'drive')).counts).toEqual({ restore_failed: 1 });
    expect(ToolsGd.updateFile).not.toHaveBeenCalled();
});

it('odciski dysków są osobne i zawężenie nie zmienia deduplikacji pełnego przebiegu', async () => {
    const reports = new Map<string, any>();
    find.mockImplementation(async ({ fingerprint }) => reports.has(fingerprint) ? [reports.get(fingerprint)] : []);
    saveOccurrence.mockImplementation(async (payload) => {
        reports.set(payload.fingerprint, { ...payload, id: reports.size + 1 });
    });
    (FolderGuardRepository.updateReportState as jest.Mock).mockImplementation(async (fingerprint, states) => {
        reports.get(fingerprint).requestContext.folderGuardStates = states;
    });
    (FolderGuardRepository.findFolders as jest.Mock).mockResolvedValue([
        target, { ...target, id: 2, folderId: 'missing' },
    ]);
    files.set('contract', metadata('contract', ['workspace']));
    await runFolderGuard(false);
    const fullFingerprint = find.mock.calls[0][0].fingerprint;
    expect(fullFingerprint).toBe(createHash('sha256').update(`ps-folder-guard:${process.env.NODE_ENV}`).digest('hex'));
    const fullStates = { ...reports.get(fullFingerprint).requestContext.folderGuardStates };
    await runFolderGuard(false, 'drive');
    const scopedFingerprint = find.mock.calls[1][0].fingerprint;
    await runFolderGuard(false, 'other-drive');
    expect(new Set(find.mock.calls.map(([params]) => params.fingerprint)).size).toBe(3);
    files.set('contract', metadata('contract', ['project']));
    await runFolderGuard(false, 'drive');
    expect(FolderGuardRepository.updateReportState).toHaveBeenCalledWith(scopedFingerprint, {});
    expect(reports.get(fullFingerprint).requestContext.folderGuardStates).toEqual(fullStates);
    files.set('contract', metadata('contract', ['workspace']));
    expect((await runFolderGuard(false)).newFindings).toBe(0);
    expect(saveOccurrence).toHaveBeenCalledTimes(2);
});
