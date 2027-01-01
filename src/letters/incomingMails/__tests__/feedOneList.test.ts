jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../../LettersController', () => ({ __esModule: true, default: { find: jest.fn() } }));
import MailboxController from '../../../mailboxes/MailboxController';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import LettersController from '../../LettersController';
import { correspondenceFeed, feedRequest } from '../FeedController';
import { Candidate, feedPage, FeedRequest, Links } from '../feedPage';

const date = (day: number) => `2026-07-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const common = { inScope: 1, textMatch: 1 };
const letter = (id: number, isOur: number, day: number, links: Links = {}, mailId: number | null = null): Candidate => ({
    ...common, kind: 'letter', id, mailId, links: { project: 1, ...links },
    data: { number: 'P-' + id, description: '', isOur, status: null, registrationDate: date(day).slice(0, 10), creationDate: null } });
const mail = (id: number, direction: 'IN' | 'OUT', day: number, links: Links = {}, thread = 't' + id): Candidate => ({
    ...common, kind: 'mail', id, date: date(day), thread, attention: 0, active: 1, links,
    data: { subject: '', from: 'a', snippet: '', mailboxId: 5, direction, letters: links.regarding ? [{ id: links.regarding, number: '', role: 'ABOUT' }] : [] } });
const dispatch = (id: number, state: 'DRAFT' | 'SENT', day: number, links: Links = {}): Candidate => ({
    ...common, kind: 'dispatch', id, date: date(day), copyId: null, numberMatch: 0, links,
    data: { subject: '', mailboxId: 5, state, copyState: 'NONE', createdBy: 8, author: 'A', letterId: links.letter ?? null, regardingLetterId: links.regarding } });
const page = (rows: Candidate[], request: Partial<FeedRequest>) => feedPage(rows, { filter: 'ALL', ...request }, 8, true);
const keys = (rows: Candidate[], request: Partial<FeedRequest>) => page(rows, request).rows.map(row => row.key);

const all = [letter(1, 1, 1), letter(2, 0, 2), mail(3, 'IN', 3), mail(4, 'OUT', 4), dispatch(5, 'DRAFT', 5), dispatch(6, 'SENT', 6)];

test('kierunek: szkic nie jest wychodzący, a wątek z naszą odpowiedzią zostaje w przychodzących', () => {
    expect(keys(all, { direction: 'OUT' })).toEqual(['dispatch:6', 'mail:4', 'letter:1']);
    expect(keys(all, { direction: 'IN' })).toEqual(['mail:3', 'letter:2']);
    expect(keys([mail(3, 'IN', 3, {}, 't'), mail(4, 'OUT', 4, {}, 't')], { direction: 'IN' })).toEqual(['mail:3']);
});

test('daty maili liczą się w czasie polskim, a filtr samych pism wyklucza maile', () => {
    const late = { ...mail(3, 'IN', 3), date: '2026-07-03T22:30:00.000Z' } as Candidate;
    expect(keys([late], { dateFrom: '2026-07-04', dateTo: '2026-07-04' })).toEqual(['mail:3']);
    expect(keys([late], { dateTo: '2026-07-03' })).toEqual([]);
    for (const request of [{ statuses: ['Wysłany'] }, { entityIds: [1] }, { documentation: 'APPROVED' as const }])
        expect(keys(all, request)).toEqual(['letter:2', 'letter:1']);
});

test('maile bez pisma pomijają pisma oraz maile i szkice o piśmie', () => {
    expect(keys([...all, mail(7, 'IN', 7, { regarding: 1 }), dispatch(8, 'DRAFT', 8, { regarding: 1 })], { withoutLetter: true }))
        .toEqual(['dispatch:6', 'dispatch:5', 'mail:4', 'mail:3']);
});

test('liczba wyników obejmuje wszystkie strony', () => {
    const rows = Array.from({ length: 60 }, (_, i) => letter(i + 1, 1, 1));
    const first = page(rows, {});
    expect(first).toMatchObject({ total: 60 });
    expect(page(rows, { cursor: first.nextCursor! })).toMatchObject({ total: 60, nextCursor: null });
});

describe('powiązane', () => {
    const rows = [
        letter(1, 0, 1, { cases: '10' }), // pytanie
        letter(2, 1, 5, { cases: '10,11', related: ' P-1 ' }, 20), // nasza odpowiedź wysłana mailem 20
        mail(20, 'OUT', 5, {}, 'watek'),
        mail(21, 'IN', 6, {}, 'watek'), // odpowiedź na ten mail
        mail(22, 'IN', 7, { regarding: 2 }), // mail o piśmie, bez własnej sprawy
        dispatch(23, 'DRAFT', 8, { regarding: 2 }),
        letter(3, 1, 9, { cases: '10' }), // ta sama sprawa, bez powiązania
        letter(4, 1, 10, { cases: '12' }), // inna sprawa
        letter(5, 1, 11, { cases: '12', project: 2, related: 'P-1' }), // ten sam numer w innym projekcie
        mail(24, 'IN', 12, { cases: 10 }),
    ];
    const related = (kind: 'letter' | 'mail' | 'dispatch', id: number, mode: 'CASE' | 'DIRECT') => page(rows, { related: { kind, id, mode } });
    test('cała sprawa idzie od najstarszej, z mailami pism i bez innych spraw', () => {
        const result = related('letter', 1, 'CASE');
        expect(result.rows.map(row => row.key)).toEqual(['letter:1', 'letter:2', 'mail:22', 'dispatch:23', 'letter:3', 'mail:24']);
        expect(result.relatedCounts).toEqual({ CASE: 6, DIRECT: 2 });
    });
    test('bezpośrednio: odpowiedzi w obie strony, wątek koperty, maile i szkice o piśmie', () => {
        expect(related('letter', 2, 'DIRECT').rows.map(row => row.key)).toEqual(['letter:1', 'letter:2', 'mail:21', 'mail:22', 'dispatch:23']);
        expect(related('mail', 21, 'DIRECT').rows.map(row => row.key)).toEqual(['letter:2', 'mail:21']);
    });
    test('mail bez sprawy bierze sprawę swojego pisma', () => {
        expect(related('mail', 22, 'CASE').rows.map(row => row.key)).toContain('letter:3');
    });
    test('niewidoczna pozycja nie ma powiązanych', () => {
        expect(related('letter', 99, 'CASE')).toMatchObject({ rows: [], total: 0 });
    });
    test('kolejna strona od najstarszej nie gubi ani nie powtarza', () => {
        const many = Array.from({ length: 70 }, (_, i) => letter(i + 1, 1, 1 + (i % 28), { cases: '1' }));
        const request = { related: { kind: 'letter' as const, id: 1, mode: 'CASE' as const } };
        const first = page(many, request);
        const second = page(many, { ...request, cursor: first.nextCursor! });
        expect(new Set([...first.rows, ...second.rows].map(row => row.key)).size).toBe(70);
        expect(second.rows).toHaveLength(20);
    });
});

test.each([{ direction: 'X' }, { statuses: 'Wysłany' }, { statuses: [5] }, { entityIds: ['a'] }, { dateFrom: '2026-02-31' }, { documentation: 'X' },
    { related: { kind: 'x', id: 1, mode: 'CASE' } }, { related: { kind: 'mail', id: 0, mode: 'CASE' } }, { related: { kind: 'mail', id: 1 } }])(
    'błędne kryteria %j', body => { expect(() => feedRequest(body)).toThrow(); });

test('powiązane pomijają pozostałe filtry', () => {
    expect(feedRequest({ filter: 'MAIL', dateFrom: '2026-01-01', searchText: 'x', related: { kind: 'mail', id: '3', mode: 'CASE' } }))
        .toEqual({ filter: 'ALL', related: { kind: 'mail', id: 3, mode: 'CASE' } });
});

describe('trasa listy', () => {
    const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
    const user = (systemRoleName: SystemRoleName) => ({ enviId: 8, systemRoleName } as UserData);
    beforeEach(() => {
        query.mockReset();
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
        (LettersController.find as jest.Mock).mockReset().mockResolvedValue([{ id: 1, number: 'P-1' }]);
    });
    test('szuka pism warunkiem rejestru i oddaje pismo z rejestru, a mailowi kontrakt z aliasem i sprawę', async () => {
        const withIds = mail(3, 'IN', 3);
        Object.assign(withIds.data, { contextContractId: 30, contextCaseId: 40, projectOurId: 'PR' });
        query.mockImplementation(async (sql: string) => sql.startsWith('SET STATEMENT') ? [letter(1, 1, 1), withIds]
            : sql.includes('FROM Contracts c') ? [{ id: 30, number: 'K/1', alias: 'SUW', _type: '{"name":"Żółty"}', _contractors: '[{"id":1,"shortName":"Wodrem"}]' }]
            : sql.includes('FROM Cases') ? [{ id: 40, number: 2, name: null, typeName: 'Raporty', folderNumber: '02', isUnique: 0, milestoneType: 'Nadzór' }]
            : [{ id: 3, attachments: '[{"inline":true},{"inline":false}]' }]);
        const result = await correspondenceFeed(user(SystemRoleName.ENVI_EMPLOYEE), undefined, { searchText: 'Jan Kowalski', dateFrom: '2026-07-01' });
        const sql = query.mock.calls[0][0];
        for (const part of ['Entities', 'c_s.Name', 'LastEventEditor.Surname']) expect(sql).toContain(part);
        for (const word of ['Jan', 'Kowalski']) expect(sql).toContain(`im.Body LIKE '%${word}%'`);
        expect(sql).toContain("Letters.CreationDate >= '2026-07-01'");
        expect(result.rows).toMatchObject([
            { key: 'mail:3', context: { projectOurId: 'PR', attachmentCount: 1, case: { _displayNumber: 'S02', _type: { name: 'Raporty' } },
                contract: { number: 'K/1', alias: 'SUW', _contractors: [{ shortName: 'Wodrem' }] } } },
            { key: 'letter:1', item: { number: 'P-1' } },
        ]);
        expect(result).toMatchObject({ total: 2, attentionCount: 0 });
    });
    test('bez dostępu do poczty nie ma maili, szkiców ani liczników, także w powiązanych', async () => {
        query.mockResolvedValue([letter(1, 1, 1, { cases: '10' })]);
        const result = await correspondenceFeed(user(SystemRoleName.EXTERNAL_USER), undefined, { related: { kind: 'letter', id: 1, mode: 'CASE' } });
        expect(query.mock.calls[0][0]).not.toMatch(/MailboxMessages|FROM MailDispatches d JOIN boxes|im\.Body|d\.BodyText/);
        expect(result.rows.map(row => row.key)).toEqual(['letter:1']);
        for (const field of ['myDraftCount', 'draftCount', 'attentionCount']) expect(result).not.toHaveProperty(field);
    });
});
