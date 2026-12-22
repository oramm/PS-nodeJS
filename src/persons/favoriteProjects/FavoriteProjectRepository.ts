import mysql from 'mysql2/promise';
import ToolsDb from '../../tools/ToolsDb';
import { makeProjectScopeCondition } from '../../tools/ProjectScope';
import { ProjectScope } from '../../types/sessionTypes';

export type FavoriteProject = { id: number; ourId: string; alias: string | null; name: string | null };

/** Ulubione projekty osoby (PersonFavoriteProjects). To skróty, nie uprawnienia: zakres roli obowiązuje dalej. */
export default class FavoriteProjectRepository {
    static async find(personId: number, scope?: ProjectScope): Promise<FavoriteProject[]> {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            mysql.format(
                `SELECT p.Id AS id, p.OurId AS ourId, p.Alias AS alias, p.Name AS name
                FROM PersonFavoriteProjects f JOIN Projects p ON p.OurId = f.ProjectOurId
                WHERE f.PersonId = ?`,
                [personId]
            ) + ` AND ${makeProjectScopeCondition('p.OurId', scope)} ORDER BY f.Id`
        )) as any[];
        return rows.map(({ id, ourId, alias, name }) => ({ id, ourId, alias, name: ToolsDb.sqlToString(name) }));
    }

    /** Projekt spoza bazy albo spoza zakresu roli po prostu się nie doda. */
    static async add(personId: number, projectOurId: string, scope?: ProjectScope): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            mysql.format(
                `INSERT INTO PersonFavoriteProjects (PersonId, ProjectOurId)
                SELECT ?, p.OurId FROM Projects p WHERE p.OurId = ?`,
                [personId, projectOurId]
            ) + ` AND ${makeProjectScopeCondition('p.OurId', scope)}
                ON DUPLICATE KEY UPDATE PersonId = VALUES(PersonId)`
        );
    }

    static async remove(personId: number, projectOurId: string): Promise<void> {
        await ToolsDb.getQueryCallbackAsync(
            mysql.format('DELETE FROM PersonFavoriteProjects WHERE PersonId = ? AND ProjectOurId = ?', [personId, projectOurId])
        );
    }
}
