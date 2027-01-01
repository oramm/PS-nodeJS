jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));
const mockTranscribe = jest.fn(), mockChat = jest.fn(), mockClient = jest.fn();
jest.mock('openai', () => ({ __esModule: true, default: class { constructor(options: any) { mockClient(options); } audio = { transcriptions: { create: mockTranscribe } }; chat = { completions: { create: mockChat } }; }, toFile: jest.fn() }));
jest.mock('../../pomoc/service', () => ({ createAnthropicClient: jest.fn() }));
import { createAnthropicClient } from '../../pomoc/service';
import ToolsDb from '../../tools/ToolsDb';
import { aiOverview, AiUnavailable, chooseModel, chosenModel, complete, completeJson, modelFor, transcribe } from '../aiTasks';

let setting: string | undefined, spent: number;
const query = jest.mocked(ToolsDb.getQueryCallbackAsync);
const create = jest.fn();
beforeEach(() => {
    jest.resetAllMocks();
    setting = undefined;
    spent = 0;
    process.env.OPENAI_API_KEY = 'o';
    process.env.POMOC_ANTHROPIC_API_KEY = 'a';
    query.mockImplementation(async (sql: string) => (/^SELECT Model/.test(sql) ? (setting ? [{ model: setting }] : []) : /^SELECT COALESCE/.test(sql) ? [{ usd: spent }] : []) as any);
    jest.mocked(createAnthropicClient).mockReturnValue({ messages: { create } } as any);
});

test('bez wyboru działa pierwszy model; wyłączenie, brak klucza, limit i wycofany model nie przełączają dostawcy', async () => {
    expect((await modelFor('TIDY')).id).toBe('claude-haiku-5-5');
    setting = 'gpt-6-luna';
    expect((await modelFor('TIDY')).id).toBe('gpt-6-luna');
    for (const model of ['off', 'model-wycofany']) {
        setting = model;
        await expect(modelFor('TIDY')).rejects.toThrow(AiUnavailable);
    }
    setting = undefined;
    process.env.POMOC_ANTHROPIC_API_KEY = ' ';
    await expect(modelFor('TIDY')).rejects.toThrow(/nie jest jeszcze skonfigurowana/);
    spent = 10;
    await expect(modelFor('SPEECH')).rejects.toThrow(/limit/);
    process.env.POMOC_ANTHROPIC_API_KEY = 'a';
    setting = undefined;
    await expect(modelFor('MEETING_CASES')).rejects.toThrow(/dla spotkań/);
    const sums = query.mock.calls.map(([sql]) => sql).filter((sql) => /^SELECT COALESCE/.test(sql));
    expect([sums.at(-2), sums.at(-1)]).toEqual([expect.stringContaining("Task NOT LIKE 'MEETING%'"), expect.stringContaining("Task LIKE 'MEETING%'")]);
});

test('koszt idzie do rejestru także wtedy, gdy model urwał odpowiedź', async () => {
    create.mockResolvedValueOnce({ content: [{ type: 'text', text: ' Gotowe. ' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 1000 } });
    expect(await complete('TIDY', 8, 's', 't')).toBe('Gotowe.');
    expect(query.mock.calls.pop()).toEqual([expect.stringMatching(/^INSERT INTO AiUsage/), undefined, [['TIDY', 'claude-haiku-5-5', 8, 0.0006]]]);
    create.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Urwa' }], stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 10 } });
    await expect(complete('TIDY', 8, 's', 't')).rejects.toThrow(AiUnavailable);
    expect(query.mock.calls.pop()![0]).toMatch(/^INSERT INTO AiUsage/);
});

test('Sonnet i Opus nie dostają wyłączenia myślenia, bo API je odrzuca', async () => {
    create.mockResolvedValue({ content: [{ type: 'thinking' }, { type: 'text', text: '[]' }], stop_reason: 'end_turn', usage: {} } as never);
    await complete('MEETING_CASES', 8, 's', 't');
    await complete('MEETING_STYLE', 8, 's', 't');
    setting = 'claude-opus-5-6';
    await complete('MEETING_STYLE', 8, 's', 't');
    expect(create.mock.calls.map(([sent]: any) => [sent.model, sent.thinking?.type])).toEqual([['claude-sonnet-5-6', undefined], ['claude-haiku-5-5', 'disabled'], ['claude-opus-5-6', undefined]]);
});

test('brak środków u dostawcy to komunikat dla osoby, a inna awaria zostaje awarią do ponowienia', async () => {
    mockTranscribe.mockRejectedValueOnce(Object.assign(new Error('429'), { status: 429, type: 'insufficient_quota' }));
    await expect(transcribe(Buffer.from('x'), 'webm', 8)).rejects.toThrow(/skończyły się środki/);
    const busy = Object.assign(new Error('429'), { status: 429, type: 'requests' });
    mockTranscribe.mockRejectedValueOnce(busy);
    await expect(transcribe(Buffer.from('x'), 'webm', 8)).rejects.toBe(busy);
});

test('odczyt dokumentu oddaje model ze zużyciem, a nieczytelna odpowiedź to komunikat', async () => {
    mockChat.mockResolvedValueOnce({ choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    expect(await completeJson('LETTER_READ', 8, 'Pola: a', 'pismo')).toEqual({ value: { a: 1 }, _model: 'gpt-6-luna', _usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } });
    expect(mockChat.mock.calls[0][0]).toMatchObject({ response_format: { type: 'json_object' }, messages: [{ role: 'system', content: expect.stringContaining('Pola: a') }, { role: 'user', content: 'pismo' }] });
    expect(mockClient.mock.calls[0][0].maxRetries).toBe(2);
    expect(mockChat.mock.calls[0][0]).not.toHaveProperty('temperature');
    mockChat.mockResolvedValueOnce({ choices: [{ message: { content: '```json\n{"a":2}\n```' }, finish_reason: 'stop' }] });
    expect(await completeJson('RECEIPT_READ', null, 's', 't')).toMatchObject({ value: { a: 2 } });
    expect(mockChat.mock.calls[1][0].temperature).toBe(0);
    mockChat.mockResolvedValueOnce({ choices: [{ message: { content: 'Nie wiem.' }, finish_reason: 'stop' }] });
    await expect(completeJson('RECEIPT_READ', 8, 's', 't')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('nie da się odczytać') });
});

test('Pomoc nie zależy od limitu notatek, bo ma własny, a jej koszt idzie z jej rejestru', async () => {
    spent = 1000;
    expect((await chosenModel('HELP')).id).toBe('claude-sonnet-5-5');
    query.mockImplementation(async (sql: string) => (/PomocApiUsage/.test(sql) ? [{ uses: 4, usd: '0.5' }] : []) as any);
    const { tasks, groups } = await aiOverview();
    expect(tasks.at(-1)).toMatchObject({ task: 'HELP', group: 'HELP', uses: 4, usd: 0.5 });
    expect(groups.map(({ id, limitUsd, spentUsd }) => [id, limitUsd, spentUsd])).toEqual([['PS', 10, 0], ['MEETING', 10, 0], ['HELP', null, 0.5]]);
});

test('ekran nie dostaje kluczy, a wybór spoza listy nie przechodzi', async () => {
    const overview = await aiOverview();
    expect(overview.tasks.map(({ task, model }) => [task, model])).toEqual([['SPEECH', 'gpt-transcribe'], ['TIDY', 'claude-haiku-5-5'], ['CONTACTS', 'claude-haiku-5-5'],
        ['LETTER_READ', 'gpt-6-luna'], ['RECEIPT_READ', 'gpt-6-luna'], ['CV_READ', 'gpt-6-luna'],
        ['MEETING_STYLE', 'claude-haiku-5-5'], ['MEETING_CASES', 'claude-sonnet-5-6'], ['HELP', 'claude-sonnet-5-5']]);
    expect(overview.tasks[1].models[0]).toEqual({ id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'Anthropic', ready: true });
    query.mockClear();
    // Klauzule informacyjne wymieniają przy dokumentach tylko OpenAI.
    for (const [task, model] of [['CV_READ', 'claude-haiku-5-5'], ['LETTER_READ', 'claude-haiku-5-5'], ['RECEIPT_READ', 'claude-haiku-5-5'], ['TIDY', 'gpt-transcribe'], ['constructor', 'off'], ['SPEECH', undefined]]) expect(await chooseModel(task!, model, 8)).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(await chooseModel('SPEECH', 'off', 8)).toBe(true);
});
