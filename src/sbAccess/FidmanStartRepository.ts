import ToolsDb from '../tools/ToolsDb';

export async function nysaContractLinked(): Promise<boolean> {
    const rows = await ToolsDb.getQueryCallbackAsync(
        "SELECT Id FROM Contracts WHERE Id=2029 AND FidmanContractId=207 AND FidmanSyncEnabled=1 AND Number='47/TIR/RB/2026' AND OurIdRelated='NYS.IK.02' AND SettlementMethod='LUMP_SUM' AND Status='W trakcie'",
    );
    return Array.isArray(rows) && rows.length === 1;
}
