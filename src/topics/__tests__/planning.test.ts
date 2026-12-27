import PlanningRepository, { meetingDay } from '../PlanningRepository';
import ToolsDb from '../../tools/ToolsDb';

jest.mock('../../tools/ToolsDb', () => ({ sqlToString: (v: unknown) => v, getQueryCallbackAsync: jest.fn() }));

test('planowanie należy do poniedziałku swojego tygodnia, także w niedzielę i na przełomie roku', () => {
    expect(['2026-12-21', '2026-12-23', '2026-12-27', '2026-12-28', '2027-01-01'].map((day) => meetingDay(day)))
        .toEqual(['2026-12-21', '2026-12-21', '2026-12-21', '2026-12-28', '2026-12-28']);
});

test('data omówienia zapisuje się tylko przy omówieniu, a reset jej nie kasuje', async () => {
    const query = jest.mocked(ToolsDb.getQueryCallbackAsync);
    await PlanningRepository.save([1], 'discussed', null, 8, '2026-12-22');
    await PlanningRepository.save([1], 'later', 'brak decyzji', 8, '2026-12-22');
    expect(query.mock.calls.map((c) => c[2])).toEqual([
        [[[1, '2026-12-21', 'discussed', null, '2026-12-22', 8]]], [[[1, '2026-12-21', 'later', 'brak decyzji', null, 8]]]]);
    await PlanningRepository.reset('2026-12-21');
    expect(query.mock.calls[2][0]).not.toContain('DiscussedOn');
});

test('osoby do filtra: tylko z umów na planowaniu, każda raz, z listą umów', async () => {
    const query = jest.mocked(ToolsDb.getQueryCallbackAsync);
    const row = { projectOurId: 'P', projectName: 'P', projectAlias: null, ourId: null, number: '1', name: 'U', alias: null, state: null, note: null, lastDiscussed: null };
    query.mockResolvedValueOnce([{ ...row, id: 1, coordinatorId: 7 }, { ...row, id: 2, coordinatorId: null }] as any);
    query.mockResolvedValueOnce([
        { contractId: 1, personId: 7, name: 'Zet Anna' }, { contractId: 1, personId: 8, name: 'Adam Jan' },
        { contractId: 2, personId: 8, name: 'Adam Jan' }, { contractId: 99, personId: 9, name: 'Spoza Planowania' },
    ] as any);
    const { people, projects } = await PlanningRepository.load('2026-12-21');
    // Umowa nierozpoczęta albo archiwalna z otwartym tematem też wchodzi: na listę i do filtra osób (4 człony).
    const sql = query.mock.calls.slice(-2).map((c) => String(c[0]).split('OR EXISTS (SELECT 1 FROM Topics').length - 1);
    expect(sql).toEqual([1, 4]);
    expect(people).toEqual([{ id: 8, name: 'Adam Jan' }, { id: 7, name: 'Zet Anna' }]);
    expect(projects[0].contracts.map((c) => [c.id, c.coordinatorId, c.personIds])).toEqual([[1, 7, [7, 8]], [2, null, [8]]]);
});
