import { drive_v3, google } from 'googleapis';
import ToolsGapi from '../../setup/Sessions/ToolsGapi';

type Note = { author: string; content: string; createdAt: string | null };
export type OpenComment = Note & { quoted: string | null; replies: Note[] };

const note = (c: drive_v3.Schema$Comment | drive_v3.Schema$Reply): Note => ({
    author: c.author?.displayName ?? '',
    content: c.content ?? '',
    createdAt: c.createdTime ?? null,
});

/** Otwarte komentarze pliku na Dysku. Błąd idzie dalej: „nie sprawdzono” to nie to samo co „nie ma”. */
export async function openComments(fileId: string): Promise<OpenComment[]> {
    const drive = google.drive({
        version: 'v3',
        auth: await ToolsGapi.getBackgroundAuth(),
    });
    const result: OpenComment[] = [];
    let pageToken: string | undefined;
    do {
        const { data }: { data: drive_v3.Schema$CommentList } =
            await drive.comments.list({
                fileId,
                pageSize: 100,
                pageToken,
                fields: 'nextPageToken,comments(content,createdTime,resolved,deleted,author(displayName),quotedFileContent(value),replies(content,createdTime,deleted,author(displayName)))',
            });
        for (const c of data.comments ?? []) {
            if (c.resolved || c.deleted) continue;
            // Odpowiedź bez treści to samo zamknięcie albo ponowne otwarcie wątku.
            result.push({
                ...note(c),
                quoted: c.quotedFileContent?.value ?? null,
                replies: (c.replies ?? [])
                    .filter((r) => !r.deleted && r.content)
                    .map(note),
            });
        }
        pageToken = data.nextPageToken ?? undefined;
    } while (pageToken);
    return result;
}
