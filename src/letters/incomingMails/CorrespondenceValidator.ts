import { BadRequestError } from '../../persons/projectAssignments/ProjectScopeGuard';

/** Walidacja wejścia tras korespondencji (osobna klasa wg architektury). Nic nie naprawia: błędne dane to 400. */
export default class CorrespondenceValidator {
    static positiveInt(value: unknown, name: string): number {
        const n = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new BadRequestError(`Nieprawidłowa wartość: ${name}.`);
        return n;
    }

    /** Body trasy synchronizacji: `{}` albo `{mailboxIds: number[]}`. */
    static syncRequest(body: unknown): { mailboxIds?: number[] } {
        const mailboxIds = (body as any)?.mailboxIds;
        if (mailboxIds === undefined) return {};
        if (!Array.isArray(mailboxIds) || mailboxIds.length > 200) throw new BadRequestError('mailboxIds ma być listą numerów skrzynek.');
        return { mailboxIds: mailboxIds.map((id) => this.positiveInt(id, 'mailboxIds')) };
    }
}
