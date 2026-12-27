export const RELATION_KINDS = [
    'odpowiedz-na', 'wymaga', 'czeka-na-odpowiedz', 'warunek-dla', 'blokuje', 'zastapiony-przez', 'wspolne-pismo',
] as const;
export const DUE_KINDS = ['umowny', 'zadany', 'ustalony', 'deklarowany'] as const;
export const STEP_STATUSES = ['OPEN', 'DONE', 'VOID'] as const;

export type RelationKind = (typeof RELATION_KINDS)[number];
/** `out` = ten temat -> drugi, `in` = drugi -> ten. `wspolne-pismo` jest symetryczne. */
export type Relation = { topicId: number; kind: RelationKind; direction: 'out' | 'in' };

export type TopicRecord = {
    id: number;
    contractId: number;
    title: string;
    summary: string | null;
    leadPersonId: number | null;
    noteKey: string | null;
    noteInfo: string | null;
    checkedAt: string | null;
    closedAt: string | null;
    closedBasis: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
    caseIds: number[];
    letterIds: number[];
    mailIds: number[];
    relations: Relation[];
};

export type Step = {
    id: number;
    contractId: number;
    topicId: number | null;
    action: string;
    personId: number | null;
    entityId: number | null;
    partyName: string | null;
    performerName: string;
    dueDate: string | null;
    conditionText: string | null;
    dueKind: (typeof DUE_KINDS)[number] | null;
    sourceText: string | null;
    sourceLetterId: number | null;
    sourceLetterNumber: string | null;
    status: (typeof STEP_STATUSES)[number];
    doneAt: string | null;
    outcome: string | null;
    evidence: string | null;
    /** Kiedy ostatnio wysłano przypomnienie o tym kroku. */
    remindedAt: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
};

/** Błąd użytkownika z dodatkiem do odpowiedzi (aktualny rekord, lista otwartych kroków). */
export class TopicError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 409 | 503, message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
        this.name = 'TopicError';
    }
}

/** Przypisanie albo odpięcie jednego pisma lub maila. */
export type TopicItem = { kind: 'letter' | 'mail'; id: number; assigned: boolean };
