import { loadEnv } from '../setup/loadEnv';
loadEnv();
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
import CaseEventRepository from '../contracts/milestones/cases/caseEvents/CaseEventRepository';
import { roleReachesRoute } from '../setup/Sessions/projectScopedPolicy';

// yarn ts-node src/scripts/test-mail-privacy.ts z jawnym lokalnym celem.
// Tabele sesyjne MariaDB zasłaniają oryginały. DML dopiero po utworzeniu wszystkich kopii schematu.
async function main() {
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal(process.env.DB_HOST, '127.0.0.1');
    assert.equal(process.env.DB_NAME, 'envikons_pisma');
    assert.equal(process.env.DB_PORT, '3306');
    const conn = await ToolsDb.pool.getConnection();
    try {
        const sql = (s: string) => conn.query(s);
        const tables = ['Projects','Mailboxes','Contracts','Cases','CaseTypes','Milestones','Persons_Contracts',
            'Letters','Letters_Entities','Letters_Cases','Entities','Persons','PersonAccounts','IncomingMails','MailboxMessages',
            'MailDispatches','MailThreadPrivacy','MailDispatchAttempts','Topics_Mails','LetterEvents','Offers',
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
                await conn.query(`INSERT INTO Letters (Id,ProjectId,Number,IsOur,CreationDate,RegistrationDate,LetterFilesCount,Status,RelatedLetterNumber,ResponseDueDate,ResponseIKNumber,IncomingMailId,EditorId)
                    VALUES (?,1,?,?,CURDATE(),CURDATE(),0,'Test','',CURDATE(),'',?,1)`, [id, 'TEST'+id, +!incoming, incoming]);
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
                assert.equal((await repo.threadMessages(first, [1], user, range)).length, staff ? 2 : 0, 'wątek');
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
                check(await repo.visibleLetter(1, user, range), 'pismo otrzymane');
                check(await repo.visibleLetter(2, user, range), 'pismo wysłane przed połączeniem kopii');
                check((await letters.findNumberSeries('TEST1', user)).length, 'numer');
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
            assert.equal((await repo.threadMessages(first, [1], coop, scope)).length, 2);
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
            const reply = await receive(7, '<reply2@test>', '<reply@test>');
            assert.equal(await repo.mailReadable(reply, [1], coop), false);
            await repo.setConfidential(conn, reply, [1], 1, false);
            assert.equal(await repo.mailReadable(first, [1], coop), true);
            const [flags] = await conn.query('SELECT ChangedBy FROM MailThreadPrivacy WHERE ChangedAt IS NOT NULL AND Confidential=0 AND ThreadKey=?', ['<one@test>']);
            assert.equal((flags as any[])[0].ChangedBy, 1);
            console.log('SQL OK — zdjęcie, obie strony scalenia i odpowiedź przed kopią');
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
