import { privateMail, visible } from '../../mailboxes/mailPrivacy';
import mysql from 'mysql2/promise';
import Case from '../../contracts/milestones/cases/Case';
import ToolsDb from '../../tools/ToolsDb';
import { makeProjectScopeCondition } from '../../tools/ProjectScope';
import { ProjectScope, UserData } from '../../types/sessionTypes';
import LettersController from '../LettersController';
import type { Row } from './feedPage';

const parse = (value: unknown) => typeof value === 'string' || Buffer.isBuffer(value) ? JSON.parse(String(value)) : value;
const unique = (ids: (number | null | undefined)[]) => [...new Set(ids.filter((id): id is number => !!id))];

async function select(ids: number[], sql: string) {
    return ids.length ? await ToolsDb.getQueryCallbackAsync(mysql.format(sql, [ids])) as mysql.RowDataPacket[] : [];
}

/**
 * Dane widoczne w wierszu, dociągane tylko dla zwracanej strony: pismo w postaci z rejestru
 * (`item`, więc edycja, podpis i eksport działają bez zmian), a przy mailu i wysyłce kontrakt, sprawa i liczba załączników.
 */
export async function withContext(rows: Row[], user: UserData, scope?: ProjectScope) {
    const letterIds = rows.flatMap(row => row.kind === 'letter' ? [row.id] : []);
    const data = (row: Row) => row.kind === 'mail' ? row.mail : row.kind === 'dispatch' ? row.dispatch : undefined;
    const [letters, contracts, cases, mails] = await Promise.all([
        letterIds.length ? LettersController.find([{ ids: letterIds }], 'CONTRACT', user, scope) : [],
        select(unique(rows.map(row => data(row)?.contextContractId)), `SELECT c.Id id, own.OurId ourId, c.Number number, c.Alias alias,
                c.Name name, c.OurIdRelated ourIdRelated, c.ProjectOurId projectOurId, JSON_OBJECT('name',t.Name) _type,
                (SELECT JSON_ARRAYAGG(JSON_OBJECT('id',e.Id,'name',e.Name,'shortName',e.ShortName) ORDER BY e.Name) FROM Contracts_Entities ce
                    JOIN Entities e ON e.Id=ce.EntityId WHERE ce.ContractId=c.Id AND ce.ContractRole='CONTRACTOR') _contractors
            FROM Contracts c LEFT JOIN OurContractsData own ON own.Id=c.Id LEFT JOIN ContractTypes t ON t.Id=c.TypeId
            WHERE ${makeProjectScopeCondition('c.ProjectOurId', scope)} AND c.Id IN (?)`),
        select(unique(rows.map(row => data(row)?.contextCaseId)), `SELECT Cases.Id id, Cases.Name name, Cases.Number number, Cases.SubCaseNumber subCaseNumber,
                Cases.ParentCaseId parentCaseId, par.Number parentNumber, Cases.GdFolderId gdFolderId, ct.Name typeName, ct.FolderNumber folderNumber,
                ct.IsUniquePerMilestone isUnique, Milestones.Id milestoneId, Milestones.Name milestoneName, mt.Name milestoneType
            FROM Cases JOIN CaseTypes ct ON ct.Id=Cases.TypeId LEFT JOIN Cases par ON par.Id=Cases.ParentCaseId
            JOIN Milestones ON Milestones.Id=Cases.MilestoneId JOIN MilestoneTypes mt ON mt.Id=Milestones.TypeId
            JOIN Contracts ON Contracts.Id=Milestones.ContractId
            WHERE ${makeProjectScopeCondition('Contracts.ProjectOurId', scope)} AND Cases.Id IN (?)`),
        select(rows.flatMap(row => row.kind === 'mail' ? [row.id] : []), `SELECT Id id, Attachments attachments FROM IncomingMails WHERE Id IN (?) AND ${visible(user, privateMail('IncomingMails'))}`),
    ]);
    const items = new Map(letters.map(letter => [Number(letter.id), letter]));
    const contractById = new Map(contracts.map(row => [row.id, { ...row, _type: parse(row._type), _contractors: parse(row._contractors) ?? [] }]));
    const caseById = new Map(cases.map(row => [row.id, new Case({
        id: row.id, name: row.name, number: row.number, subCaseNumber: row.subCaseNumber ?? undefined, parentCaseId: row.parentCaseId ?? undefined,
        _parentCaseNumber: row.parentNumber ?? undefined, gdFolderId: row.gdFolderId,
        _type: { name: row.typeName, folderNumber: row.folderNumber, isUniquePerMilestone: !!row.isUnique },
        _parent: { id: row.milestoneId, name: row.milestoneName, _type: { name: row.milestoneType } },
    } as ConstructorParameters<typeof Case>[0])]));
    const files = new Map(mails.map(row => [row.id, ((parse(row.attachments) ?? []) as { inline?: boolean }[]).filter(file => !file.inline).length]));
    return rows.map(row => {
        if (row.kind === 'letter') return { ...row, item: items.get(row.id) };
        const { contextContractId, contextCaseId, projectOurId } = data(row)!;
        return { ...row, context: { projectOurId, contract: contractById.get(contextContractId!), case: caseById.get(contextCaseId!),
            ...(row.kind === 'mail' && { attachmentCount: files.get(row.id) ?? 0 }) } };
    });
}
