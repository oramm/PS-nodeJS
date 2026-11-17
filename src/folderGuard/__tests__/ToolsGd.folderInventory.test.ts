jest.mock('googleapis', () => ({ google: { drive: jest.fn() } }));
import { google } from 'googleapis';
import ToolsGd from '../../tools/ToolsGd';

const auth = {} as any;

it('pobiera wszystkie strony dysków i folderów, również kosz, bez GET per folder', async () => {
    const listDrives = jest.fn()
        .mockResolvedValueOnce({ data: { drives: [{ id: 'drive1' }], nextPageToken: 'drives2' } })
        .mockResolvedValueOnce({ data: { drives: [{ id: 'drive2' }] } });
    const list = jest.fn()
        .mockResolvedValueOnce({ data: { files: [{ id: 'personal' }] } })
        .mockResolvedValueOnce({ data: { files: [{ id: 'trash', trashed: true }], nextPageToken: 'folders2' } })
        .mockResolvedValueOnce({ data: { files: [{ id: 'child', parents: ['trash'] }] } })
        .mockResolvedValueOnce({ data: { files: [{ id: 'moved' }] } });
    const get = jest.fn();
    (google.drive as jest.Mock).mockReturnValue({ drives: { list: listDrives }, files: { list, get } });
    const inventory = await ToolsGd.getFolderInventory(auth);
    expect([...inventory.keys()]).toEqual(['personal', 'trash', 'child', 'moved']);
    expect(listDrives.mock.calls[1][0].pageToken).toBe('drives2');
    expect(list.mock.calls[2][0]).toMatchObject({ corpora: 'drive', driveId: 'drive1', pageToken: 'folders2', pageSize: 1000 });
    expect(list.mock.calls[3][0].driveId).toBe('drive2');
    for (const [params] of list.mock.calls) {
        expect(params.q).not.toContain('trashed');
        expect(params.fields).toContain('explicitlyTrashed');
        expect(params.supportsAllDrives).toBe(true);
    }
    expect(get).not.toHaveBeenCalled();
});

it('odrzuca incompleteSearch zamiast traktować niepełny wynik jako braki', async () => {
    (google.drive as jest.Mock).mockReturnValue({
        drives: { list: jest.fn().mockResolvedValue({ data: { drives: [] } }) },
        files: { list: jest.fn().mockResolvedValue({ data: { incompleteSearch: true } }) },
    });
    await expect(ToolsGd.getFolderInventory(auth)).rejects.toThrow('Niepełny spis');
});

it('z drive-id pobiera tylko strony wskazanego dysku, bez spisu dysków i GET', async () => {
    const listDrives = jest.fn();
    const list = jest.fn()
        .mockResolvedValueOnce({ data: { files: [{ id: 'trash', driveId: 'test-drive', trashed: true }], nextPageToken: 'next' } })
        .mockResolvedValueOnce({ data: { files: [{ id: 'child', driveId: 'test-drive' }] } });
    const get = jest.fn();
    (google.drive as jest.Mock).mockReturnValue({ drives: { list: listDrives }, files: { list, get } });
    const inventory = await ToolsGd.getFolderInventory(auth, 'test-drive');
    expect([...inventory.keys()]).toEqual(['trash', 'child']);
    expect(list).toHaveBeenCalledTimes(2);
    for (const [params] of list.mock.calls) {
        expect(params).toMatchObject({ corpora: 'drive', driveId: 'test-drive', supportsAllDrives: true, includeItemsFromAllDrives: true });
        expect(params.q).toBe("mimeType = 'application/vnd.google-apps.folder'");
    }
    expect(list.mock.calls[1][0].pageToken).toBe('next');
    expect(listDrives).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
});
