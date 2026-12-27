import { BoardData, buildBoard, ProjectLetter, TopicRow, weekEnd } from '../boardRules';
import { Step } from '../topicTypes';

const TODAY = '2026-12-23'; // środa

const topic = (id: number, extra: Partial<TopicRow> = {}): TopicRow => ({
    id, contractId: 1, title: `Temat ${id}`, summary: null, leadPersonId: 5, leadName: 'Anna Z', noteKey: null, noteInfo: null,
    checkedAt: null, closedAt: null, closedBasis: null, version: 1, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...extra,
});
const step = (id: number, topicId: number | null, extra: Partial<Step> = {}): Step => ({
    id, contractId: 1, topicId, action: `Krok ${id}`, personId: 5, entityId: null, partyName: null, performerName: 'Anna Z',
    dueDate: null, conditionText: null, dueKind: null, sourceText: null, sourceLetterId: null, sourceLetterNumber: null,
    status: 'OPEN', doneAt: null, outcome: null, evidence: null, remindedAt: null, version: 1, createdAt: '', updatedAt: '', ...extra,
});
const party = { personId: null, partyName: 'Wodrem' };
const letter = (id: number, extra: Partial<ProjectLetter> = {}): ProjectLetter => ({
    id, isOur: false, number: `PW ${id}/2026`, description: 'Pismo', status: 'Wymaga odpowiedzi', registrationDate: '2026-12-15',
    creationDate: '2026-12-15', lastUpdated: '2026-12-15', lastEventDate: null, responseIKNumber: null, relatedLetterNumber: null,
    contractId: 1, projectOurId: 'P', caseIds: [100], responseDueDate: null, sentAt: null, documentUrl: `dok-${id}`, folderUrl: null, ...extra,
});
const ours = (id: number, status: string, extra: Partial<ProjectLetter> = {}) =>
    letter(id, { isOur: true, number: String(id), status, ...extra });

const build = (data: Partial<BoardData>) =>
    buildBoard({
        projects: [], topics: [], topicCases: [], topicLetters: [], relations: [], steps: [], letters: [], tasks: [], topicNotes: [],
        contracts: [{ id: 1, projectOurId: 'P', ourId: 'P.IK.01', number: null, name: 'Umowa', alias: null, status: 'W trakcie', gdFolderUrl: null, fidmanUrl: null, chatUrl: null }],
        ...data,
    }, TODAY);

test('kolumny: nasz ruch, ruch strony, oba, żaden i sam warunek', () => {
    const board = build({
        topics: [1, 2, 3, 4, 5].map((id) => topic(id)),
        steps: [
            step(1, 1),
            step(2, 2, party),
            step(3, 3), step(4, 3, party),
            step(5, 5, { conditionText: 'po decyzji gminy', dueDate: '2026-12-01' }),
        ],
    });
    expect(board.topics.map((t) => t.column)).toEqual(['ours', 'waiting', 'both', 'check', 'check']);
    // Krok z warunkiem nie jest zaległy ani pilny, ale zostaje na liście kroków.
    expect(board.topics[4]).toMatchObject({ dueDate: null, overdue: false });
    expect(board.contracts[0].urgent).toBeNull();
    expect(board.steps).toHaveLength(5);
    expect(board.notices.filter((n) => n.kind === 'empty-topic').map((n) => n.topicId)).toEqual([4]);
});

test('pismo bez odpowiedzi daje nasz ruch i termin; z wysłaną odpowiedzią nie daje nic', () => {
    const data = { topics: [topic(1)], topicCases: [{ topicId: 1, caseId: 100 }] };
    const waiting = build({ ...data, letters: [letter(7, { responseDueDate: '2026-12-22' })], topicNotes: [{ topicId: 1, count: 2 }] });
    expect(waiting.topics[0]).toMatchObject({ column: 'ours', dueDate: '2026-12-22', overdue: true, letterCount: 1, noteCount: 2, replyLetterIds: [7] });
    expect(waiting.contracts[0].urgent).toMatchObject({ count: 1, date: '2026-12-22', topicId: 1 });

    for (const reply of [
        ours(9, 'Wysłany', { description: 'odpowiedź', relatedLetterNumber: 'PW 7/2026' }),
        ours(9, 'Wysłany', { number: '1043' }),
    ]) {
        const answered = build({
            ...data,
            letters: [letter(7, { responseDueDate: '2026-12-22', responseIKNumber: reply.number === '1043' ? '1043' : null }), reply],
        });
        expect(answered.topics[0]).toMatchObject({ column: 'check', dueDate: null });
        expect(answered.replyLetters).toEqual([]);
    }
});

test('okna 180 i 60 dni, powiadomienie, projekt odpowiedzi niewysłany ponad 14 dni', () => {
    const board = build({
        letters: [
            letter(1, { registrationDate: '2026-01-01' }),
            letter(2, { status: 'Zarejestrowany' }),
            letter(3, { status: 'Zarejestrowany', number: 'PZ 3/2026' }),
            letter(4, { status: 'Zarejestrowany', number: 'PZ 4/2026', registrationDate: '2026-09-01' }),
            letter(5),
            ours(50, 'Utworzony', { relatedLetterNumber: 'PW 5/2026', lastUpdated: '2026-12-01', creationDate: '2026-12-01', registrationDate: '2026-12-01' }),
        ],
    });
    expect(board.replyLetters.map((l) => [l.id, l.hasDraft])).toEqual([[3, false], [5, true]]);
    // Ekran otwiera pismo wprost z tablicy; uwaga o projekcie prowadzi do projektu, nie do pisma przychodzącego.
    expect(board.replyLetters[0].documentUrl).toBe('dok-3');
    expect(board.notices.find((n) => n.kind === 'stale-draft')).toMatchObject({ letterId: 50, documentUrl: 'dok-50' });
    expect(board.notices.map((n) => n.kind).sort()).toEqual(['old-letters', 'stale-draft']);
    expect(board.notices.find((n) => n.kind === 'old-letters')!.message).toContain('2.');
});

test('podpięcie wprost wygrywa ze sprawą PS; bez tematów pismo trafia do kolejki; zamknięty temat go nie chowa', () => {
    const board = build({
        topics: [topic(1), topic(2), topic(3, { closedAt: '2026-12-18T10:00:00Z', closedBasis: 'decyzja' })],
        topicCases: [{ topicId: 1, caseId: 100 }, { topicId: 3, caseId: 200 }],
        topicLetters: [{ topicId: 2, letterId: 7 }],
        letters: [letter(7), letter(8), letter(9, { caseIds: [200] })],
    });
    expect(board.replyLetters.map((l) => [l.id, l.topicIds])).toEqual([[7, [2]], [8, [1]], [9, []]]);
    expect(board.topics.map((t) => t.id)).toEqual([1, 2]);
    expect(board.closedTopics.map((t) => t.id)).toEqual([3]);
});

test('pilne liczy się do niedzieli, umowa archiwalna bez treści znika', () => {
    expect([weekEnd('2026-12-23'), weekEnd('2026-12-27'), weekEnd('2026-12-28')]).toEqual(['2026-12-27', '2026-12-27', '2027-01-03']);
    const board = build({
        topics: [topic(1)],
        steps: [step(1, 1, { dueDate: '2026-12-27' }), step(2, null, { dueDate: '2026-12-28', ...party })],
        contracts: [1, 2].map((id) => ({ id, projectOurId: 'P', ourId: null, number: String(id), name: '', alias: null, status: 'Archiwalny', gdFolderUrl: null, fidmanUrl: null, chatUrl: null })),
    });
    expect(board.contracts.map((c) => [c.id, c.urgent?.count])).toEqual([[1, 1]]);
});
