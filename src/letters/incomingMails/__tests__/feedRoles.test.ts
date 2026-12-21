jest.mock('../../../tools/ToolsDb', () => ({ pool: { query: jest.fn() }, getQueryCallbackAsync: jest.fn() }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../../../persons/projectAssignments/ProjectAssignmentRepository');

import MailboxController from '../../../mailboxes/MailboxController';
import ProjectAssignmentRepository from '../../../persons/projectAssignments/ProjectAssignmentRepository';
import projectScopedPolicy from '../../../setup/Sessions/projectScopedPolicy';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import DeliveryController from '../../mailDispatches/DeliveryController';
import { feedLetter } from '../FeedController';

async function throughPolicy(systemRoleName: SystemRoleName, method: string, path: string, projects = ['A']) {
    const user = { enviId: 8, systemRoleName } as UserData;
    const req: any = { method, path, session: { userData: user } };
    const next = jest.fn();
    const res: any = { status: jest.fn().mockReturnThis(), send: jest.fn() };
    (ProjectAssignmentRepository.getDataScopeProjectOurIds as jest.Mock).mockResolvedValue(projects);
    await projectScopedPolicy(req, res, next);
    expect(next).toHaveBeenCalledWith();
    return { user, scope: req.projectScope };
}

test.each(Object.values(SystemRoleName))('GET pisma po kontroli roli %s', async role => {
    for (const id of ['abc', '-1', '0', '01', '9007199254740992', '7']) {
        const { user, scope } = await throughPolicy(role, 'GET', '/correspondenceFeed/letters/' + id);
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValue([]);
        await expect(feedLetter(user, scope, id)).rejects.toMatchObject({ status: id === '7' ? 404 : 400 });
    }
});

describe('widoczność zlecenia po kontroli roli', () => {
    const box = { id: 5, address: 'a@example.org', projectId: 2, contractId: null };
    const previous = process.env.MAIL_DISPATCH_MAILBOX_IDS;
    const query = ToolsDb.pool.query as jest.Mock;
    const read = ToolsDb.getQueryCallbackAsync as jest.Mock;
    const actor = (method: string, path: string, projects = ['A']) =>
        throughPolicy(SystemRoleName.ENVI_COOPERATOR, method, path, projects);
    const denied = { status: 404, message: 'Nie znaleziono zlecenia lub powiązania.' };
    const row = { Id: 2, LetterId: 7, State: 'SENT', MailboxId: 5, FromAddress: box.address,
        Attachments: '[]', ToAddresses: '[{"address":"a@example.org"}]', CcAddresses: '[]',
        Warnings: '[]', RejectedRecipients: '[]', BodyText: 'treść', Subject: 'temat', Version: 1,
        SentAt: new Date(5000), DeliveryTime: new Date(1000) };
    let project: string;
    let missingEntity: number | undefined;
    let dispatch: typeof row & { RepliesToLetterId?: number };
    let controller: DeliveryController;

    beforeEach(() => {
        controller = new DeliveryController();
        process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
        project = 'A';
        missingEntity = undefined;
        dispatch = { ...row };
        read.mockReset().mockImplementation(async (sql: string, _: unknown, args: number[]) => {
            if (sql.includes('FROM Mailboxes b')) return [box];
            if (sql.includes('SELECT DISTINCT c.ProjectOurId')) return [{ ProjectOurId: 'A' }];
            if (sql.includes('FROM Persons')) return [{ name: 'Jan' }];
            if (sql.includes('FROM Letters_Entities le')) return [];
            if (sql.includes('FROM Letters l WHERE')) {
                expect(sql).toContain('Letters.Id=l.Id');
                expect(sql).toContain('JOIN Letters_Entities ON');
                expect(sql).toContain("Contracts.ProjectOurId IN ('A'");
                const id = sql.includes('WHERE l.IsOur=0') ? 8 : args[0];
                const projects = sql.match(/Projects\.OurId IN \(([^)]+)\)/)?.[1];
                return id !== missingEntity && projects?.includes("'" + project + "'") ? [{ id, isOur: id === 7, number: '42' }] : [];
            }
            throw new Error(sql);
        });
        query.mockReset().mockImplementation(async (sql: string) => {
            if (sql.includes('FROM MailDispatchAttempts WHERE DispatchId')) return [[{ attempt: 1 }]];
            if (!sql.startsWith('SELECT d.*')) throw new Error(sql);
            // Nawet dla niewidocznego pisma zwróć zlecenie do sprawdzenia przez kontroler.
            return [[{ ...dispatch }]];
        });
    });
    afterEach(() => {
        if (previous === undefined) delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
        else process.env.MAIL_DISPATCH_MAILBOX_IDS = previous;
    });

    test.each(['projekt B', 'brak podmiotu L'])('%s blokuje treść, historię i zapis', async reason => {
        if (reason === 'projekt B') project = 'B';
        else missingEntity = 7;
        const path = '/mailDispatches/2';
        const details = async (projects?: string[]) => controller.details(await actor('GET', path, projects), 2);
        const create = async (projects?: string[]) => controller.createDraft(await actor('POST', '/mailDispatch', projects), { letterId: 7 });
        await expect(details()).rejects.toMatchObject(denied);
        await expect(create()).rejects.toMatchObject(denied);
        await expect(controller.list(await actor('POST', '/mailDispatches'), { letterId: 7 })).resolves.toEqual([]);
        await expect(controller.save(await actor('PUT', path), 2, {})).rejects.toMatchObject(denied);
        await expect(controller.remove(await actor('DELETE', path), 2, 1)).rejects.toMatchObject(denied);
        await expect(controller.files(await actor('GET', path + '/files'), 2)).rejects.toMatchObject(denied);
        await expect(controller.preview(await actor('GET', path + '/attachments/0/content'), 2, '0', 1)).rejects.toMatchObject(denied);
        await expect(controller.send(await actor('POST', path + '/send'), 2, {})).rejects.toMatchObject(denied);
        await expect(controller.resolve(await actor('POST', path + '/resolve'), 2, {})).rejects.toMatchObject(denied);
        await expect(controller.retryCopy(await actor('POST', path + '/copy'), 2)).rejects.toMatchObject(denied);
        query.mockResolvedValueOnce([[]]); // Brak konfliktu, próba utworzenia nowego szkicu.
        await expect(create()).rejects.toMatchObject(denied);
        expect(query.mock.calls.every(([sql]) => sql.startsWith('SELECT d.*'))).toBe(true);
        expect(read.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
        missingEntity = undefined;
        const data = { id: 2, bodyText: 'treść', to: [{ address: box.address }], cc: [], sentAt: row.SentAt };
        const projects = reason === 'projekt B' ? ['A', 'B'] : ['A'];
        await expect(details(projects)).resolves.toMatchObject({ ...data, attempts: [{ attempt: 1 }] });
        await expect(create(projects)).resolves.toMatchObject(data);
    });

    test('odpowiedź bez podmiotu blokuje szkic, zmianę i zwrot po konflikcie unikalności', async () => {
        const a = await actor('POST', '/mailDispatches');
        missingEntity = 8;
        dispatch = { ...row, State: 'DRAFT', RepliesToLetterId: 8 };
        await expect(controller.list(a, { letterId: 7 })).resolves.toEqual([]);
        await expect(controller.list(a, {})).resolves.toEqual([]);
        await expect(controller.details(await actor('GET', '/mailDispatches/2'), 2)).rejects.toMatchObject(denied);
        const post = await actor('POST', '/mailDispatch');
        query.mockResolvedValueOnce([[]]).mockRejectedValueOnce({ code: 'ER_DUP_ENTRY' });
        await expect(controller.createDraft(post, { letterId: 7 })).rejects.toMatchObject(denied);
        expect(query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'))).toEqual([
            [expect.any(String), [expect.objectContaining({ RepliesToLetterId: null })]],
        ]);
        delete dispatch.RepliesToLetterId;
        await expect(controller.save(await actor('PUT', '/mailDispatches/2'), 2, { version: 1, repliesToLetterId: 8 }))
            .rejects.toMatchObject(denied);
        expect(query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
        missingEntity = undefined;
        dispatch.RepliesToLetterId = 8;
        await expect(controller.list(a, { letterId: 7 })).resolves.toMatchObject([{ id: 2 }]);
    });

    test('PUT nie dołącza niewidocznego pisma do odpowiedzi', async () => {
        missingEntity = 7;
        query.mockResolvedValueOnce([[{ ...row, LetterId: null, Kind: 'REPLY', State: 'DRAFT' }]]);
        await expect(controller.save(await actor('PUT', '/mailDispatches/2'), 2, { version: 1, letterId: 7 }))
            .rejects.toMatchObject(denied);
        expect(query).toHaveBeenCalledTimes(1);
    });

    test('podsumowanie sprawdza widoczność obu pism, adres skrzynki i czas bieżącej próby', async () => {
        const a = await actor('POST', '/mailDispatches');
        query.mockResolvedValueOnce([[{ ...row, FromAddress: 'old@example.org' }, { ...row }]]);
        expect(await controller.list(a, { letterId: 7 })).toMatchObject([
            { id: 2, sentAt: row.DeliveryTime, to: [{ address: box.address }], cc: [] },
        ]);
        const [sql, params] = query.mock.calls[0];
        expect(params).toEqual([7]);
        for (const field of ['LetterId', 'RepliesToLetterId']) expect(sql).toContain('Letters.Id=d.' + field);
        expect(sql.match(/JOIN Letters_Entities ON/g)).toHaveLength(2);
        expect(sql.match(/Projects.OurId IN \('A'\)/g)).toHaveLength(2);
        expect(sql.match(/Contracts.ProjectOurId IN \('A'\)/g)).toHaveLength(2);
        expect(sql).toContain("d.State<>'DRAFT' OR d.RepliesToLetterId IS NULL OR EXISTS");
        expect(sql).toMatch(/COALESCE\(\(SELECT a.FinishedAt[\s\S]*'ACCEPTED','PARTIAL'\)\),d.SentAt\)/);
    });
});

test('zmiana widoczności przez rolę i kontroler zmienia oba odczyty wątku', async () => {
    const { default: CorrespondenceController } = await import('../CorrespondenceController');
    const { default: Repository, hiddenMailSql } = await import('../CorrespondenceRepository');
    const { correspondenceFeed } = await import('../FeedController');
    const { user, scope } = await throughPolicy(SystemRoleName.ENVI_COOPERATOR, 'POST', '/correspondenceMessages/7/hide');
    const repo = new Repository();
    const readableMailboxIds = async () => [5];
    const controller = new CorrespondenceController({ repo, readableMailboxIds } as any);
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
    const date = '2026-07-01T00:00:00.000Z';
    let hidden = false;
    let linked = false;
    const writes: number[][] = [];
    const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
    query.mockImplementation(async (sql: string, _: unknown, args: number[]) => {
        if (sql.startsWith('UPDATE IncomingMails')) {
            expect(sql).toContain('mm.DeletedAt IS NULL');
            if (hidden === !!args[0] || (linked && args[0] && sql.includes('Letters l WHERE l.IncomingMailId=im.Id')))
                return { affectedRows: 0 };
            hidden = !!args[0];
            expect(sql).toContain(hidden ? 'HiddenAt=UTC_TIMESTAMP(3)' : 'RestoredAt=UTC_TIMESTAMP(3)');
            writes.push(args);
            return { affectedRows: 1 };
        }
        const excluded = hidden && !linked;
        if (sql.startsWith('WITH ')) {
            expect(sql).toContain(hiddenMailSql);
            const onlyHidden = sql.includes('WHERE ' + hiddenMailSql);
            const ids = onlyHidden ? (excluded ? [7] : []) : (excluded ? [6] : [7, 6]);
            const letters = linked && !onlyHidden ? [{ id: 9, kind: 'letter', mailId: 7, inScope: 1, textMatch: 1, data: {} }] : [];
            const mails = ids.map(id => ({ id, kind: 'mail', inScope: 1, textMatch: 1, active: 1, attention: 1,
                date: id === 7 ? date : '2026-06-30T00:00:00.000Z', thread: 't', data: { subject: 's' }, hiddenBy: 8, hiddenAt: hidden ? date : null }));
            return [...letters, ...mails];
        }
        if (sql.startsWith('SELECT t.*')) {
            expect(sql).toContain('WHERE NOT ' + hiddenMailSql);
            return [{ id: excluded ? 6 : 7, date, messagesInThread: excluded ? 1 : 2 }];
        }
        if (sql.includes('im.Id = 7')) return [{ id: 7 }];
        return [];
    });
    const check = async (count: number) => {
        const expected = [{ messagesInThread: count }];
        for (const filter of ['ALL', 'MAIL', 'ATTENTION'])
            expect((await correspondenceFeed(user, scope, { filter })).rows).toMatchObject(expected);
        expect(await controller.list(user, scope, { orConditions: [{ folder: 'INBOX' }] })).toMatchObject(expected);
        expect((await correspondenceFeed(user, scope, { filter: 'HIDDEN' })).rows)
            .toMatchObject(count === 1 ? [{ id: 7, hiddenBy: 8, hiddenAt: date }] : []);
    };
    await check(2);
    for (const hide of [true, false]) {
        await controller.setHidden(user, 7, hide);
        await expect(controller.setHidden(user, 7, hide)).rejects.toMatchObject({ status: 409 });
        await check(hide ? 1 : 2);
    }
    expect(writes).toEqual([[1, 8, 7, 1], [0, 8, 7, 0]]);
    linked = true;
    await expect(controller.setHidden(user, 7, true)).rejects.toMatchObject({ status: 409 });
    linked = false;
    await controller.setHidden(user, 7, true);
    linked = true;
    const remaining = { kind: 'mail', id: 6, messagesInThread: 1 };
    expect((await correspondenceFeed(user, scope, { filter: 'ALL' })).rows)
        .toMatchObject([{ kind: 'letter', id: 9, envelope: { id: 7 } }, remaining]);
    for (const filter of ['MAIL', 'ATTENTION'])
        expect((await correspondenceFeed(user, scope, { filter })).rows).toMatchObject([remaining]);
    expect((await correspondenceFeed(user, scope, { filter: 'HIDDEN' })).rows).toEqual([]);
    expect(await controller.list(user, scope, { orConditions: [{ folder: 'INBOX' }] })).toMatchObject([{ messagesInThread: 2 }]);
});
