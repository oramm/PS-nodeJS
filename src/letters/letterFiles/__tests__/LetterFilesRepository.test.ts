import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName } from '../../../types/sessionTypes';
import LetterFilesRepository from '../LetterFilesRepository';

jest.mock('../../../tools/ToolsDb');

// Pełny dowód na bazie: src/scripts/test-mail-privacy.ts.
test.each([
    [SystemRoleName.ENVI_COOPERATOR, true],
    [SystemRoleName.EXTERNAL_USER, true],
    [SystemRoleName.ENVI_EMPLOYEE, false],
])('%s: odczyt plików po numerze pilnuje poufności pisma = %s', async (systemRoleName, guarded) => {
    const query = jest.mocked(ToolsDb.getQueryCallbackAsync).mockResolvedValue([] as any);
    await new LetterFilesRepository().letter(7, { enviId: 1, systemRoleName } as any, { projectOurIds: ['TEST'] } as any);
    expect(/NOT \(\(EXISTS \(SELECT 1 FROM Letters_Mails pl WHERE pl\.LetterId=Letters\.Id[\s\S]*Confidential=1/.test(query.mock.lastCall![0] as string)).toBe(guarded);
});
