import ToolsDb from '../../tools/ToolsDb';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import { letterListAccess } from '../letterListAccess';

export type LetterRef = {
    id: number;
    isOur: number;
    document: string | null;
    folder: string | null;
};

export default class LetterFilesRepository {
    /** Pismo tylko wtedy, gdy osoba widzi je na liście pism. */
    async letter(
        id: number,
        user: UserData,
        scope?: ProjectScope,
    ): Promise<LetterRef | undefined> {
        const access = letterListAccess(user, scope, 'CONTRACT');
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT l.Id id, l.IsOur isOur, NULLIF(TRIM(l.GdDocumentId),'') document, NULLIF(TRIM(l.GdFolderId),'') folder
             FROM Letters l WHERE l.Id=? AND EXISTS (SELECT 1 ${access.from} WHERE Letters.Id=l.Id AND ${access.where})`,
            undefined,
            [id],
        );
        return (rows as LetterRef[])[0];
    }
}
