jest.mock('../../../tools/ToolsDb', () => ({
    __esModule: true,
    default: { sqlToString: (value: unknown) => value },
}));

import LetterCaseRepository from '../LetterCaseRepository';

/** Wiersz zapytania o pisma ze sprawami: kolumna nazywa się IsUniquePerMilestone (wielka litera). */
const row = (IsUniquePerMilestone: number) => ({
    LetterId: 1,
    Number: '1',
    CaseId: 10,
    CaseNumber: 0,
    CaseName: 'Zapytania',
    IsDefault: 0,
    IsUniquePerMilestone,
    CaseTypeId: 3,
    CaseTypeName: 'Dokumentacja',
    CaseTypeFolderNumber: '03',
    MilestoneId: 5,
    MilestoneName: 'Etap',
    MilestoneTypeId: 2,
    MilestoneTypeName: 'Realizacja',
    ContractId: 7,
    ContractOurId: 'ENVI.01',
    ContractNumber: 'K/1',
});

const map = (IsUniquePerMilestone: number) =>
    (new LetterCaseRepository() as any).mapRowToModel(row(IsUniquePerMilestone));

describe('LetterCaseRepository: flaga typu sprawy z kolumny IsUniquePerMilestone', () => {
    it('typ unikatowy w kamieniu: etykieta sprawy bez numeru "| S00"', () => {
        const caseItem = map(1)._case;

        expect(caseItem._type.isUniquePerMilestone).toBe(true);
        expect(caseItem._typeFolderNumber_TypeName_Number_Name).toBe('03 Dokumentacja');
    });

    it('typ zwykły: etykieta z numerem sprawy', () => {
        const caseItem = map(0)._case;

        expect(caseItem._type.isUniquePerMilestone).toBe(false);
        expect(caseItem._typeFolderNumber_TypeName_Number_Name).toBe('03 Dokumentacja | S00 Zapytania');
    });
});
