jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), makeOrGroupsConditions: () => '1' }));
jest.mock('../../../mailboxes/MailboxController', () => ({ readableMailboxIds: jest.fn() }));
jest.mock('../feedContext', () => ({ withContext: async (rows: unknown[]) => rows }));
import LetterRepository from '../../LetterRepository';
import MailboxController from '../../../mailboxes/MailboxController';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import { correspondenceFeed, feedRequest, feedLetter, feedAccess } from '../FeedController';
import { Candidate, feedPage, FeedFilter } from '../feedPage';

const date = '2026-07-01T12:00:00.000Z';
const common = { inScope: 1, textMatch: 1 };
const letter = (id = 1, mailId: number | null = 7): Candidate => ({
    ...common, kind: 'letter', id, mailId,
    data: { number: 'P-' + id, description: 'Opis', isOur: 1, status: null, registrationDate: '2026-07-01', creationDate: null },
});
const mail = (id = 7): Candidate => ({
    ...common, kind: 'mail', id, date, thread: 't', attention: 1, active: 1,
    data: { subject: 'Poufne', from: 'a', snippet: 'tekst', mailboxId: 5, direction: 'IN' },
});
const draft = (letterId: number | null = null, createdBy = 8, id = 4) => ({
    ...common, kind: 'dispatch' as const, id, date, copyId: null, numberMatch: 0,
    data: { letterId, subject: 'Szkic', state: 'DRAFT' as const, copyState: 'NONE' as const, createdBy, author: 'A', mailboxId: 5 },
});
const page = (rows: Candidate[], filter: FeedFilter = 'ALL') => feedPage(rows, { filter }, 8, true);
const keys = (rows: Candidate[], filter?: FeedFilter) => page(rows, filter).rows.map(r => r.key);

test('jedna koperta na każdym z widocznych pism, bez osobnego maila', () => {
    expect(keys([letter(), mail()])).toEqual(['letter:1']);
    const rows = page([letter(), mail(), letter(2)]).rows;
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ date, envelope: { id: 7, subject: 'Poufne' } });
    expect(keys([letter(), mail()], 'MAIL')).toEqual([]);
});
test('pismo poza zakresem nie występuje w zbiorze widocznym, mail pozostaje bez numeru', () => {
    const row = page([mail()]).rows[0];
    expect(row).toEqual({ kind: 'mail', key: 'mail:7', id: 7, date, mail: mail().data, attention: true, messagesInThread: 1 });
});
test('kopię potwierdzoną pokazuje mail, przed potwierdzeniem wysyłka', () => {
    const d = draft();
    const sent = { ...d, data: { ...d.data, state: 'SENT' as const, copyState: 'PENDING' as const } };
    expect(keys([sent])).toEqual(['dispatch:4']);
    expect(keys([{ ...sent, copyId: 7, data: { ...sent.data, copyState: 'OK' } }, mail()])).toEqual(['mail:7']);
    expect(keys([sent], 'DRAFTS')).toEqual([]);
});
test('szkic formalny jest znacznikiem, Szkice pokazują wszystkie, licznik tylko moje', () => {
    const rows = [letter(), draft(1), draft(null, 9, 5)];
    expect(keys(rows)).toEqual(['letter:1','dispatch:5']);
    expect(page(rows, 'LETTERS')).toMatchObject({ rows: [{ draft: { id: 4 } }], myDraftCount: 1 });
    expect(keys(rows, 'DRAFTS')).toEqual(['dispatch:5','dispatch:4']);
    expect(page([{ ...draft(), inScope: 0 }]).myDraftCount).toBe(1);
});
test('bez poczty nie ma znacznika, daty maila, koperty ani licznika', () => {
    expect(feedPage([letter(),mail(),draft(1)], { filter: 'ALL' }, 8, false)).toEqual({
        rows: [{ kind: 'letter', id: 1, key: 'letter:1', date: '2026-07-01T21:59:59.999Z', letter: letter().data }], nextCursor: null, total: 1,
    });
});
test('tylko aktywne maile bez widocznego pisma tworzą wątek', () => {
    const rows = [mail(1),mail(2),mail(7),letter(),{ ...mail(8), active: 0 }];
    expect(page(rows, 'ATTENTION').rows).toMatchObject([{ id: 2, messagesInThread: 2 }]);
});
test('kursor przy remisach jest stabilny także po dodaniu nowszego wiersza', () => {
    const rows = Array.from({ length: 101 }, (_, i) => letter(i+1, null));
    const a = page(rows);
    rows.push(letter(102, null));
    const b = feedPage(rows, { filter: 'ALL', cursor: a.nextCursor! }, 8, true);
    const c = feedPage(rows, { filter: 'ALL', cursor: b.nextCursor! }, 8, true);
    expect([...a.rows,...b.rows,...c.rows].map(r => r.id)).toEqual(Array.from({ length: 101 }, (_, i) => 101-i));
    expect(c.nextCursor).toBeNull();
});
test('sprawy z tablicy: zawężenie tylko w zwykłej liście, w powiązanych sam opis wierszy', () => {
    const related = { kind: 'mail', id: 7, mode: 'DIRECT' };
    expect(feedRequest({ contractId: 1, topics: 'NONE', topicId: 3 })).toMatchObject({ topics: 'NONE', topicId: 3 });
    expect(feedRequest({ related, topics: 'ALL' })).toMatchObject({ related, topics: 'ALL' });
    expect(feedRequest({ related, topics: 'NONE', topicId: 3 })).toEqual({ filter: 'ALL', related });
    expect(() => feedRequest({ topics: 'X' })).toThrow();
});
test.each([{ filter: 'X' }, { cursor: { id: 2, date: 'x', kind: 'mail' } }, { contractId: -1 }])('błędne kryteria %j', body => {
    expect(() => feedRequest(body)).toThrow();
});

const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
const boxes = MailboxController.readableMailboxIds as jest.Mock;
const actor = (systemRoleName: SystemRoleName) => ({ enviId: 8, systemRoleName } as UserData);
test('współpracownik: zapytanie obejmuje tylko czytelne kopie i część wspólną pilotażu i skrzynek', async () => {
    const previous = process.env.MAIL_DISPATCH_MAILBOX_IDS;
    try {
        process.env.MAIL_DISPATCH_MAILBOX_IDS = '5,999';
        boxes.mockResolvedValue([5,6]);
        query.mockResolvedValue([draft(),draft(null, 9, 5)]);
        const result = await correspondenceFeed(actor(SystemRoleName.ENVI_COOPERATOR), { projectOurIds: ['PR'] }, { searchText: 'x?%' });
        const sql = query.mock.calls[0][0];
        expect(sql).toContain('mm.MailboxId IN (5, 6)');
        expect(sql).toContain('b.Id IN (5)');
        expect(sql).not.toContain('999');
        expect(sql).toContain("Contracts.ProjectOurId IN ('PR')");
        expect(sql).toContain('JOIN linkedLetters l');
        expect(sql).toMatch(/d\.Subject LIKE [^)]+ OR d\.BodyText LIKE [^)]+\)\),\(\(l\.Number LIKE /);
        expect(sql).toContain('COALESCE(d.IncomingMailId');
        expect(sql).toContain('BINARY sent.MessageId=BINARY d.MessageId');
        expect(sql).toContain("IncomingMailId=sent.Id AND MailboxId=d.MailboxId AND DeletedAt IS NULL AND Direction='OUT'");
        expect(sql).toContain("DESC, mm.Direction='IN' DESC, mm.Id");
        expect(sql).toContain("cp.Direction='IN' AND ac.Id IS NULL");
        expect(result.myDraftCount).toBe(1);
    } finally {
        if (previous === undefined) delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
        else process.env.MAIL_DISPATCH_MAILBOX_IDS = previous;
    }
});
test.each([SystemRoleName.CLIENT,SystemRoleName.CONTRACT_WORKER,SystemRoleName.EXTERNAL_USER])('tylko pisma: %s', async role => {
    query.mockResolvedValue([]);
    const external = role === SystemRoleName.EXTERNAL_USER;
    const result = await correspondenceFeed(actor(role), external ? undefined : { projectOurIds: [] }, {});
    expect(boxes).not.toHaveBeenCalled();
    const sql = query.mock.calls[0][0];
    expect(sql).not.toMatch(/MailboxMessages|FROM MailDispatches d JOIN boxes|im\.Body|d\.BodyText/);
    expect(sql).toContain(external ? 'Persons_Contracts.PersonId = 8' : 'WHERE 0');
    expect(result).not.toHaveProperty('myDraftCount');
});

test('brak zakresu roli projektowej przerywa odczyt', async () => {
    await expect(correspondenceFeed(actor(SystemRoleName.ENVI_COOPERATOR), undefined, {})).rejects.toMatchObject({ status: 403 });
    expect(query).not.toHaveBeenCalled();
});
test('filtr tekstowy i zawężenie nie tworzą osobnego wiersza koperty', () => {
    expect(keys([{ ...letter(), textMatch: 0 }, mail()])).toEqual(['letter:1']);
    expect(keys([{ ...letter(), inScope: 0 }, { ...mail(), inScope: 0 }])).toEqual([]);
});
test('data utworzenia zimą oraz nieudana kopia w filtrze reakcji', () => {
    const l = letter(1, null);
    if (l.kind !== 'letter') throw new Error();
    expect(page([{ ...l, data: { ...l.data, creationDate: '2026-01-01', registrationDate: null } }]).rows[0].date)
        .toBe('2026-01-01T22:59:59.999Z');
    const d = draft();
    expect(keys([{ ...d, data: { ...d.data, state: 'SENT', copyState: 'FAILED' } }], 'ATTENTION')).toEqual(['dispatch:4']);
});

test.each(['ALL', 'LETTERS'] as const)('własna sprawa i kontrakt pisma w %s mimo wspólnej koperty', filter => {
    const second = { ...letter(2), inScope: 0 };
    expect(keys([letter(), second, mail()], filter)).toEqual(['letter:1']);
    expect(keys([{ ...letter(), textMatch: 0 }, second, { ...mail(), textMatch: 0 }], filter)).toEqual([]);
});

test.each(['ALL', 'LETTERS'] as const)('potwierdzona kopia w %s współdzieli temat, tylko pismo 2 pasuje po P-2', filter => {
    const d = draft(2);
    const copy = { ...d, copyId: 7, textMatch: 0, numberMatch: 1,
        data: { ...d.data, subject: 'Poufne', state: 'SENT' as const, copyState: 'OK' as const } };
    const first = { ...letter(), textMatch: 0 };
    const second = letter(2);
    const envelope = { ...mail(), textMatch: 0 };
    expect(keys([first, second, envelope, copy], filter)).toEqual(['letter:2']);
    expect(keys([first, { ...second, inScope: 0 }, envelope, { ...copy, inScope: 0 }], filter)).toEqual([]);
    const letters = [first, { ...second, textMatch: 0 }];
    const shared = { ...copy, numberMatch: 0, textMatch: 1 };
    expect(keys([...letters, mail(), shared], filter)).toEqual(['letter:2', 'letter:1']);
    expect(keys([...letters, envelope, shared], filter)).toEqual(['letter:2', 'letter:1']);
});

test('samodzielna wysyłka pasuje po numerze powiązanego pisma', () => {
    const d = draft(2);
    expect(keys([{ ...d, textMatch: 0, numberMatch: 1,
        data: { ...d.data, state: 'SENT', copyState: 'PENDING' } }])).toEqual(['dispatch:4']);
});

test('SENDING nadaje pismu datę przejęcia i stan', () => {
    const d = draft(1);
    expect(page([letter(1, null), { ...d, data: { ...d.data, state: 'SENDING' } }], 'LETTERS').rows)
        .toMatchObject([{ date, delivery: { id: 4, state: 'SENDING' } }]);
});

test.each([['SENT','PENDING'], ['SENT','FAILED'], ['TO_CLARIFY','OK']] as const)(
    'kopia po synchronizacji %s/%s zastępuje wysyłkę i zachowuje reakcję', (state, copyState) => {
        const d = draft();
        const copy = { ...d, copyId: 7, data: { ...d.data, state, copyState } };
        const rows = [copy, { ...mail(), attention: 0 }];
        const delivery = { id: 4, state, copyState };
        expect(page(rows).rows).toMatchObject([{ key: 'mail:7', delivery }]);
        const reaction = copyState !== 'PENDING';
        expect(keys(rows, 'ATTENTION')).toEqual(reaction ? ['mail:7'] : []);
        expect(keys([...rows, mail(8)], 'ATTENTION')).toEqual(reaction ? ['mail:8','mail:7'] : ['mail:8']);
        expect(page([...rows, letter()], 'ATTENTION').rows).toMatchObject(reaction
            ? [{ key: 'letter:1', delivery, envelope: { id: 7 } }] : []);
    });

test('rejestr i lista wymagają projektu pisma A nawet dla sprawy A (B i NULL odpadają)', async () => {
    query.mockResolvedValue([]);
    const userData = actor(SystemRoleName.CLIENT);
    const scope = { projectOurIds: ['A'] };
    await new LetterRepository().find({ userData, scope, milestoneParentType: 'CONTRACT', orConditions: [] });
    await correspondenceFeed(userData, scope, {});
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sql] of query.mock.calls) {
        expect(sql).toContain('LEFT JOIN Projects ON Letters.ProjectId = Projects.Id');
        expect(sql).toMatch(/Milestones.ContractId IS NOT NULL\s+AND Contracts.ProjectOurId IN \('A'\)\s+AND Projects.OurId IN \('A'\)/);
    }
});

test('MAIL znajduje potwierdzoną kopię tylko po numerze, zachowuje datę przyjęcia', () => {
    const d = draft(2);
    const sentAt = '2026-07-01T11:00:00.000Z';
    const copy = { ...d, sentAt, copyId: 7, textMatch: 0, numberMatch: 1,
        data: { ...d.data, state: 'SENT' as const, copyState: 'OK' as const } };
    expect(page([copy, { ...mail(), textMatch: 0 }], 'MAIL').rows).toMatchObject([{ key: 'mail:7', delivery: { sentAt } }]);
    expect(page([copy, mail(), letter()]).rows).toMatchObject([{ key: 'letter:1', delivery: { sentAt } }]);
    expect(page([{ ...copy, copyId: null }]).rows).toMatchObject([{ key: 'dispatch:4', delivery: { sentAt } }]);
});

test('ukryte nie zwiększają liczby maili w wątku, można przywrócić każdy z osobna', () => {
    const hidden = { ...mail(), hiddenBy: 8, hiddenAt: date };
    for (const filter of ['ALL', 'MAIL', 'ATTENTION'] as const) {
        expect(keys([hidden], filter)).toEqual([]);
        expect(page([hidden, mail(6)], filter).rows).toMatchObject([{ id: 6, messagesInThread: 1 }]);
        expect(keys([mail()], filter)).toEqual(['mail:7']);
    }
    expect(page([hidden, { ...hidden, id: 6 }, mail(8)], 'HIDDEN').rows)
        .toMatchObject([{ id: 7, hiddenBy: 8, hiddenAt: date }, { id: 6 }]);
    expect(keys([mail()], 'HIDDEN')).toEqual([]);
});

test('licznik współpracownika używa tylko własnych dostępnych szkiców i nie sortuje', async () => {
    const previous = process.env.MAIL_DISPATCH_MAILBOX_IDS;
    try {
        process.env.MAIL_DISPATCH_MAILBOX_IDS = '5,999';
        const user = actor(SystemRoleName.ENVI_COOPERATOR);
        const scope = { projectOurIds: ['PR'] };
        boxes.mockResolvedValueOnce([]).mockResolvedValue([5,6]);
        expect(await feedAccess(user, scope)).toEqual({});
        expect(query).not.toHaveBeenCalled();
        query.mockResolvedValueOnce([{ myDraftCount: '1', draftCount: '2' }]).mockResolvedValueOnce([draft(),draft(null, 9, 5)]);
        const result = await feedAccess(user, scope);
        expect(result).toEqual({ myDraftCount: 1, draftCount: 2 });
        expect(query).toHaveBeenCalledTimes(1);
        const sql = query.mock.calls[0][0];
        expect(sql).toContain("COUNT(*)");
        expect(sql).toContain("COUNT(IF(d.CreatedBy=8");
        expect(sql).toContain("d.DeletedAt IS NULL AND d.State='DRAFT'");
        expect(sql).toContain('d.MailboxId IN (5)');
        expect(sql).toContain("Projects.OurId IN ('PR')");
        expect(sql).not.toMatch(/999|ORDER BY|UNION|BodyText/);
        expect(await correspondenceFeed(user, scope, { filter: 'DRAFTS' })).toMatchObject(result);
        const listSql = query.mock.calls[1][0];
        for (const statement of [sql, listSql]) {
            expect(statement).toContain('JOIN Letters_Entities');
            expect(statement).toContain('d.RepliesToLetterId');
            expect(statement).toContain('d.LetterId');
            expect(statement).toContain('d.RegardingLetterId');
            expect(statement).toContain('d.DeletedAt IS NULL');
            expect(statement).toContain('IncomingMailId=d.SourceMailId AND MailboxId=d.MailboxId AND DeletedAt IS NULL');
            expect(statement).toContain('BINARY b.address=BINARY d.FromAddress');
            expect(statement).toContain("b.StatusCode='ACTIVE'");
            expect(statement).toContain('b.Id IN (5)');
        }
    } finally {
        if (previous === undefined) delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
        else process.env.MAIL_DISPATCH_MAILBOX_IDS = previous;
    }
});

test('pismo po ID ma ten sam zakres i kopertę co LETTERS', async () => {
    const user = actor(SystemRoleName.ENVI_COOPERATOR);
    const scope = { projectOurIds: ['A'] };
    boxes.mockResolvedValue([5]);
    query.mockResolvedValueOnce([letter(), mail()]).mockResolvedValueOnce([]).mockResolvedValueOnce([letter()]);
    await expect(feedLetter(user, scope, '1')).resolves.toEqual({ ...page([letter(), { ...mail(), data: { ...mail().data, letters: [] } } as Candidate], 'LETTERS').rows[0], drafts: [], regardingMails: [] });
    expect(query.mock.calls[0][0]).toContain('AND Letters.Id=1');
    await expect(feedLetter(user, undefined, 2)).rejects.toMatchObject({ status: 404 });
    await expect(feedLetter(user, scope, 2)).rejects.toMatchObject({ status: 404 });
    await expect(feedLetter(user, scope, '0')).rejects.toMatchObject({ status: 400 });
    expect(await feedLetter(actor(SystemRoleName.CLIENT), scope, 1)).not.toHaveProperty('envelope');
});

test('HIDDEN wyklucza usunięte położenie, LETTERS zachowuje historyczną kopertę', async () => {
    boxes.mockResolvedValue([5]);
    const inactive = { ...mail(), active: 0 };
    // Drugie zapytanie liczy „Do przejrzenia”.
    query.mockResolvedValueOnce([{ ...inactive, hiddenAt: date, hiddenBy: 8 }]).mockResolvedValueOnce([])
        .mockResolvedValueOnce([letter(), inactive]);
    const user = actor(SystemRoleName.ENVI_EMPLOYEE);
    expect((await correspondenceFeed(user, undefined, { filter: 'HIDDEN' })).rows).toEqual([]);
    expect(query.mock.calls[0][0]).toContain('cp.DeletedAt IS NULL');
    expect(await feedLetter(user, undefined, 1)).toMatchObject({ envelope: { id: 7 } });
});

test('obca koperta i odwołanie ostatniej skrzynki w obu odczytach', async () => {
    const user = actor(SystemRoleName.ENVI_COOPERATOR);
    const scope = { projectOurIds: ['A'] };
    boxes.mockResolvedValue([5]);
    query.mockResolvedValue([letter()]);
    const row = await feedLetter(user, scope, 1);
    expect(row).not.toHaveProperty('envelope');
    const { drafts, regardingMails, ...summary } = row as typeof row & { drafts?: unknown[]; regardingMails?: unknown[] };
    expect(regardingMails).toEqual([]);
    expect(drafts).toEqual([]);
    expect((await correspondenceFeed(user, scope, { filter: 'LETTERS' })).rows).toEqual([summary]);
    for (const [sql] of query.mock.calls) expect(sql).toContain('mm.MailboxId IN (5)');
    boxes.mockResolvedValue([]);
    expect(await feedAccess(user, scope)).toEqual({});
    expect(await correspondenceFeed(user, scope, { filter: 'DRAFTS' })).not.toHaveProperty('myDraftCount');
});

test('poza pilotażem oba odczyty pomijają wysyłki', async () => {
    boxes.mockResolvedValue([987654]);
    query.mockResolvedValue([]);
    const user = actor(SystemRoleName.ENVI_EMPLOYEE);
    expect(await feedAccess(user, undefined)).toEqual({ myDraftCount: 0, draftCount: 0 });
    expect(await correspondenceFeed(user, undefined, { filter: 'DRAFTS' })).toMatchObject({ rows: [], myDraftCount: 0 });
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sql] of query.mock.calls) expect(sql).not.toContain('FROM MailDispatches d JOIN boxes');
});

test('kopia IN w B zachowuje numer próby i skrzynkę wysyłki A', () => {
    const d = draft();
    const send = { ...d, copyId: 7, data: { ...d.data, mailboxId: 6, attempt: 3, state: 'SENT' as const, copyState: 'OK' as const } };
    expect(page([mail(), send]).rows[0]).toMatchObject({
        mail: { mailboxId: 5, direction: 'IN' }, delivery: { id: 4, attempt: 3, mailboxId: 6 },
    });
});

test('szkic maila o piśmie ma własny wiersz, szkic wysyłki pisma jest znacznikiem poza Szkicami i szczegółami', () => {
    const work = draft(null, 9, 6);
    const rows = [letter(), draft(1), { ...work, data: { ...work.data, regardingLetterId: 1 } }];
    expect(keys(rows)).toEqual(['letter:1','dispatch:6']);
    expect(page(rows, 'DRAFTS')).toMatchObject({ draftCount: 2, myDraftCount: 1, rows: [{ id: 6 }, { id: 4 }] });
    expect(feedPage(rows, { filter: 'LETTERS', letterId: 1 }, 8, true).rows)
        .toMatchObject([{ draftCount: 2, draft: { id: 4 }, drafts: [{ id: 6 }, { id: 4 }] }]);
    const trash = [{ ...work, data: { ...work.data, regardingLetterId: 1, deletedAt: date, deletedBy: 8 } }];
    for (const filter of ['DRAFTS','ALL','ATTENTION','MAIL'] as const)
        expect(page(trash, filter)).toMatchObject({ rows: [], myDraftCount: 0, draftCount: 0 });
    expect(page([letter(), ...trash], 'LETTERS').rows).toMatchObject([{ draftCount: 0 }]);
    expect(page(trash, 'TRASH')).toMatchObject({ rows: [{ dispatch: { deletedBy: 8, deletedAt: date } }], draftCount: 0 });
});

test('przy piśmie są wszystkie jego maile z powodem, koperta stoi osobno', () => {
    const linked = (id: number, role: 'CARRIES' | 'ABOUT' | 'THREAD') => {
        const item = mail(id);
        if (item.kind !== 'mail') throw new Error();
        item.data.letters = [{ id: 1, number: 'P-1', role }];
        return { ...item, thread: 't' + id };
    };
    const rows = [letter(), linked(7, 'CARRIES'), linked(12, 'ABOUT'), linked(13, 'THREAD'), linked(14, 'CARRIES'), { ...linked(15, 'THREAD'), active: 0 }, mail(16)];
    expect(feedPage(rows, { filter: 'LETTERS', letterId: 1 }, 8, true).rows).toMatchObject([{ envelope: { id: 7 },
        regardingMails: [{ id: 14, role: 'CARRIES' }, { id: 13, role: 'THREAD' }, { id: 12, role: 'ABOUT' }] }]);
    // Drugi mail niosący pismo nie znika z listy: tylko koperta stoi w wierszu pisma.
    expect(keys(rows, 'MAIL')).toEqual(['mail:16', 'mail:14', 'mail:13', 'mail:12']);
    expect(feedPage(rows, { filter: 'MAIL', withoutLetter: true }, 8, true).rows.map(r => r.id)).toEqual([16]);
});
