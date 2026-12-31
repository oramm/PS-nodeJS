import { google } from 'googleapis';
import { openComments } from '../letterComments';

jest.mock('googleapis', () => ({ google: { drive: jest.fn() } }));
jest.mock('../../../setup/Sessions/ToolsGapi', () => ({
    __esModule: true,
    default: { getBackgroundAuth: async () => ({}) },
}));

test('czyta wszystkie strony, pomija zamknięte i usunięte, zostawia odpowiedzi z treścią', async () => {
    const list = jest
        .fn()
        .mockResolvedValueOnce({
            data: {
                nextPageToken: 'n',
                comments: [
                    {
                        content: 'Popraw datę',
                        createdTime: '2026-01-02T10:00:00Z',
                        author: { displayName: 'Jan' },
                        quotedFileContent: { value: '1 maja' },
                        replies: [
                            {
                                content: 'Zrobione',
                                author: { displayName: 'Ewa' },
                            },
                            { content: 'x', deleted: true },
                            { createdTime: '2026-01-02T11:00:00Z' },
                        ],
                    },
                    { content: 'Zamknięty', resolved: true },
                    { deleted: true },
                ],
            },
        })
        .mockResolvedValueOnce({ data: { comments: [{ content: 'Drugi' }] } });
    (google.drive as jest.Mock).mockReturnValue({ comments: { list } });
    expect(await openComments('doc')).toEqual([
        {
            author: 'Jan',
            content: 'Popraw datę',
            createdAt: '2026-01-02T10:00:00Z',
            quoted: '1 maja',
            replies: [{ author: 'Ewa', content: 'Zrobione', createdAt: null }],
        },
        {
            author: '',
            content: 'Drugi',
            createdAt: null,
            quoted: null,
            replies: [],
        },
    ]);
    expect(list.mock.calls[1][0]).toMatchObject({
        fileId: 'doc',
        pageToken: 'n',
    });
});
