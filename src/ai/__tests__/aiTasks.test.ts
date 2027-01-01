jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));
const mockTranscribe = jest.fn();
jest.mock('openai', () => ({ __esModule: true, default: class { audio = { transcriptions: { create: mockTranscribe } }; }, toFile: jest.fn() }));
jest.mock('../../pomoc/service', () => ({ createAnthropicClient: jest.fn() }));
import { createAnthropicClient } from '../../pomoc/service';
import ToolsDb from '../../tools/ToolsDb';
import { aiOverview, AiUnavailable, chooseModel, complete, modelFor, transcribe } from '../aiTasks';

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

test('ekran nie dostaje kluczy, a wybór spoza listy nie przechodzi', async () => {
    const overview = await aiOverview();
    expect(overview.tasks.map(({ task, model }) => [task, model])).toEqual([['SPEECH', 'gpt-transcribe'], ['TIDY', 'claude-haiku-5-5'], ['CONTACTS', 'claude-haiku-5-5'],
        ['MEETING_STYLE', 'claude-haiku-5-5'], ['MEETING_CASES', 'claude-sonnet-5-6']]);
    expect(overview.tasks[1].models[0]).toEqual({ id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', ready: true });
    query.mockClear();
    for (const [task, model] of [['TIDY', 'gpt-transcribe'], ['constructor', 'off'], ['SPEECH', undefined]]) expect(await chooseModel(task!, model, 8)).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(await chooseModel('SPEECH', 'off', 8)).toBe(true);
});
