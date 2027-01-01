jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), makeOrGroupsConditions: () => '1' }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../feedContext', () => ({ withContext: async (rows: unknown[]) => rows }));
jest.mock('../myProjects', () => ({ myProjects: jest.fn() }));
import MailboxController from '../../../mailboxes/MailboxController';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import CorrespondenceController from '../CorrespondenceController';
import { correspondenceFeed, reviewLetter } from '../FeedController';
import { Candidate, feedPage } from '../feedPage';
import { myProjects } from '../myProjects';

const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
const boxes = MailboxController.readableMailboxIds as jest.Mock;
const mine = myProjects as jest.Mock;
const user = (systemRoleName = SystemRoleName.ENVI_EMPLOYEE) => ({ enviId: 8, systemRoleName } as UserData);
const letter = (id: number, attention: number, mailId: number | null = null): Candidate => ({ kind: 'letter', id, mailId, inScope: 1, textMatch: 1, attention,
    data: { number: 'P-' + id, description: '', isOur: 0, status: null, registrationDate: '2026-07-01', creationDate: null } });
const mail = (id: number, extra = {}): Candidate => ({ kind: 'mail', id, date: '2026-07-01T12:00:00.000Z', thread: 't' + id, attention: 1, active: 1, inScope: 1, textMatch: 1,
    data: { subject: 's', from: 'a', snippet: '', mailboxId: 5, direction: 'IN' }, ...extra });
const keys = (rows: Candidate[], extra = {}) => feedPage(rows, { filter: 'ATTENTION', ...extra }, 8, true).rows.map(row => row.key).sort();

beforeEach(() => { query.mockReset().mockResolvedValue([]); boxes.mockReset().mockResolvedValue([5]); mine.mockReset(); });

test('kolejka łączy maile i pisma czekające na odpowiedź, „Tylko pisma” zostawia pisma', () => {
    const rows = [letter(1, 1), letter(2, 0), mail(7), mail(8, { attention: 0 })];
    expect(keys(rows)).toEqual(['letter:1', 'mail:7']);
    expect(keys(rows, { onlyLetters: true })).toEqual(['letter:1']);
});
test('koperta pisma spoza zawężenia nie staje się osobnym mailem', () => {
    expect(keys([mail(7, { carried: 1 })], { filter: 'ALL' })).toEqual([]);
});
test('kolejka i jej licznik pomijają zakres dat, lista go zachowuje', async () => {
    await correspondenceFeed(user(), undefined, { filter: 'ALL', dateFrom: '2026-07-01' });
    const [list, count] = query.mock.calls.map(([sql]) => sql as string);
    expect(list).toContain("'2026-07-01'");
    expect(count).not.toContain("'2026-07-01'");
    query.mockClear();
    await correspondenceFeed(user(), undefined, { filter: 'ATTENTION', dateFrom: '2026-07-01' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).not.toContain("'2026-07-01'");
});
test('„Moje projekty” zawężają pisma i skrzynki; bez projektów widać wszystkie i ekran o tym wie', async () => {
    mine.mockResolvedValue(['A', 'B']);
    expect(await correspondenceFeed(user(), undefined, { mine: true })).not.toHaveProperty('mineEmpty');
    expect(query.mock.calls[0][0]).toContain("Contracts.ProjectOurId IN ('A', 'B')");
    expect(query.mock.calls[0][0]).toContain("COALESCE(p.OurId, k.ProjectOurId) IN ('A', 'B')");
    mine.mockResolvedValue(undefined);
    expect(await correspondenceFeed(user(), undefined, { mine: true })).toMatchObject({ mineEmpty: true });
    mine.mockClear();
    await correspondenceFeed(user(), undefined, { mine: true, projectOurId: 'C' });
    expect(mine).not.toHaveBeenCalled();
});
test('stan skrzynek zna „Moje projekty”', async () => {
    mine.mockResolvedValue(['A']);
    const syncableInScope = jest.fn(async () => []);
    const controller = new CorrespondenceController({ repo: { syncableInScope, syncStates: async () => [] }, readableMailboxIds: async () => [5] } as any);
    await controller.status(user(), { mine: true });
    expect(syncableInScope).toHaveBeenCalledWith([5], { projectOurIds: ['A'] });
    await controller.status(user(), {});
    expect(syncableInScope).toHaveBeenLastCalledWith([5], {});
});
test('„Przejrzane”: pismo tylko dla osoby z kolejką i z dostępem do pisma', async () => {
    query.mockImplementation(async (sql: string) => sql.startsWith('SET STATEMENT') ? [letter(1, 1)] : { affectedRows: 1 });
    await expect(reviewLetter(user(), undefined, '1', true)).resolves.toEqual({ id: 1, reviewed: true });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE Letters SET ReviewedBy=?'), undefined, [8, 1]);
    query.mockClear();
    await expect(reviewLetter(user(), undefined, '2', true)).rejects.toMatchObject({ status: 404 });
    boxes.mockResolvedValue([]);
    await expect(reviewLetter(user(), undefined, '1', true)).rejects.toMatchObject({ status: 403 });
    await expect(reviewLetter(user(SystemRoleName.EXTERNAL_USER), undefined, '1', true)).rejects.toMatchObject({ status: 403 });
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE'))).toEqual([]);
});
test('„Przejrzane”: obca wiadomość to 404, już przejrzana to nadal sukces', async () => {
    const repo = { setReviewed: jest.fn(async () => false), visibleMessage: jest.fn(async (id: number) => id === 7 ? { id } : undefined) };
    const controller = new CorrespondenceController({ repo, readableMailboxIds: async () => [5] } as any);
    await expect(controller.setReviewed(user(), 7, true)).resolves.toEqual({ id: 7, reviewed: true });
    await expect(controller.setReviewed(user(), 9, true)).rejects.toMatchObject({ status: 404 });
    expect(repo.setReviewed).toHaveBeenCalledWith(7, [5], 8, true, user());
});
test('mail przypisany do sprawy z tablicy nie czeka w kolejce, a listy spraw nie liczą kolejki', async () => {
    await correspondenceFeed(user(), undefined, { filter: 'ATTENTION' });
    expect(query.mock.calls[0][0]).toContain('FROM Topics_Mails tm');
    query.mockClear();
    expect(await correspondenceFeed(user(), undefined, { topicId: 3 })).not.toHaveProperty('attentionCount');
    // Reguły spraw łączą pozycje między sobą, więc potrzebują wszystkich pism, nie tylko pasujących.
    const letters = (sql: string) => sql.match(/accessibleLettersHits AS \([^]*?GROUP BY Letters\.Id/)![0];
    const topicSql = query.mock.calls.map(([sql]) => sql as string).find(sql => sql.includes('accessibleLetters'))!;
    expect(letters(topicSql)).not.toContain('sentCopies');
    expect(letters(topicSql).split('WHERE')[1]).not.toMatch(/Letters\.CreationDate|Wymaga odpowiedzi/);
    // Kolejka zawęża pisma już przy ich zbieraniu, więc nie składa całego rejestru.
    query.mockClear();
    await correspondenceFeed(user(), undefined, { filter: 'ATTENTION' });
    expect(letters(query.mock.calls[0][0]).split('WHERE').slice(1).join()).toContain("Letters.Status='Wymaga odpowiedzi'");
});
