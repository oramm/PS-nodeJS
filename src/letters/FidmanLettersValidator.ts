export type LettersQuery = {
    personId: number;
    contractId: number;
    fidmanContractId: number;
    searchText?: string;
    direction?: 'IN' | 'OUT';
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    /** Tylko pisma tej sprawy; umowa i tak musi się zgadzać. */
    caseId?: number;
};

const fields = ['personId', 'contractId', 'fidmanContractId', 'searchText', 'direction', 'dateFrom', 'dateTo', 'page', 'caseId'];
const positive = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 2147483647;
function date(value: unknown) {
    if (value === undefined) return true;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const day = new Date(value);
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export type CasesQuery = Pick<LettersQuery, 'personId' | 'contractId' | 'fidmanContractId'>;

export default class FidmanLettersValidator {
    static cases(body: unknown): body is CasesQuery {
        return !!body && typeof body === 'object' && Object.keys(body).length === 3 && this.valid(body);
    }

    static valid(body: unknown): body is LettersQuery {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k)))
            return false;
        const q = body as Partial<LettersQuery>;
        return positive(q.personId) && positive(q.contractId) && positive(q.fidmanContractId)
            && (q.page === undefined || positive(q.page)) && (q.caseId === undefined || positive(q.caseId))
            && (q.searchText === undefined || (typeof q.searchText === 'string' && q.searchText.length <= 200))
            && (q.direction === undefined || q.direction === 'IN' || q.direction === 'OUT')
            && date(q.dateFrom) && date(q.dateTo) && (!q.dateFrom || !q.dateTo || q.dateFrom <= q.dateTo);
    }
}
