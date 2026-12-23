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
