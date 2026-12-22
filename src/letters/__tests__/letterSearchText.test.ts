import ToolsDb from '../../tools/ToolsDb';
import LetterRepository from '../LetterRepository';

jest.mock('../../tools/ToolsDb', () => ({
    __esModule: true,
    default: {
        getQueryCallbackAsync: jest.fn(),
        makeOrGroupsConditions: (groups: unknown[], make: (group: unknown) => string) => groups.map(make).join(' OR '),
    },
}));

const query = ToolsDb.getQueryCallbackAsync as jest.Mock;

async function sqlFor(searchText: string) {
    query.mockReset().mockResolvedValue([]);
    await new LetterRepository().find({ orConditions: [{ searchText }], milestoneParentType: 'CONTRACT',
        userData: { systemRoleName: 'ENVI_EMPLOYEE', enviId: 1 } } as never);
    return query.mock.calls[0][0] as string;
}
const count = (sql: string, text: string) => sql.split(text).length - 1;

describe('wyszukiwanie tekstowe pism', () => {
    it('obejmuje odbiorców, podmioty kontraktu, miasto, kontrakt, projekt, sprawę i osobę', async () => {
        const sql = await sqlFor('Jarocin');
        for (const part of ['Letters.Number', 'Letters.Description', 'Cases.Name', 'Projects.OurId', 'Contracts.Number',
            'c_s.Name', 'e_s.Address', 'LastEventEditor.Surname'])
            expect(sql).toContain(`${part} LIKE '%Jarocin%'`);
        expect(sql).toContain('FROM Letters_Entities le_s');
        expect(sql).toContain('FROM Contracts_Entities ce_s');
    });

    it('każde słowo ma własne sprawdzenie odbiorców, a nadmiarowe odstępy nie tworzą słów', async () => {
        const sql = await sqlFor('  Alfa   Beta ');
        expect(count(sql, 'FROM Letters_Entities le_s')).toBe(2);
        expect(sql).not.toContain("'%%'");
    });

    it('znaki specjalne i apostrof są zwykłym tekstem', async () => {
        const sql = await sqlFor("100% O'Neil");
        expect(sql).not.toContain("LIKE '%100%%'");
        expect(sql).toContain("O\\'Neil");
    });

    it('sam odstęp nie zawęża listy', async () => {
        expect(await sqlFor('   ')).not.toContain('le_s');
    });
});
