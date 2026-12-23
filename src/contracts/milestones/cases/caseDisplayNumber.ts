/** Numer sprawy na ekranie: S07, a dla podsprawy S07.02. */
export function caseDisplayNumber(c: { number?: number | null; subCaseNumber?: number | null; parentCaseId?: number | null; parentNumber?: number | null }) {
    const pad = (n: number | null | undefined) => (!n ? '00' : n < 10 ? '0' + n : String(n));
    return c.parentCaseId ? `S${pad(c.parentNumber)}.${pad(c.subCaseNumber ?? c.number)}` : `S${pad(c.number)}`;
}
