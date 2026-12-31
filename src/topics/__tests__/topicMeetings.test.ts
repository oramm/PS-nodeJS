import Setup from '../../setup/Setup';
import TopicRepository from '../TopicRepository';
import { topicMeetings } from '../topicMeetings';

const topic = (caseIds: number[]) => {
    jest.spyOn(TopicRepository, 'topicRecord').mockResolvedValue({ id: 1, caseIds } as never);
    jest.spyOn(TopicRepository, 'topicCases').mockResolvedValue(caseIds.map((id) => ({ id, contractId: 700 })) as never);
};
const answer = (status: number, body: unknown) => jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status }));
beforeEach(() => { jest.spyOn(Setup, 'FidmanSync', 'get').mockReturnValue({ baseUrl: 'https://nowy.fidman.eu/', token: 't' } as never); jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

test('pyta tylko o sprawy tematu, pomija ustalenia innych umów i oddaje znane pola', async () => {
    topic([31, 32]);
    const send = answer(200, { arrangements: [{ id: 'obca umowa', caseId: 31, psContractId: 701 }, { id: 'bez umowy', caseId: 31, psContractId: null }, { id: 'a', caseId: 31, psContractId: 700, number: '12.01', meetingNumber: 12, meetingAt: '2027-06-16T07:00:00Z', kind: 'TASK', text: 'Karty', side: 'PERFORMER', person: '', due: '2027-06-20', doneOn: null, closes: false, withdrawn: false, url: 'javascript:alert(1)', secret: 'x' }] });
    const { available, arrangements } = await topicMeetings(1);
    expect(send.mock.calls[0][0]).toBe('https://nowy.fidman.eu/api/ps-sync/meetings/cases');
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ caseIds: [31, 32] });
    expect(available).toBe(true);
    expect(arrangements).toEqual([{ id: 'a', number: '12.01', meetingNumber: 12, meetingAt: '2027-06-16T07:00:00Z', kind: 'TASK', text: 'Karty', side: 'PERFORMER', person: '', due: '2027-06-20', doneOn: null, closes: false, withdrawn: false, url: null }]);
});

test('temat bez spraw i starszy FIDman nie pokazują sekcji, a awaria jest błędem', async () => {
    topic([]);
    const send = answer(404, {});
    expect(await topicMeetings(1)).toEqual({ available: false, arrangements: [] });
    expect(send).not.toHaveBeenCalled();
    topic([31]);
    expect(await topicMeetings(1)).toEqual({ available: false, arrangements: [] });
    answer(500, {});
    await expect(topicMeetings(1)).rejects.toMatchObject({ status: 503 });
});
