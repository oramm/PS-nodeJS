export function caseLabel(row: any): string {
    const base = `${row.folderNumber} ${row.typeName}`;
    if (row.isUnique) return base;
    const num = (n: number | null) => (!n ? '00' : n < 10 ? `0${n}` : String(n));
    const display = row.parentNumber !== null && row.parentNumber !== undefined ? `S${num(row.parentNumber)}.${num(row.subCaseNumber ?? row.number)}` : `S${num(row.number)}`;
    return `${base} | ${display} ${row.name ?? ''}`.trim();
}
