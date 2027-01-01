jest.mock('../feedContext', () => ({ withContext: async (rows: unknown[]) => rows }));
jest.mock('../../../tools/ToolsDb', () => ({ pool: { query: jest.fn() }, transaction: jest.fn(), getQueryCallbackAsync: jest.fn() }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../../../repositories/NamedLockRepository', () => class {
    async tryLock() { return { conn: { query: async () => [[]] }, release: jest.fn() }; }
});
jest.mock('../../../persons/projectAssignments/ProjectAssignmentRepository');

import MailboxController from '../../../mailboxes/MailboxController';
import ProjectAssignmentRepository from '../../../persons/projectAssignments/ProjectAssignmentRepository';
import projectScopedPolicy from '../../../setup/Sessions/projectScopedPolicy';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import DeliveryController from '../../mailDispatches/DeliveryController';
import { correspondenceFeed, feedLetter, withDraftCounts } from '../FeedController';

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

test.each(Object.values(SystemRoleName))('sprawy z tablicy w liście tylko dla zespołu ENVI: %s', async role => {
    const team = [SystemRoleName.ADMIN, SystemRoleName.ENVI_MANAGER, SystemRoleName.ENVI_EMPLOYEE].includes(role);
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValue([]);
    for (const body of [{ topicId: 3 }, { contractId: 1, topics: 'NONE' }]) {
        const result = correspondenceFeed({ enviId: 8, systemRoleName: role } as UserData, { projectOurIds: ['A'] } as any, body);
        await (team ? expect(result).resolves.toMatchObject({ total: 0 }) : expect(result).rejects.toMatchObject({ name: 'ForbiddenError' }));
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
    test('P2.4 jeden odczyt dla rejestru wyłącznie w pilotażu i zakresie projektu', async () => {
        const { user, scope } = await actor('POST', '/contractsLetters');
        read.mockReset().mockResolvedValue([{ letterId: 7, total: 2 }]);
        expect(await withDraftCounts([{ id: 7 }, { id: 8 }], user, scope))
            .toEqual([{ id: 7, draftCount: 2 }, { id: 8, draftCount: 0 }]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(read.mock.calls[0][0]).toContain("d.MailboxId IN (5)");
        expect(read.mock.calls[0][0]).toContain("dk.ProjectOurId IN ('A'");
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([6]);
        expect(await withDraftCounts([{ id: 7 }], user, scope)).toEqual([{ id: 7 }]);
        expect(read).toHaveBeenCalledTimes(1);
    });
    test('P2.5 dane opisowe tylko z dostępnego kontekstu', async () => {
        const { user, scope } = await actor('POST', '/correspondenceFeed');
        read.mockReset().mockResolvedValue([]);
        await correspondenceFeed(user, scope, { filter: 'TRASH' });
        const sql = read.mock.calls[0][0];
        for (const fragment of ["'fromAddress',b.address", "'name',assigned.caseName", "'contractName',ctx.Name",
            "ctx.ProjectOurId IN ('A'", "'regardingLetterDescription',work.Description"]) expect(sql).toContain(fragment);
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
        await correspondenceFeed(user, scope, { filter: 'DRAFTS' });
        expect(read.mock.lastCall![0]).not.toContain('FROM MailDispatches d JOIN boxes');
    });
    let project: string;
    let sourceProject: string;
    let missingEntity: number | undefined;
    let dispatch: typeof row & { RepliesToLetterId?: number; ResolutionNote?: string };
    let controller: DeliveryController;

    beforeEach(() => {
        (ToolsDb.transaction as jest.Mock).mockImplementation(fn => fn({ query }));
        controller = new DeliveryController();
        process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
        project = sourceProject = 'A';
        missingEntity = undefined;
        dispatch = { ...row };
        read.mockReset().mockImplementation(async (sql: string, _: unknown, args: number[]) => {
            if (sql.includes('FROM Mailboxes b')) return [box];
            if (sql.includes('SELECT DISTINCT c.ProjectOurId')) return [{ ProjectOurId: 'A' }];
            if (sql.includes('FROM PersonProjects')) return [{ ProjectOurId: 'A' }];
            if (sql.includes('JOIN PersonAccounts')) return [{ isActive: 1, systemRoleName: 'ENVI_COOPERATOR' }];
            if (sql.includes('FROM Persons')) return [{ name: 'Jan' }];
            if (sql.includes('FROM Letters_Entities le')) return [];
            if (sql.startsWith('SELECT s.SourceType')) return [];
            if (sql.includes('FROM Letters l WHERE')) {
                expect(sql).toContain('Letters.Id=l.Id');
                expect(sql).toContain('JOIN Letters_Entities ON');
                expect(sql).toContain("Contracts.ProjectOurId IN ('A'");
                const id = sql.includes('WHERE l.IsOur=0') ? 8 : args[0];
                const projects = sql.match(/Projects\.OurId IN \(([^)]+)\)/)?.[1];
                return id !== missingEntity && projects?.includes("'" + (id === 8 ? sourceProject : project) + "'") ? [{ id, isOur: id === 7, number: '42' }] : [];
            }
            throw new Error(sql);
        });
        query.mockReset().mockImplementation(async (sql: string) => {
            if (sql.includes('FROM MailDispatchAttempts WHERE DispatchId')) {
                expect(sql).toContain('p.Id=ResolvedBy');
                return [[{ attempt: 1, resolvedByName: 'Jan Test', resolutionNote: dispatch.ResolutionNote }]];
            }
            if (!sql.startsWith('SELECT d.*')) throw new Error(sql);
            // Nawet dla niewidocznego pisma zwróć zlecenie do sprawdzenia przez kontroler.
            return [[{ ...dispatch }]];
        });
    });
    afterEach(() => {
        if (previous === undefined) delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
        else process.env.MAIL_DISPATCH_MAILBOX_IDS = previous;
    });

    test('lista po kontroli roli odróżnia kopię IN od skrzynki wysyłki i zachowuje próbę', async () => {
        const { user, scope } = await actor('POST', '/correspondenceFeed');
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5, 6]);
        const common = { date: new Date(), inScope: 1, textMatch: 1 };
        read.mockImplementationOnce(async (sql: string) => {
            expect(sql).toContain("'attempt',d.Attempt");
            expect(sql).toContain("'mailboxId',d.MailboxId");
            return [
                { ...common, kind: 'mail', id: 7, active: 1, thread: 't', data: { mailboxId: 6, direction: 'IN' } },
                { ...common, kind: 'dispatch', id: 2, copyId: 7,
                    data: JSON.stringify({ state: 'SENT', copyState: 'OK', mailboxId: 5, attempt: 3 }) },
            ];
        });
        expect((await correspondenceFeed(user, scope, {})).rows).toMatchObject([
            { id: 7, mail: { mailboxId: 6 }, delivery: { id: 2, mailboxId: 5, attempt: 3 } },
        ]);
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
        await expect(details(projects)).resolves.toMatchObject({ ...data, attempts: [{ attempt: 1, resolvedByName: 'Jan Test' }] });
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

    test('dane R tylko w sprawdzonym powiązaniu, również po zmianie źródła i odpięciu', async () => {
        sourceProject = 'B';
        const note = 'Pismo źródłowe nr 7093 (Id 8).\nDecyzja operatora';
        dispatch = { ...row, RepliesToLetterId: 8, ResolutionNote: note };
        const details = async (projects?: string[]) => controller.details(await actor('GET', '/mailDispatches/2', projects), 2);
        const decision = { resolutionNote: 'Decyzja operatora' };
        const hidden = { ...decision, repliesToLetterId: null, repliesToLetter: null };
        await expect(details()).resolves.toMatchObject({ ...hidden, attempts: [decision] });
        await expect(controller.createDraft(await actor('POST', '/mailDispatch'), { letterId: 7 })).resolves.toMatchObject(hidden);
        await expect(details(['A', 'B'])).resolves.toMatchObject({ ...decision, repliesToLetterId: 8, repliesToLetter: { number: '42' } });
        missingEntity = 8;
        await expect(details(['A', 'B'])).resolves.toMatchObject({ ...hidden, attempts: [decision] });
        dispatch.RepliesToLetterId = 9;
        await expect(details()).resolves.toMatchObject({ repliesToLetterId: 9, attempts: [decision] });
        delete dispatch.RepliesToLetterId;
        dispatch.State = 'DRAFT';
        await expect(details()).resolves.toMatchObject({ ...hidden, attempts: [decision] });
        expect(dispatch.ResolutionNote).toBe(note);
        expect(query.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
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
            if (hidden === !!args[0] || (linked && args[0] && sql.includes('Letters_Mails lk WHERE lk.IncomingMailId=im.Id')))
                return { affectedRows: 0 };
            hidden = !!args[0];
            expect(sql).toContain(hidden ? 'HiddenAt=UTC_TIMESTAMP(3)' : 'RestoredAt=UTC_TIMESTAMP(3)');
            writes.push(args);
            return { affectedRows: 1 };
        }
        const excluded = hidden && !linked;
        if (sql.startsWith('SET STATEMENT')) {
            expect(sql).toContain(hiddenMailSql);
            expect(sql).toContain('h.Id=im.HiddenBy');
            const onlyHidden = sql.includes('WHERE ' + hiddenMailSql);
            const ids = onlyHidden ? (excluded ? [7] : []) : (excluded ? [6] : [7, 6]);
            const letters = linked && !onlyHidden ? [{ id: 9, kind: 'letter', mailId: 7, inScope: 1, textMatch: 1, data: {} }] : [];
            const mails = ids.map(id => ({ id, kind: 'mail', inScope: 1, textMatch: 1, active: 1, attention: 1,
                date: id === 7 ? date : '2026-06-30T00:00:00.000Z', thread: 't', data: { subject: 's' }, hiddenBy: 8, hiddenByName: 'Jan Test', hiddenAt: hidden ? date : null }));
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
            .toMatchObject(count === 1 ? [{ id: 7, hiddenBy: 8, hiddenByName: 'Jan Test', hiddenAt: date }] : []);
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

test('czytelnik skrzynki B ze sprawą A widzi pismo i zmienia je dopiero z zakresem B', async () => {
    const { default: Controller } = await import('../CorrespondenceController');
    const { default: Repository } = await import('../CorrespondenceRepository');
    const repo = new Repository();
    const conn = { query: jest.fn(async (sql: string) => {
        if (sql.startsWith('SELECT IncomingMailId id FROM Letters_Mails')) return [linked ? [{ id: 3 }] : []];
        if (sql.startsWith('SELECT Id,Role role FROM Letters_Mails')) return [[{ Id: 1, role: 'CARRIES' }]];
        if (/^(INSERT INTO|DELETE FROM) Letters_Mails/.test(sql) && !sql.includes("Role='ABOUT'")) {
            writes.push(sql);
            linked = sql.startsWith('INSERT');
        }
        return [{ affectedRows: 1 }];
    }) };
    const controller = new Controller({ repo, readableMailboxIds: async () => [5],
        transaction: (work: any) => work(conn) } as any);
    const mail = { id: 3, subject: 'Korespondencja', date: new Date('2026-12-10T10:00:00Z'), attachments: null };
    const copy = { locationId: 10, mailboxId: 5, projectDbId: 50, incomingMailId: 3, direction: 'OUT',
        recipientAddresses: 'a@example.org', deletedAt: null };
    let linked = true;
    let sent = false;
    let lostUnderLock = false;
    const writes: string[] = [];
    const visible = (sql: string, alias: string) => {
        expect(sql).toContain('Letters.Id=' + alias + '.Id');
        expect(sql).toContain('JOIN Letters_Entities ON');
        expect(sql).toContain("Contracts.ProjectOurId IN ('A'");
        return sql.includes("Projects.OurId IN ('A', 'B')");
    };
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockReset().mockImplementation(async (sql: string, tx: unknown) => {
        if (sql.startsWith('SELECT t.*')) {
            // Jedyna kopia to OUT: folder z innym kierunkiem nie może jej znaleźć.
            if (sql.includes('mm.Direction = ') && !sql.includes("mm.Direction = 'OUT'")) return [];
            if (sql.includes('sl.Number LIKE') && !visible(sql, 'sl')) return [];
            return [mail];
        }
        if (sql.startsWith('SELECT STRAIGHT_JOIN im.Id AS incomingMailId'))
            return visible(sql, 'l') && linked ? [{ incomingMailId: 3, id: 8, number: '7093', mailId: 3, role: 'CARRIES', locked: 0 }] : [];
        if (sql.includes('FROM IncomingMails im')) {
            if (sql.includes('im.Body AS body')) {
                expect(sql).toContain('MailDispatchAttempts a WHERE a.IncomingMailId=im.Id');
                expect(sql).toContain('Letters_Mails lk WHERE lk.IncomingMailId=im.Id');
                return [{ ...mail, canHide: Number(!linked), hidden: 0 }];
            }
            return [mail];
        }
        if (sql.includes('AS locationId')) return [copy];
        if (sql.startsWith('SELECT mb.Id AS mailboxId')) return [{ mailboxId: 5, projectDbId: 50 }];
        if (sql.startsWith('SELECT l.Id FROM Letters')) {
            if (tx) expect(sql).toContain('FOR UPDATE');
            return visible(sql, 'l') && !(tx && lostUnderLock) ? [{ Id: 8 }] : [];
        }
        if (sql.startsWith('SELECT l.Id AS id')) {
            if (!visible(sql, 'l')) return [];
            return [{ id: 8, number: '7093', creationDay: '2026-12-05',
                status: 'Zatwierdzony', emails: copy.recipientAddresses, mailIds: linked ? '3' : null }];
        }
        if (sql.startsWith('SELECT Id, IsOur')) return [{ Id: 8, IsOur: 1, ProjectId: 50,
            Status: sent ? 'Wysłany' : 'Zatwierdzony' }];
        return [];
    });
    jest.spyOn(repo, 'visibleOutLocations').mockResolvedValue([copy] as any);
    const path = '/correspondenceMessages';
    const actor = (method: string, suffix: string, projects: string[]) =>
        throughPolicy(SystemRoleName.ENVI_COOPERATOR, method, path + suffix, projects);
    const a = ['A'], ab = ['A', 'B'];
    const read = async (projects: string[]) => {
        const list = await actor('POST', '', projects);
        const thread = await actor('GET', '/3', projects);
        const body = { orConditions: [{ folder: 'SENT' }] };
        const rows = await controller.list(list.user, list.scope, body);
        const result = await controller.thread(thread.user, thread.scope, 3);
        expect(result.messages[0]).toMatchObject({ id: 3, canHide: !linked, hidden: false, _letters: rows[0]._letters, _sentMatch: rows[0]._sentMatch });
        return rows[0];
    };
    const change = async (projects: string[], unlink: boolean) => {
        const who = await actor('PUT', '/3/letter', projects);
        return controller.setLetter(who.user, who.scope, 3, { letterId: 8, unlink });
    };
    const confirm = async (projects: string[]) => {
        const who = await actor('POST', '/3/confirmSent', projects);
        return controller.confirmSent(who.user, who.scope, 3, { letterId: 8, locationId: 10 });
    };
    for (const projects of [a, ab]) {
        const who = await actor('POST', '', projects);
        const found = await controller.list(who.user, who.scope, { orConditions: [{ folder: 'SENT', searchText: '7093' }] });
        expect(found).toHaveLength(projects === a ? 0 : 1);
        const inbox = await controller.list(who.user, who.scope, { orConditions: [{ folder: 'INBOX', searchText: '7093' }] });
        expect(inbox).toHaveLength(0);
    }
    await expect(read(a)).resolves.toMatchObject({ id: 3, _letters: [] });
    await expect(read(ab)).resolves.toMatchObject({ _letters: [{ id: 8, number: '7093' }] });
    for (const projects of [a, ab]) {
        lostUnderLock = projects === ab;
        await expect(change(projects, true)).rejects.toMatchObject({ status: 404 });
        await expect(change(projects, false)).rejects.toMatchObject({ status: 404 });
        await expect(confirm(projects)).rejects.toMatchObject({ status: 404 });
    }
    expect(writes).toEqual([]);
    expect(conn.query).not.toHaveBeenCalled();
    lostUnderLock = false;
    await expect(change(ab, true)).resolves.toMatchObject({ linked: false });
    await expect(change(ab, false)).resolves.toMatchObject({ linked: true });
    await change(ab, true);
    expect(writes).toHaveLength(3);
    mail.subject = 'Pismo 7093';
    expect((await read(a))._sentMatch?.letterId).toBeUndefined();
    await expect(read(ab)).resolves.toMatchObject({ _sentMatch: { letterId: 8, level: 'HIGH' } });
    await expect(confirm(a)).rejects.toMatchObject({ status: 404 });
    await expect(confirm(ab)).resolves.toMatchObject({ alreadyConfirmed: false });
    sent = linked = true;
    await expect(confirm(a)).rejects.toMatchObject({ status: 404 });
    lostUnderLock = true;
    await expect(confirm(ab)).rejects.toMatchObject({ status: 404 });
    lostUnderLock = false;
    await expect(confirm(ab)).resolves.toMatchObject({ alreadyConfirmed: true });
    // Poza powiązaniem z mailem tylko status i jedno zdarzenie, mimo ponowienia.
    expect(conn.query.mock.calls.map(([sql]) => sql).filter(sql => !/Letters_Mails|FOR UPDATE|SET IncomingMailId=/.test(sql))).toEqual([
        expect.stringContaining('UPDATE Letters'), expect.stringContaining('INSERT INTO LetterEvents'),
    ]);
});
