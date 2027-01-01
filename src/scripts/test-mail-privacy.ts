import { loadEnv } from '../setup/loadEnv';
loadEnv();
import { randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { setThreadPrivacy } from '../letters/incomingMails/threadPrivacy';
import assert from 'node:assert/strict';
import ToolsDb from '../tools/ToolsDb';
import { withLockConnection } from '../tools/lockConnection';
import { SystemRoleName, UserData } from '../types/sessionTypes';
import CorrespondenceRepository from '../letters/incomingMails/CorrespondenceRepository';
import MailboxMessageRepository from '../letters/incomingMails/MailboxMessageRepository';
import { countDrafts, feedCandidates, letterDraftCounts } from '../letters/incomingMails/FeedRepository';
import { feedPage } from '../letters/incomingMails/feedPage';
import { addressBook } from '../letters/mailDispatches/addressBook';
import MailDispatchRepository from '../letters/mailDispatches/MailDispatchRepository';
import type { Dispatch } from '../letters/mailDispatches/dispatchDraft';
import LetterRepository from '../letters/LetterRepository';
import { linkLetterMail, LetterMailRole, mailsOfLetter, unlinkLetterMail } from '../letters/letterMails';
import LetterFilesRepository from '../letters/letterFiles/LetterFilesRepository';
import CaseEventRepository from '../contracts/milestones/cases/caseEvents/CaseEventRepository';
import FidmanMailRepository from '../letters/fidmanMail/FidmanMailRepository';
import { correspondenceFeed, feedLetter } from '../letters/incomingMails/FeedController';
import MailboxController from '../mailboxes/MailboxController';
import TopicRepository from '../topics/TopicRepository';
import { roleReachesRoute } from '../setup/Sessions/projectScopedPolicy';

// yarn ts-node src/scripts/test-mail-privacy.ts z jawnym lokalnym celem.
// Dwa połączenia muszą widzieć te same wiersze. Osobna próba z unikalnymi kluczami,
// potem reszta scenariuszy na tabelach tymczasowych zasłaniających oryginały.
async function concurrentReview(a: PoolConnection) {
    const b = await ToolsDb.pool.getConnection();
    const key = () => `<${randomUUID()}@test.invalid>`;
    const unrelated = key(), root = key(), reply = key();
    const sync = new MailboxMessageRepository();
    const repo = new CorrespondenceRepository();
    const insert = async (conn: PoolConnection, id: string, thread: string) => {
        const [row] = await conn.query<ResultSetHeader>(
            `INSERT INTO IncomingMails (MessageId, ThreadKey, Account, Subject, Body, \`From\`, \`To\`, Date)
             VALUES (?, ?, 'test-privacy', 'Test', 'Test', 'a@test.invalid', 'b@test.invalid', NOW())`, [id, thread]);
        return row.insertId;
    };
    try {
        await b.query('SET SESSION innodb_lock_wait_timeout=2');
        const other = await insert(b, unrelated, unrelated);
        await a.beginTransaction();
        await insert(a, root, root);
        await setThreadPrivacy(a, root, true, 1);
        await sync.adoptChildren(a, root, root);
        // Z FOR UPDATE na skanie nagłówków to zapytanie kończy się timeoutem.
        await b.query('UPDATE IncomingMails SET ReviewedAt=NOW() WHERE Id=?', [other]);
        await a.commit();
        await b.beginTransaction();
        const parent = await sync.parentThreadKey(b, [root]);
        assert.equal(parent, root);
        const child = await insert(b, reply, parent);
        await b.commit();
        assert.equal(await repo.mailForMatch(child, a, { systemRoleName: SystemRoleName.ENVI_COOPERATOR } as UserData), undefined);
        assert.ok(await repo.mailForMatch(child, a, { systemRoleName: SystemRoleName.ENVI_EMPLOYEE } as UserData));
        console.log('SQL OK — dwa połączenia, niezależna zmiana i poufna odpowiedź');
    } finally {
        await b.rollback();
        b.destroy();
        await a.rollback();
        await a.query('DELETE FROM IncomingMails WHERE MessageId IN (?) AND Account=?', [[unrelated, root, reply], 'test-privacy']);
        await a.query('DELETE FROM MailThreadPrivacy WHERE ThreadKey=?', [root]);
    }
}

async function main() {
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal(process.env.DB_HOST, '127.0.0.1');
    assert.match(process.env.DB_NAME ?? '', /^envikons_\w*pism/); // tylko lokalna kopia do prób
    assert.equal(process.env.DB_PORT, '3306');
    const conn = await ToolsDb.pool.getConnection();
    try {
        await concurrentReview(conn);
        const sql = (s: string) => conn.query(s);
        const tables = ['Projects','Mailboxes','Contracts','Cases','CaseTypes','Milestones','Persons_Contracts',
            'Letters','Letters_Mails','Letters_Entities','Letters_Cases','Entities','Persons','PersonAccounts','IncomingMails','MailboxMessages',
            'MailDispatches','MailThreadPrivacy','MailDispatchAttempts','Topics','Topics_Mails','Topics_Letters','Topics_Cases','MailContractAssignments','MailPersonReads','LetterEvents','Offers',
            'OurContractsData','Contracts_Entities','ContactAddresses','Cities','MilestoneTypes','ContractTypes',
            'Meetings','MeetingArrangements','ContractMeetingNotes','DocumentSignatures'];
        for (const t of tables) {
            await sql(`CREATE TEMPORARY TABLE temp_${t} LIKE ${t}`);
            await sql(`ALTER TABLE temp_${t} RENAME TO ${t}`);
        }
        await conn.beginTransaction();
        await withLockConnection(conn, async () => {
            await sql("INSERT INTO Projects (Id,OurId,Name,Status,LettersGdFolderId) VALUES (1,'TEST','Test','Test','test')");
            await sql("INSERT INTO Contracts (Id,Name,ProjectOurId,MeetingProtocolsGdFolderId,MaterialCardsGdFolderId) VALUES (1,'Test','TEST','test','test')");
            await sql("INSERT INTO Mailboxes (Id,Code,Address,ProjectId,PasswordVersion,StatusCode,CreatedAt) VALUES (1,'test','test@example.org',1,1,'ACTIVE','2025-01-01')");
            await sql("INSERT INTO Persons_Contracts (PersonId,ContractId) VALUES (1,1)");
            await sql("INSERT INTO Persons (Id,EntityId,Name,Surname,Position,Cellphone,Phone) VALUES (1,1,'Jan','Test','','','')");
            await sql("INSERT INTO Milestones (Id,Name,ContractId,Status) VALUES (1,'Test',1,'Test')");
            await sql("INSERT INTO CaseTypes (Id,Name) VALUES (1,'Test')");
            await sql("INSERT INTO Cases (Id,MilestoneId,TypeId) VALUES (1,1,1)");
            await sql("INSERT INTO Entities (Id,Name) VALUES (1,'Test')");
            const repo = new CorrespondenceRepository();
            const deliveries = new MailDispatchRepository();
            const sync = new MailboxMessageRepository();
            const letters = new LetterRepository();
            const letter = async (id: number, incoming: number | null) => {
                await conn.query(`INSERT INTO Letters (Id,ProjectId,Number,IsOur,CreationDate,RegistrationDate,LetterFilesCount,Status,RelatedLetterNumber,ResponseDueDate,ResponseIKNumber,EditorId)
                    VALUES (?,1,?,?,CURDATE(),CURDATE(),0,'Test','',CURDATE(),'',1)`, [id, 'TEST'+id, +!incoming]);
                if (incoming) await linkLetterMail(conn, id, incoming, 'CARRIES', 1);
                await conn.query("INSERT INTO Letters_Entities (LetterId,EntityId,LetterRole) VALUES (?,1,'MAIN')", [id]);
                await conn.query('INSERT INTO Letters_Cases (LetterId,CaseId) VALUES (?,1)', [id]);
            };
            async function receive(id: number, messageId: string, parent?: string, sent = false) {
                const thread = (parent && await sync.parentThreadKey(conn, [parent])) || parent || messageId;
                const stored = await sync.storeMessage(conn, {
                    messageId, threadKey: thread, inReplyTo: parent ?? null, referencesHeader: parent ?? null,
                    account: 'test', subject: 'HasloTestowe', body: 'Test', from: 'private@example.org',
                    to: 'test@example.org', cc: '', date: new Date(), status: 'COMPLETE', cleanDecode: true, contentHash: 'key'+id,
                    attachments: '[{"part":"1","filename":"test.pdf"}]', bodyTruncated: false, size: 10, html: null,
                }, { mailboxId: 1, folder: sent ? 'Sent' : 'INBOX', direction: sent ? 'OUT' : 'IN',
                    uid: id, uidValidity: '1', internalDate: new Date(), recipientAddresses: '', toText: 'test@example.org', ccText: '' },
                () => { throw Error('Nieoczekiwana kolizja'); });
                await sync.adoptChildren(conn, stored.messageId, stored.threadKey);
                return stored.incomingMailId;
            }
            const first = await receive(1, '<one@test>');
            await receive(2, '<two@test>', '<one@test>');
            await letter(1, first);
            await letter(2, null);
            const draft = (id: number, source: number | null, kind: string, confidential: boolean) => conn.query(
                `INSERT INTO MailDispatches (Id,MailboxId,Kind,SourceMailId,FromName,FromAddress,ToAddresses,CcAddresses,Subject,BodyText,Footer,Attachments,Warnings,CreatedBy,Confidential)
                VALUES (?,1,?,?,'Test','test@example.org','[]','[]','HasloTestowe','','','[]','[]',1,?)`, [id,kind,source,confidential]);
            await draft(1, first, 'REPLY', false);
            await draft(2, null, 'NEW', true);
            await draft(3, null, 'LETTER', true);
            await sql("UPDATE MailDispatches SET State='SENDING', Attempt=1, LetterId=2, MessageId='<out@test>' WHERE Id=3");
            await deliveries.beginAttempt(conn, { id: 3, attempt: 1, claimedBy: 1, kind: 'LETTER', messageId: '<out@test>', confidential: true } as Dispatch, false);
            const early = await receive(3, '<early@test>', '<out@test>');
            const reader = (role: SystemRoleName) => ({ enviId: 1, systemRoleName: role, isPersonAgent: true } as UserData);
            const coop = reader(SystemRoleName.ENVI_COOPERATOR);
            assert.equal(await repo.mailReadable(early, [1], coop), false, 'odpowiedź przed kopią');
            const copy = await receive(4, '<out@test>', undefined, true);
            assert.equal(await repo.mailReadable(copy, [1], coop), false);
            assert.equal(await repo.setConfidential(conn, first, [2], 1, true), false);
            assert.equal(await repo.mailReadable(first, [1], coop), true);
            assert.equal(await repo.setConfidential(conn, first, [1], 1, true), true);
            await draft(4, null, 'NEW', true);
            await sql("UPDATE MailDispatches SET DeletedAt=UTC_TIMESTAMP(),DeletedBy=1 WHERE Id=4");
            await conn.query('UPDATE IncomingMails SET IsHidden=1,HiddenAt=UTC_TIMESTAMP(),HiddenBy=1 WHERE Id=?', [early]);
            const scope = { projectOurIds: ['TEST'] };
            for (const role of [SystemRoleName.ENVI_COOPERATOR, SystemRoleName.EXTERNAL_USER, SystemRoleName.ENVI_EMPLOYEE]) {
                const user = reader(role);
                const staff = role === SystemRoleName.ENVI_EMPLOYEE;
                const range = role === SystemRoleName.ENVI_COOPERATOR ? scope : undefined;
                const check = (v: unknown, label: string) => assert.equal(Boolean(v), staff, role + ' ' + label);
                check(await repo.mailReadable(first, [1], user), 'id');
                assert.equal((await repo.threadMessages(first, [1], user)).length, staff ? 2 : 0, 'wątek');
                check(await repo.visibleMessage(first, [1], 'active', user), 'aktywna wiadomość');
                check((await deliveries.find({ id: 1, summaryFor: { user, scope: range } }, conn)).length, 'szkic ze źródła');
                check((await feedCandidates(user, range, [1], [1], { filter: 'ALL', related: { kind: 'mail', id: first, mode: 'DIRECT' } })).length, 'powiązane');
                check((await deliveries.find({ id: 4, summaryFor: { user, scope: range } }, conn)).length, 'szkic w koszu');
                for (const filter of ['HIDDEN', 'TRASH'] as const) {
                    const req = { filter };
                    check(feedPage(await feedCandidates(user, range, [1], [1], req), req, 1, true).total, filter);
                }
                check((await repo.listThreads([{ folder: 'INBOX', searchText: 'HasloTestowe' }], [1], range, 20, user)).length, 'szukanie');
                check((await repo.locations([first], [1], user)).length, 'położenia');
                check((await repo.mailCopies(first, [1], user)).length, 'kopie');
                check(await repo.attachmentTarget(first, [1], user), 'załącznik');
                check(await repo.attachmentsJson(first, user), 'nazwa pliku');
                check((await repo.visibleOutLocations(conn, copy, [1], user)).length, 'Wysłane');
                check((await addressBook([1], user)).some(e => e.address === 'private@example.org'), 'adresy');
                check((await deliveries.locations(first, 1, conn, user)).length, 'źródło odpowiedzi');
                check((await deliveries.find({ id: 3, summaryFor: { user, scope: range } }, conn)).length, 'historia prób');
                check((await deliveries.find({ id: 2, summaryFor: { user, scope: range } }, conn)).length, 'szkic');
                const [box] = await deliveries.boxes([1], conn);
                const actor = { user, scope: range };
                check(await deliveries.letter(1, box, actor, conn), 'pismo do odpowiedzi');
                check((await deliveries.candidates(box, 'TEST1', first, actor)).length, 'kandydaci do odpowiedzi');
                check((await repo.sentCandidates(1, '2025-01-01', range, user, conn)).length, 'kandydaci Wysłane');
                check(await repo.mailForMatch(copy, conn, user), 'dopasowanie Wysłane');
                check((await letters.find({ orConditions: [{ ids: [1, 2] }], milestoneParentType: 'CONTRACT', userData: user, scope: range })).length, 'rejestr');
                check((await repo.letters([first], range, user)).length, 'powiązanie');
                for (const id of [1, 2]) check(await new LetterFilesRepository().letter(id, user, range), 'pliki i komentarze pisma ' + id);
                check(roleReachesRoute(role, 'GET', '/letter/1/comments'), 'trasa komentarzy');
                check(await repo.visibleLetter(1, user, range), 'pismo otrzymane');
                check(await repo.visibleLetter(2, user, range), 'pismo wysłane przed połączeniem kopii');
                assert.equal((await letters.findNumberSeries('TEST1')).length, 1, 'zajęty numer');
                check((await letters.findIncomingNumberConflicts('TEST1', range, user)).length, 'konflikty');
                check((await new CaseEventRepository().find({}, range, user)).length, 'zdarzenia sprawy');
                check((await countDrafts(user, range, [1])).draftCount, 'licznik');
                for (const filter of ['ALL', 'DRAFTS', 'LETTERS', 'ATTENTION'] as const) {
                    const req = { filter, searchText: 'HasloTestowe' };
                    const candidates = await feedCandidates(user, range, [1], [1], req);
                    if (!staff) assert.equal(candidates.length, 0, filter);
                    if (filter === 'ALL' || filter === 'DRAFTS') check(feedPage(candidates, req, 1, true).total, filter);
                }
                check((await feedCandidates(user, range, [1], [1], { filter: 'LETTERS', letterId: 1 })).length, 'lista po id');
                for (const path of ['/v2/topics/board','/v2/topics/1','/incomingMail','/mailScan','/mailboxes/1/password','/mailboxes/1/provision','/mailboxes/1/project','/mailboxes/1/agentCopy','/correspondenceMessages/1/contacts']) {
                    check(roleReachesRoute(role, path.startsWith('/v2') || path.endsWith('contacts') || path === '/mailScan' ? 'GET' : 'POST', path), path);
                }
                if (!staff) {
                    assert.equal(await repo.setReviewed(first, [1], 1, true, user), false);
                    assert.equal(await repo.setHidden(early, [1], 1, false, user), false);
                }
                console.log('SQL OK', role);
            }
            assert.equal(await letters.canExport(1), false);
            assert.equal(await letters.canExport(2), false);
            await repo.setConfidential(conn, early, [1], 1, false);
            assert.equal(await repo.mailReadable(copy, [1], coop), true);
            assert.equal(await letters.canExport(2), true);
            assert.equal((await deliveries.find({ id: 3, summaryFor: { user: coop, scope } }, conn))[0].confidential, false);
            assert.equal(await sync.parentThreadKey(conn, ['<out@test>', '<one@test>']), '<one@test>');
            await repo.setConfidential(conn, first, [1], 1, false);
            assert.equal(await letters.canExport(1), true);
            assert.ok(await new LetterFilesRepository().letter(1, coop, scope), 'pliki po zdjęciu poufności');
            assert.equal((await repo.threadMessages(first, [1], coop)).length, 2);
            assert.equal((await countDrafts(coop, scope, [1])).draftCount, 1);
            await sql('UPDATE MailDispatches SET RegardingLetterId=1 WHERE Id=1');
            assert.equal((await letterDraftCounts(coop, scope, [1], [1])).get(1), 1);
            for (const markChild of [true, false]) {
                const key = markChild ? 'a' : 'b';
                const child = await receive(markChild ? 5 : 6, '<child'+key+'@test>');
                await conn.query('UPDATE IncomingMails SET InReplyTo=? WHERE Id=?', ['<one@test>', child]);
                await repo.setConfidential(conn, markChild ? child : first, [1], 1, true);
                await sync.adoptChildren(conn, '<one@test>', '<one@test>');
                assert.equal(await repo.mailReadable(first, [1], coop), false);
                assert.equal(await repo.mailReadable(child, [1], coop), false);
                await repo.setConfidential(conn, child, [1], 1, false);
                assert.equal(await repo.mailReadable(first, [1], coop), true);
            }
            await repo.setConfidential(conn, first, [1], 1, true);
            await deliveries.beginAttempt(conn, { id: 1, attempt: 1, claimedBy: 1, kind: 'REPLY', sourceMailId: first,
                messageId: '<reply@test>', confidential: false } as Dispatch, false);
            // Okno między 015 a zatrzymaniem poprzedniej wersji serwera.
            await sql("UPDATE MailDispatchAttempts SET ThreadKey=NULL WHERE MessageId='<reply@test>'");
            for (let pass = 0; pass < 2; ++pass)
                assert.equal(await sync.parentThreadKey(conn, ['<reply@test>']), '<one@test>');
            const reply = await receive(7, '<reply2@test>', '<reply@test>');
            assert.equal(await repo.mailReadable(reply, [1], coop), false);
            await repo.setConfidential(conn, reply, [1], 1, false);
            assert.equal(await repo.mailReadable(first, [1], coop), true);
            const [flags] = await conn.query('SELECT ChangedBy FROM MailThreadPrivacy WHERE ChangedAt IS NOT NULL AND Confidential=0 AND ThreadKey=?', ['<one@test>']);
            assert.equal((flags as any[])[0].ChangedBy, 1);
            await draft(5, first, 'FORWARD', false);
            await draft(6, first, 'FORWARD', false);
            const forward = async (id: number, messageId: string, state: string) => {
                await conn.query('UPDATE MailDispatches SET State=?, Attempt=1, MessageId=? WHERE Id=?', [state, messageId, id]);
                await deliveries.beginAttempt(conn, { id, attempt: 1, claimedBy: 1, kind: 'FORWARD', messageId } as Dispatch, false);
            };
            await forward(5, '<fwd@test>', 'SENT');
            const sent = await receive(8, '<fwd@test>', undefined, true);
            await draft(7, sent, 'FORWARD', false);
            await forward(7, '<fwd2@test>', 'SENDING');
            await repo.setConfidential(conn, first, [1], 1, true);
            const inFlight = await receive(9, '<early2@test>', '<fwd2@test>');
            await repo.setConfidential(conn, first, [1], 1, false);
            assert.equal(await repo.mailReadable(sent, [1], coop), false);
            assert.equal(await repo.mailReadable(inFlight, [1], coop), false);
            assert.equal((await deliveries.find({ id: 6 }, conn))[0].confidential, true);
            await repo.setConfidential(conn, sent, [1], 1, false);
            assert.equal(await repo.mailReadable(sent, [1], coop), true);
            assert.equal(await repo.mailReadable(inFlight, [1], coop), false);

            await letter(3, null);
            await sql("UPDATE Letters SET RelatedLetterNumber='dot. te-st 1 / INNY',ResponseIKNumber='TEST1' WHERE Id=3");
            await repo.setConfidential(conn, first, [1], 1, true);
            for (const role of [SystemRoleName.ENVI_COOPERATOR, SystemRoleName.EXTERNAL_USER, SystemRoleName.ENVI_EMPLOYEE]) {
                const user = reader(role);
                const staff = role === SystemRoleName.ENVI_EMPLOYEE;
                const refs = await letters.references(3, user, conn);
                assert.equal(!!refs.relatedLetterNumber, staff);
                assert.equal(!!refs.responseIKNumber, staff);
                const hits = await letters.find({ orConditions: [{ ids: [3], searchText: 'TEST1' }],
                    milestoneParentType: 'CONTRACT', userData: user });
                assert.equal(hits.length, staff ? 1 : 0);
                const related = await feedCandidates(user, undefined, [1], [1], { filter: 'ALL',
                    related: { kind: 'letter', id: 3, mode: 'DIRECT' } });
                const row = related.find(r => r.kind === 'letter' && r.id === 3)!;
                assert.equal(!!row.links?.response, staff);
                assert.equal(!!row.links?.related, staff);
            }
            console.log('SQL OK — maskowanie numerów, przekazania, szkice i próby w toku');
            console.log('SQL OK — zdjęcie, obie strony scalenia i odpowiedź przed kopią');

            // Wymiana maili wokół dwóch pism: koperta, odpowiedź, przekazanie dalej, odpowiedź na nie, drugi raz to samo pismo.
            await sql("INSERT INTO Projects (Id,OurId,Name,Status,LettersGdFolderId) VALUES (2,'OBCY','Obcy','Test','test')");
            await sql("INSERT INTO Contracts (Id,Name,ProjectOurId,MeetingProtocolsGdFolderId,MaterialCardsGdFolderId) VALUES (2,'Obcy','OBCY','test','test')");
            await sql("INSERT INTO Milestones (Id,Name,ContractId,Status) VALUES (2,'Obcy',2,'Test')");
            await sql('INSERT INTO Cases (Id,MilestoneId,TypeId) VALUES (2,2,1)');
            await sql("INSERT INTO Mailboxes (Id,Code,Address,ProjectId,PasswordVersion,StatusCode,CreatedAt) VALUES (2,'obca','obca@example.org',2,1,'ACTIVE','2025-01-01')");
            await sql('UPDATE Contracts SET FidmanContractId=77 WHERE Id=1');
            const envelope = await receive(20, '<k1@test>');
            const answer = await receive(21, '<k2@test>', '<k1@test>', true);
            const passed = await receive(22, '<k3@test>', undefined, true);
            const passedAnswer = await receive(23, '<k4@test>', '<k3@test>');
            const again = await receive(24, '<k5@test>');
            const foreign = await receive(25, '<k6@test>', '<k3@test>');
            await conn.query('UPDATE MailboxMessages SET MailboxId=2 WHERE IncomingMailId=?', [foreign]);
            for (const id of [20, 21, 22]) await letter(id, null);
            await sql('UPDATE Letters SET ProjectId=2 WHERE Id=22');
            await sql('UPDATE Letters_Cases SET CaseId=2 WHERE LetterId=22');
            const link = (id: number, mail: number, role: LetterMailRole) => linkLetterMail(conn, id, mail, role, 1);
            await link(20, envelope, 'CARRIES');
            await link(21, envelope, 'CARRIES');
            await link(20, passed, 'ABOUT');
            await link(20, again, 'ABOUT');
            await link(20, again, 'CARRIES');
            await link(20, again, 'ABOUT'); // osłabić można tylko przez odpięcie
            await link(22, envelope, 'ABOUT');
            MailboxController.readableMailboxIds = async () => [1];
            process.env.MAIL_DISPATCH_MAILBOX_IDS = '1';
            const staffUser = reader(SystemRoleName.ENVI_EMPLOYEE);
            const about = async (id: number, user = coop) => {
                const row = await feedLetter(user, scope, id) as any;
                return [row.envelope?.id, Object.fromEntries(row.regardingMails.map((m: any) => [m.id, m.role]))];
            };
            assert.deepEqual(await about(20), [envelope, { [answer]: 'THREAD', [passed]: 'ABOUT', [passedAnswer]: 'THREAD', [again]: 'CARRIES' }]);
            assert.deepEqual(await about(21), [envelope, { [answer]: 'THREAD' }]);
            const lettersOf = async (id: number, user: UserData, range?: typeof scope) =>
                (await repo.letters([id], range, user)).map(l => l.id + ':' + l.role);
            assert.deepEqual(await lettersOf(envelope, coop, scope), ['20:CARRIES', '21:CARRIES'], 'obce pismo poza zakresem');
            assert.deepEqual(await lettersOf(envelope, staffUser), ['20:CARRIES', '21:CARRIES', '22:ABOUT']);
            assert.deepEqual(await lettersOf(passedAnswer, coop, scope), ['20:THREAD']);
            const list = async (body: object, user = coop) => (await correspondenceFeed(user, scope, body)).rows as any[];
            const mailRows = (await list({ filter: 'MAIL' })).filter(row => row.id >= envelope);
            assert.deepEqual(mailRows.map(row => [row.id, row.messagesInThread]).sort((a, b) => a[0] - b[0]), [[answer, 1], [passedAnswer, 2], [again, 1]]);
            assert.ok(mailRows.every(row => row.mail.letters.every((l: any) => l.id !== 22)), 'numer obcego pisma');
            assert.equal((await list({ filter: 'MAIL', withoutLetter: true })).filter(row => row.id >= envelope).length, 0);
            const [[{ number }]] = await conn.query('SELECT Number number FROM Letters WHERE Id=20') as any;
            const found = (await list({ filter: 'MAIL', searchText: number })).map(row => row.id);
            assert.ok(found.includes(answer) && found.includes(passedAnswer), 'numer pisma znajduje też odpowiedzi z rozmowy');
            // Klucz rozmowy starych wiadomości bywa pusty.
            await conn.query('UPDATE IncomingMails SET ThreadKey=NULL WHERE Id=?', [envelope]);
            assert.deepEqual(await about(21), [envelope, { [answer]: 'THREAD' }]);

            await sql("INSERT INTO Topics (Id,ContractId,Title) VALUES (1,1,'Temat')");
            await TopicRepository.setItem(1, { kind: 'mail', id: envelope, assigned: true } as any, conn);
            const inTopic = async () => (await list({ filter: 'ALL', topicId: 1 }, staffUser))
                .map(row => row.key + '=' + row.topics.find((t: any) => t.id === 1).by).sort();
            assert.deepEqual(await inTopic(), [`letter:20=DIRECT`, `letter:21=DIRECT`, `mail:${answer}=THREAD`, `mail:${passedAnswer}=THREAD`, `mail:${again}=LETTER`].sort());
            const board = async () => (await conn.query(`SELECT LetterId id FROM Topics_Letters WHERE TopicId=1 ORDER BY 1`))[0] as any[];
            await TopicRepository.setItem(1, { kind: 'letter', id: 20, assigned: false } as any, conn);
            assert.deepEqual((await board()).map(row => row.id), [21], 'drugie pismo z tego maila zostaje w temacie');
            assert.deepEqual((await inTopic()).filter(key => key.startsWith('letter')), ['letter:21=DIRECT']);

            // Odczyty FIDmana idą przez pulę, a tabele tymczasowe widzi tylko to połączenie.
            const pool = ToolsDb.pool, poolQuery = pool.query;
            pool.query = conn.query.bind(conn) as typeof pool.query;
            const threads = await new FidmanMailRepository(coop, 1, 'TEST').page(1, '', 1).finally(() => { pool.query = poolQuery; });
            assert.deepEqual(threads.map(row => row.id).filter(id => id >= envelope).sort(), [answer, passedAnswer, again].sort(), 'rozmowy umowy w FIDmanie');

            await repo.setConfidential(conn, passed, [1], 1, true);
            assert.deepEqual(await about(20), [envelope, { [answer]: 'THREAD', [again]: 'CARRIES' }], 'poufny mail o piśmie znika, pismo zostaje');
            await repo.setConfidential(conn, passed, [1], 1, false);
            await repo.setConfidential(conn, again, [1], 1, true);
            await assert.rejects(about(20), { status: 404 }, 'drugi mail niosący pismo też czyni je poufnym');
            assert.ok((await about(20, staffUser)));
            assert.deepEqual(await lettersOf(answer, coop, scope), ['21:THREAD']);
            await repo.setConfidential(conn, again, [1], 1, false);

            await unlinkLetterMail(conn, 20, envelope);
            assert.deepEqual(await about(20), [again, { [passed]: 'ABOUT', [passedAnswer]: 'THREAD' }], 'po odpięciu kopertą jest następny');
            assert.deepEqual(await lettersOf(answer, coop, scope), ['21:THREAD']);
            const [[mirrored]] = await conn.query('SELECT IncomingMailId id FROM Letters WHERE Id=20') as any;
            assert.equal(mirrored.id, again);
            await link(20, envelope, 'CARRIES'); // starszy mail (niższy numer) dopisany później nie zostaje kopertą
            assert.deepEqual(await mailsOfLetter(conn, 20), [again, envelope]);
            assert.equal((await about(20))[0], again);
            await letter(24, passedAnswer); // drugie pismo w rozmowie o piśmie 20
            const letters20 = (await list({ filter: 'LETTERS', searchText: number }, staffUser)).map(row => row.key);
            assert.deepEqual(letters20, ['letter:20'], 'szukanie numeru nie pokazuje innego pisma z tej samej rozmowy');
            await conn.query('UPDATE MailboxMessages SET DeletedAt=UTC_TIMESTAMP() WHERE IncomingMailId IN (?)', [[envelope, passed]]);
            assert.deepEqual((await about(20, staffUser))[1], { [envelope]: 'CARRIES', [answer]: 'THREAD', [passedAnswer]: 'THREAD' }, 'skasowany mail z pismem zostaje przy piśmie, skasowany mail o piśmie znika');
            console.log('SQL OK — wymiana maili przy piśmie, na liście, w temacie i w FIDmanie');
        });
    } finally {
        await conn.rollback();
        conn.destroy();
    }
}
main().catch(error => {
    console.error(error.code, error.message, error.stack?.split('\n').find((line: string) => line.includes('test-mail-privacy.ts:')));
    process.exitCode = 1;
}).finally(() => ToolsDb.pool.end());
