import ToolsDb from '../tools/ToolsDb';

export interface GuardFolder {
    kind: 'contract' | 'milestone' | 'case';
    id: number;
    folderId: string;
    parentFolderId: string | null;
    typeFolderName?: string | null;
    contract: string;
    milestone?: string | null;
    caseName?: string | null;
}

export default class FolderGuardRepository {
    static async findFolders(): Promise<GuardFolder[]> {
        const context = `CONCAT_WS(' ', COALESCE(oc.OurId, c.Number), COALESCE(c.Name, c.Alias))`;
        const joins = `LEFT JOIN Contracts c ON c.Id = m.ContractId
            LEFT JOIN OurContractsData oc ON oc.Id = c.Id
            LEFT JOIN Offers o ON o.Id = m.OfferId`;
        const parentContext = `COALESCE(NULLIF(${context}, ''), CONCAT('Oferta ', o.Id, ' ', o.Alias))`;
        const contracts = await ToolsDb.getQueryCallbackAsync(`
            SELECT 'contract' AS kind, c.Id AS id, c.GdFolderId AS folderId,
                CASE WHEN ct.IsOur = 0 AND related.Id IS NOT NULL
                     THEN related.GdFolderId ELSE p.GdFolderId END AS parentFolderId,
                ${context} AS contract
            FROM Contracts c
            LEFT JOIN OurContractsData oc ON oc.Id = c.Id
            LEFT JOIN OurContractsData relatedData ON relatedData.OurId = c.OurIdRelated
            LEFT JOIN Contracts related ON related.Id = relatedData.Id
            LEFT JOIN Projects p ON p.OurId = c.ProjectOurId
            LEFT JOIN ContractTypes ct ON ct.Id = c.TypeId
            WHERE c.GdFolderId IS NOT NULL AND c.GdFolderId <> ''`);
        const milestones = await ToolsDb.getQueryCallbackAsync(`
            SELECT 'milestone' AS kind, m.Id AS id, m.GdFolderId AS folderId,
                COALESCE(c.GdFolderId, o.GdFolderId) AS parentFolderId,
                ${parentContext} AS contract,
                CONCAT_WS(' ', mt.Name, m.Number, m.Name) AS milestone
            FROM Milestones m ${joins}
            LEFT JOIN MilestoneTypes mt ON mt.Id = m.TypeId
            WHERE m.GdFolderId IS NOT NULL AND m.GdFolderId <> ''`);
        const cases = await ToolsDb.getQueryCallbackAsync(`
            SELECT 'case' AS kind, cs.Id AS id, cs.GdFolderId AS folderId,
                CASE WHEN cs.ParentCaseId IS NOT NULL THEN parent.GdFolderId
                     WHEN ct.IsUniquePerMilestone = 0 THEN COALESCE(NULLIF(ctf.GdFolderId, ''), m.GdFolderId)
                     ELSE m.GdFolderId END AS parentFolderId,
                CASE WHEN cs.ParentCaseId IS NULL AND ct.IsUniquePerMilestone = 0
                          AND NULLIF(ctf.GdFolderId, '') IS NULL
                     THEN CONCAT(ct.FolderNumber, ' ', ct.Name) END AS typeFolderName,
                ${parentContext} AS contract,
                CONCAT_WS(' ', mt.Name, m.Number, m.Name) AS milestone,
                CONCAT_WS(' ', ct.Name, cs.Number, cs.Name) AS caseName
            FROM Cases cs
            LEFT JOIN Milestones m ON m.Id = cs.MilestoneId ${joins}
            LEFT JOIN MilestoneTypes mt ON mt.Id = m.TypeId
            LEFT JOIN CaseTypes ct ON ct.Id = cs.TypeId
            LEFT JOIN CaseTypeFolders ctf ON ctf.MilestoneId = cs.MilestoneId AND ctf.CaseTypeId = cs.TypeId
            LEFT JOIN Cases parent ON parent.Id = cs.ParentCaseId
            WHERE cs.GdFolderId IS NOT NULL AND cs.GdFolderId <> ''`);
        return [...contracts as GuardFolder[], ...milestones as GuardFolder[], ...cases as GuardFolder[]];
    }

    static async findAncestorIds(): Promise<string[]> {
        const rows = await ToolsDb.getQueryCallbackAsync(`
            SELECT GdFolderId AS folderId FROM Projects WHERE GdFolderId IS NOT NULL
            UNION SELECT GdFolderId FROM Offers WHERE GdFolderId IS NOT NULL
            UNION SELECT GdFolderId FROM CaseTypeFolders WHERE GdFolderId IS NOT NULL`);
        return (rows as { folderId: string }[]).map((row) => row.folderId).filter(Boolean);
    }

    static async updateReportState(fingerprint: string, states: Record<string, string>) {
        await ToolsDb.getQueryCallbackAsync(
            `UPDATE BugEvents SET request_context = JSON_SET(
                COALESCE(request_context, JSON_OBJECT()), '$.folderGuardStates', JSON_EXTRACT(?, '$'))
             WHERE fingerprint = ?`,
            undefined,
            [JSON.stringify(states), fingerprint],
        );
    }
}
