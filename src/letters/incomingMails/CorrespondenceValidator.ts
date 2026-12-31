import { BadRequestError } from '../../persons/projectAssignments/ProjectScopeGuard';
import type { LetterMailRole } from '../letterMails';
import { CorrespondenceFolder, ListCriteria, MailboxScope } from './CorrespondenceRepository';

/** Walidacja wejścia tras korespondencji (osobna klasa wg architektury). Nic nie naprawia: błędne dane to 400. */
export default class CorrespondenceValidator {
    static positiveInt(value: unknown, name: string): number {
        const n = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new BadRequestError(`Nieprawidłowa wartość: ${name}.`);
        return n;
    }

    /** Body synchronizacji i stanu: zawężenie ekranu (`mailboxId`, `projectOurId`, `contractId`, `mine`) i opcjonalnie `mailboxIds`. */
    static syncRequest(body: unknown): { mailboxIds?: number[]; scope: MailboxScope; mine: boolean } {
        const raw = (body ?? {}) as any;
        const scope = this.mailboxScope(raw);
        const mine = raw.mine === true && !scope.mailboxId && !scope.projectOurId && !scope.contractId;
        if (raw.mailboxIds === undefined) return { scope, mine };
        if (!Array.isArray(raw.mailboxIds) || raw.mailboxIds.length > 200) throw new BadRequestError('mailboxIds ma być listą numerów skrzynek.');
        return { mailboxIds: raw.mailboxIds.map((id: unknown) => this.positiveInt(id, 'mailboxIds')), scope, mine };
    }

    private static mailboxScope(raw: any): MailboxScope {
        const has = (v: unknown) => v !== undefined && v !== null && v !== '';
        const scope: MailboxScope = {};
        if (has(raw.mailboxId)) scope.mailboxId = this.positiveInt(raw.mailboxId, 'mailboxId');
        if (has(raw.contractId)) scope.contractId = this.positiveInt(raw.contractId, 'contractId');
        if (has(raw.projectOurId)) {
            if (typeof raw.projectOurId !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(raw.projectOurId)) throw new BadRequestError('Nieprawidłowe oznaczenie projektu.');
            scope.projectOurId = raw.projectOurId;
        }
        return scope;
    }

    /** Dzień kalendarzowy RRRR-MM-DD albo początek znacznika ISO (`RRRR-MM-DDT...`); 31 lutego i doklejony tekst to błąd. */
    static day(value: unknown, name: string): string {
        const text = typeof value === 'string' ? value : '';
        const match = text.match(/^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/);
        const day = match?.[1];
        const parsed = day ? new Date(`${day}T00:00:00Z`) : undefined;
        if (!day || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) throw new BadRequestError(`${name} ma być datą RRRR-MM-DD.`);
        return day;
    }

    /** Zamknięty zbiór pól: liczby jako liczby, daty jako daty, fraza do 200 znaków. Nic nie jest naprawiane po cichu. */
    static listRequest(body: unknown): ListCriteria[] {
        const groups = (body as any)?.orConditions;
        if (!Array.isArray(groups) || groups.length < 1 || groups.length > 10) throw new BadRequestError('orConditions ma być listą od 1 do 10 grup kryteriów.');
        return groups.map((g) => this.criteria(g));
    }

    static searchCriteria(raw: any): MailboxScope & Pick<ListCriteria, 'caseId' | 'searchText'> {
        const c: MailboxScope & Pick<ListCriteria, 'caseId' | 'searchText'> = this.mailboxScope(raw);
        const has = (v: unknown) => v !== undefined && v !== null && v !== '';
        if (has(raw.caseId)) c.caseId = this.positiveInt(raw.caseId, 'caseId');
        if (has(raw.searchText)) {
            if (typeof raw.searchText !== 'string' || raw.searchText.length > 200) throw new BadRequestError('searchText ma być tekstem do 200 znaków.');
            if (raw.searchText.trim()) c.searchText = raw.searchText.trim();
        }
        return c;
    }

    private static criteria(raw: any): ListCriteria {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestError('Kryteria mają być obiektem.');
        if (!['INBOX', 'SENT', 'ATTENTION'].includes(raw.folder)) throw new BadRequestError('folder ma być jednym z: INBOX, SENT, ATTENTION.');
        const c: ListCriteria = { folder: raw.folder as CorrespondenceFolder, ...this.searchCriteria(raw) };
        const has = (v: unknown) => v !== undefined && v !== null && v !== '';
        for (const key of ['dateFrom', 'dateTo'] as const) if (has(raw[key])) c[key] = this.day(raw[key], key);
        if (raw.toReview !== undefined && raw.toReview !== null && typeof raw.toReview !== 'boolean') throw new BadRequestError('toReview ma być wartością logiczną.');
        if (raw.toReview) c.toReview = true;
        return c;
    }

    /** Numer części MIME załącznika: tylko cyfry i kropki. */
    static attachmentPart(value: unknown): string {
        if (typeof value !== 'string' || !/^\d+(\.\d+)*$/.test(value)) throw new BadRequestError('Nieprawidłowy numer załącznika.');
        return value;
    }

    static caseRequest(body: unknown): { caseId: number | null } {
        const caseId = (body as any)?.caseId;
        return { caseId: caseId === null ? null : this.positiveInt(caseId, 'caseId') };
    }

    /** Bez `role`: mail niesie pismo, jak przed powiązaniami „dotyczy”. */
    static letterRequest(body: unknown): { letterId: number; unlink: boolean; role: LetterMailRole } {
        const b = body as any;
        if (b?.unlink !== undefined && typeof b.unlink !== 'boolean') throw new BadRequestError('unlink ma być wartością logiczną.');
        if (b?.role !== undefined && b.role !== 'CARRIES' && b.role !== 'ABOUT') throw new BadRequestError('role ma być CARRIES albo ABOUT.');
        return { letterId: this.positiveInt(b?.letterId, 'letterId'), unlink: b?.unlink === true, role: b?.role ?? 'CARRIES' };
    }

    /** `mailboxId`: skrzynka, której kopię w Wysłanych osoba ogląda; bez niej wiadomość musi mieć jedną kopię w projekcie pisma. */
    /** `locationId` = kopia OUT, której adresatów pokazała propozycja; serwer odmawia, gdy sam wybrałby inną. */
    static confirmRequest(body: unknown): { letterId: number; mailboxId?: number; locationId: number } {
        return {
            letterId: this.positiveInt((body as any)?.letterId, 'letterId'),
            mailboxId: this.optionalMailboxId((body as any)?.mailboxId),
            locationId: this.positiveInt((body as any)?.locationId, 'locationId'),
        };
    }

    static optionalMailboxId(raw: unknown): number | undefined {
        return raw === undefined || raw === null || raw === '' ? undefined : this.positiveInt(raw, 'mailboxId');
    }
}
