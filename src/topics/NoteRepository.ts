import type { PoolConnection } from 'mysql2/promise';
import ToolsDb from '../tools/ToolsDb';

export type Place = { projectOurId?: string; contractId?: number; topicId?: number };
export type Note = {
    id: number; projectOurId: string; contractId: number | null; topicId: number | null;
    contractName: string | null; topicTitle: string | null;
    personId: number; personName: string; isByAgent: boolean; fromInspector: boolean; body: string; tidyState: 'PENDING' | 'TIDIED' | 'KEPT';
    version: number; createdAt: string; updatedAt: string; photoIds: number[];
};

const q = async (sql: string, params: unknown[] = [], conn?: PoolConnection) =>
    (await ToolsDb.getQueryCallbackAsync(sql, conn, params as any[])) as any;
const stamp = (column: string) => `DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%sZ')`;
const FROM = `FROM WorkNotes n
    LEFT JOIN Topics t ON t.Id = n.TopicId
    LEFT JOIN Contracts co ON co.Id = COALESCE(n.ContractId, t.ContractId)
    LEFT JOIN OurContractsData o ON o.Id = co.Id
    LEFT JOIN Projects pr ON pr.Id = n.ProjectId`;
const SELECT = `SELECT n.Id AS id, COALESCE(pr.OurId, co.ProjectOurId) AS projectOurId, co.Id AS contractId, n.TopicId AS topicId,
    CONCAT_WS(' · ', COALESCE(o.OurId, co.Number), COALESCE(NULLIF(co.Alias, ''), co.Name)) AS contractName, t.Title AS topicTitle,
    n.PersonId AS personId, CONCAT(p.Name, ' ', p.Surname) AS personName, n.IsByAgent AS isByAgent, n.FromInspector AS fromInspector, n.Body AS body,
    n.TidyState AS tidyState, n.Version AS version, ${stamp('n.CreatedAt')} AS createdAt, ${stamp('n.UpdatedAt')} AS updatedAt,
    (SELECT GROUP_CONCAT(f.Id ORDER BY f.Id) FROM WorkNotePhotos f WHERE f.NoteId = n.Id) AS photoIds
    ${FROM} JOIN Persons p ON p.Id = n.PersonId`;
const noteRow = ({ photoIds, contractName, topicTitle, ...r }: any): Note => ({
    ...r, isByAgent: Boolean(r.isByAgent), fromInspector: Boolean(r.fromInspector), contractName: r.contractId ? ToolsDb.sqlToString(contractName) : null,
    topicTitle: r.topicId ? ToolsDb.sqlToString(topicTitle) : null, photoIds: photoIds ? String(photoIds).split(',').map(Number) : [],
});

/** Miejsce notatki jako trzy kolumny, z których dokładnie jedna jest wypełniona; null = nie ma takiego miejsca. */
async function columnsOf({ projectOurId, contractId, topicId }: Place): Promise<(number | null)[] | null> {
    if (topicId) return (await q('SELECT Id FROM Topics WHERE Id = ?', [topicId])).length ? [null, null, topicId] : null;
    if (contractId) return (await q('SELECT Id FROM Contracts WHERE Id = ?', [contractId])).length ? [null, contractId, null] : null;
    const [project] = await q('SELECT Id AS id FROM Projects WHERE OurId = ?', [projectOurId]);
    return project ? [project.id, null, null] : null;
}
function within({ projectOurId, contractId, topicId }: Place): [string, unknown[]] {
    if (topicId) return ['n.TopicId = ?', [topicId]];
    if (contractId) return ['co.Id = ?', [contractId]];
    return ['(pr.OurId = ? OR co.ProjectOurId = ?)', [projectOurId, projectOurId]];
}

export default class NoteRepository {
    static readonly columnsOf = columnsOf;

    /** Notatki miejsca i wszystkiego, co leży pod nim, od najnowszej; `inTopics` zostawia tylko te z tematów albo tylko pozostałe. */
    static async list(place: Place, limit: number, before?: number, inTopics?: boolean): Promise<{ notes: Note[]; total: number }> {
        const [scope, params] = within(place);
        const where = scope + (inTopics === undefined ? '' : ` AND n.TopicId IS ${inTopics ? 'NOT ' : ''}NULL`);
        const [notes, [{ total }]] = await Promise.all([
            q(`${SELECT} WHERE ${where}${before ? ' AND n.Id < ?' : ''} ORDER BY n.Id DESC LIMIT ?`, [...params, ...(before ? [before] : []), limit]),
            q(`SELECT COUNT(*) AS total ${FROM} WHERE ${where}`, params),
        ]);
        return { notes: notes.map(noteRow), total };
    }

    /** Notatki, które inspektor sam wysłał z telefonu, od najnowszej. */
    static async sentByInspector(personId: number, contractId: number, limit: number, before?: number): Promise<Note[]> {
        return (await q(`${SELECT} WHERE n.FromInspector = 1 AND n.PersonId = ? AND co.Id = ?${before ? ' AND n.Id < ?' : ''} ORDER BY n.Id DESC LIMIT ?`,
            [personId, contractId, ...(before ? [before] : []), limit])).map(noteRow);
    }

    static async find(id: number): Promise<Note | undefined> {
        const [row] = await q(`${SELECT} WHERE n.Id = ?`, [id]);
        return row && noteRow(row);
    }

    static async byRequest(personId: number, requestId: string): Promise<{ id: number; requestHash: string } | undefined> {
        return (await q('SELECT Id AS id, RequestHash AS requestHash FROM WorkNotes WHERE PersonId = ? AND RequestId = ?', [personId, requestId]))[0];
    }

    static insert(place: (number | null)[], note: { personId: number; isByAgent: boolean; fromInspector: boolean; body: string; requestId: string | null; requestHash: string | null }, photos: Buffer[]): Promise<number> {
        return ToolsDb.transaction<number>(async (conn) => {
            const { insertId } = await q(
                'INSERT INTO WorkNotes (ProjectId, ContractId, TopicId, PersonId, IsByAgent, FromInspector, Body, TidyState, RequestId, RequestHash) VALUES (?)',
                [[...place, note.personId, note.isByAgent ? 1 : 0, note.fromInspector ? 1 : 0, note.body, note.body ? 'PENDING' : 'KEPT', note.requestId, note.requestHash]], conn
            );
            for (const photo of photos) await q('INSERT INTO WorkNotePhotos (NoteId, Data) VALUES (?, ?)', [insertId, photo], conn);
            return insertId;
        });
    }

    /** Poprawka autora jest ostateczna: model już jej nie rusza. */
    static async update(id: number, version: number, body: string, place: (number | null)[]): Promise<boolean> {
        // Stan przed treścią: baza liczy przypisania po kolei, więc po `Body = ?` porównywałaby już nowy tekst z nim samym.
        const result = await q(
            `UPDATE WorkNotes SET TidyState = IF(TidyState = 'PENDING' AND Body = BINARY ?, 'PENDING', 'KEPT'), Body = ?, ProjectId = ?, ContractId = ?, TopicId = ?,
             Version = Version + 1, UpdatedAt = CURRENT_TIMESTAMP WHERE Id = ? AND Version = ?`,
            [body, body, ...place, id, version]
        );
        return result.affectedRows === 1;
    }

    static async remove(id: number) {
        await q('DELETE FROM WorkNotes WHERE Id = ?', [id]);
    }

    static async photo(noteId: number, photoId: number): Promise<Buffer | undefined> {
        return (await q('SELECT Data AS data FROM WorkNotePhotos WHERE Id = ? AND NoteId = ?', [photoId, noteId]))[0]?.data;
    }

    /** `body` null = zostaje tekst autora. Zapis tylko wtedy, gdy autor nie zdążył niczego zmienić; wersja zostaje, bo treść nadal jest jego. */
    static async finishTidy(id: number, version: number, body: string | null) {
        await q("UPDATE WorkNotes SET Body = COALESCE(?, Body), TidyState = ? WHERE Id = ? AND Version = ? AND TidyState = 'PENDING'",
            [body, body === null ? 'KEPT' : 'TIDIED', id, version]);
    }

    /** Notatki, których nie uporządkowano od razu (restart serwera, chwilowa awaria modelu). Po godzinie zostaje tekst autora. */
    static async waitingTidy(): Promise<{ id: number; personId: number; version: number; body: string }[]> {
        await q("UPDATE WorkNotes SET TidyState = 'KEPT' WHERE TidyState = 'PENDING' AND CreatedAt < UTC_TIMESTAMP() - INTERVAL 1 HOUR");
        return q(`SELECT Id AS id, PersonId AS personId, Version AS version, Body AS body FROM WorkNotes
                  WHERE TidyState = 'PENDING' AND CreatedAt < UTC_TIMESTAMP() - INTERVAL 2 MINUTE ORDER BY Id LIMIT 20`);
    }
}
