jest.mock('../../../tools/ToolsDb', () => ({ pool: { query: jest.fn() }, getQueryCallbackAsync: jest.fn() }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../../../persons/projectAssignments/ProjectAssignmentRepository');

import MailboxController from '../../../mailboxes/MailboxController';
import ProjectAssignmentRepository from '../../../persons/projectAssignments/ProjectAssignmentRepository';
import projectScopedPolicy from '../../../setup/Sessions/projectScopedPolicy';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import MailDispatchController from '../../mailDispatches/MailDispatchController';
import { feedLetter } from '../FeedController';

async function throughPolicy(systemRoleName: SystemRoleName, method: string, path: string) {
    const user = { enviId: 8, systemRoleName } as UserData;
    const req: any = { method, path, session: { userData: user } };
    const next = jest.fn();
    const res: any = { status: jest.fn().mockReturnThis(), send: jest.fn() };
    (ProjectAssignmentRepository.getDataScopeProjectOurIds as jest.Mock).mockResolvedValue(['A']);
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

test('podsumowanie po kontroli roli sprawdza oba projekty, podmiot, odpowiedź szkicu i dostęp wysyłki', async () => {
    const actor = await throughPolicy(SystemRoleName.ENVI_COOPERATOR, 'POST', '/mailDispatches');
    const previous = process.env.MAIL_DISPATCH_MAILBOX_IDS;
    try {
        process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
        const read = ToolsDb.getQueryCallbackAsync as jest.Mock;
        const box = { id: 5, address: 'a@example.org', projectId: 1 };
        read.mockImplementation(async (sql: string) => {
            if (sql.includes('FROM Mailboxes b')) return [box];
            if (sql.includes('SELECT DISTINCT c.ProjectOurId')) return [{ ProjectOurId: 'A' }];
            if (sql.includes('FROM Letters l WHERE')) return [{ isOur: true }];
            throw new Error(sql);
        });
        const query = ToolsDb.pool.query as jest.Mock;
        const list = () => new MailDispatchController().list(actor, { letterId: 7 });
        query.mockResolvedValueOnce([[]]);
        expect(await list()).toEqual([]);
        const [sql, params] = query.mock.calls[0];
        expect(params).toEqual([7]);
        for (const field of ['LetterId', 'RepliesToLetterId']) {
            expect(sql).toContain('Letters.Id=d.' + field);
        }
        expect(sql.match(/JOIN Letters_Entities ON/g)).toHaveLength(2);
        expect(sql.match(/Projects.OurId IN \('A'\)/g)).toHaveLength(2);
        expect(sql.match(/Contracts.ProjectOurId IN \('A'\)/g)).toHaveLength(2);
        expect(sql).toContain("d.State<>'DRAFT' OR d.RepliesToLetterId IS NULL OR EXISTS");
        expect(sql).toMatch(/COALESCE\(\(SELECT a.FinishedAt[\s\S]*'ACCEPTED','PARTIAL'\)\),d.SentAt\)/);
        const row = { Id: 2, LetterId: 7, State: 'SENT', MailboxId: 5, FromAddress: box.address,
            Attachments: '[]', ToAddresses: '["a@example.org"]', CcAddresses: '[]',
            SentAt: new Date(5000), DeliveryTime: new Date(1000) };
        query.mockResolvedValueOnce([[{ ...row, FromAddress: 'old@example.org' }, { ...row }]]);
        expect(await list()).toMatchObject([{ id: 2, sentAt: new Date(1000), to: ['a@example.org'], cc: [] }]);
    } finally {
        if (previous === undefined) delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
        else process.env.MAIL_DISPATCH_MAILBOX_IDS = previous;
    }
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
            return ids.map(id => ({ id, kind: 'mail', inScope: 1, textMatch: 1, active: 1, attention: 1,
                date, thread: 't', data: { subject: 's' }, hiddenBy: 8, hiddenAt: hidden ? date : null }));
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
    await check(2);
});
