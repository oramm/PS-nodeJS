jest.mock('../../ai/aiTasks', () => ({ completeJson: jest.fn() }));
import { completeJson } from '../../ai/aiTasks';
import ToolsAI from '../ToolsAI';

const file = { buffer: Buffer.from('synthetic document') } as Express.Multer.File;
const text = 'Pismo TEST/2026 z dnia 2026-11-04. Nadawca: Firma Testowa.';
const ask = jest.mocked(completeJson);
const meta = { _model: 'gpt-6-luna', _usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 } };

beforeEach(() => {
    jest.restoreAllMocks();
    ask.mockReset();
    jest.spyOn(ToolsAI, 'extractTextFromFile').mockResolvedValue(text);
});

it('czyta pismo modelem z ekranu „Modele AI” i zachowuje pola, tekst i zużycie', async () => {
    const aiResult = { number: 'TEST/2026', creationDate: '2026-11-04', senderNames: ['Firma Testowa'] };
    ask.mockResolvedValue({ value: aiResult, ...meta });
    expect(await ToolsAI.analyzeDocument(file, 8)).toEqual({ aiResult, text, ...meta });
    expect(ask).toHaveBeenCalledWith('LETTER_READ', 8, expect.stringMatching(/senderNames[\s\S]*ABC\/123\/2025/), text);
});

it('czyta CV i uzupełnia daty miesięczne', async () => {
    ask.mockResolvedValue({ value: { experiences: [{ organizationName: 'Firma', dateFrom: '2020-05' }] }, ...meta });
    expect(await ToolsAI.analyzePersonProfile(file, 'tylko praca', 8)).toMatchObject({ experiences: [{ organizationName: 'Firma', dateFrom: '2020-05-01' }], educations: [], skills: [], text, ...meta });
    expect(ask).toHaveBeenCalledWith('CV_READ', 8, expect.stringContaining('tylko praca'), text);
});

it('pusty dokument nie trafia do modelu, a błąd modelu wraca bez zmiany', async () => {
    const error = new Error('Model unavailable');
    ask.mockRejectedValueOnce(error);
    await expect(ToolsAI.analyzeDocument(file)).rejects.toBe(error);
    jest.spyOn(ToolsAI, 'extractTextFromFile').mockResolvedValue('   ');
    ask.mockClear();
    await expect(ToolsAI.analyzeDocument(file)).rejects.toThrow('Empty document after extraction');
    expect(ask).not.toHaveBeenCalled();
});
