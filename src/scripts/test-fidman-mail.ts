import { loadEnv } from '../setup/loadEnv';
loadEnv();
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { AddressInfo, createServer } from 'node:net';
import express from 'express';
import nodemailer from 'nodemailer';
import type { RowDataPacket } from 'mysql2';
import ToolsDb from '../tools/ToolsDb';
import { fidmanMail } from '../letters/fidmanMail/router';
import { collectNotices } from '../letters/fidmanMail/notifications';
import { mergeThreads, setThreadPrivacy } from '../letters/incomingMails/threadPrivacy';
import ImapSentAppender from '../letters/mailDispatches/ImapSentAppender';
import MailDispatchRepository from '../letters/mailDispatches/MailDispatchRepository';
import { classifySmtpOutcome } from '../letters/mailDispatches/smtpOutcome';
import SmtpDispatchGateway from '../letters/mailDispatches/SmtpDispatchGateway';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const examples = JSON.parse(readFileSync(join(process.cwd(), 'src/letters/fidmanMail/examples.json'), 'utf8'));
const verified = new Set<string>();
function shape(actual: any, example: any, path: string) {
    if (actual == null || example == null) return;
    if (Array.isArray(example)) {
        assert(Array.isArray(actual), path);
        for (const row of actual) if (example.length) shape(row, example[0], path + '[]');
    } else if (typeof example === 'object') {
        const expected = Object.keys(example);
        if (example.confidential === true) {
            if ('confidential' in actual) assert.equal(actual.confidential, true, path);
            else expected.splice(expected.indexOf('confidential'), 1);
        }
        assert.deepEqual(Object.keys(actual).sort(), expected.sort(), path);
        for (const key of Object.keys(example)) shape(actual[key], example[key], path + '.' + key);
    } else assert.equal(typeof actual, typeof example, path);
}
const sql = async (s: string, values: any[] = []) => (await ToolsDb.pool.query(s, values))[0] as any;
const one = async (s: string, values: any[] = []) => (await sql(s, values))[0];
const add = async (table: string, row: object) => Number((await sql('INSERT INTO ?? SET ?', [table, row])).insertId);
const tag = 'fm' + randomBytes(6).toString('hex');
const sender = tag + '@example.invalid',
    recipient = 'target@example.invalid';
const bytes = Buffer.from('Test');
const token = randomBytes(32).toString('hex');
let delivered = 0,
    drop = false,
    copies = 0,
    sentId = '',
    checks = 0;
const smtp = createServer((socket) => {
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.write('220 localhost\r\n');
    let buf = '',
        data = false;
    socket.on('data', (chunk) => {
        buf += chunk;
        while (buf.includes('\r\n')) {
            const end = buf.indexOf('\r\n'),
                line = buf.slice(0, end);
            buf = buf.slice(end + 2);
            if (data && line !== '.') continue;
            if (data) {
                delivered++;
                data = false;
                if (drop) return socket.destroy();
            }
            if (line === 'QUIT') return socket.end('221 bye\r\n');
            if (line.startsWith('RCPT TO:') && line !== 'RCPT TO:<' + recipient + '>') return socket.destroy();
            if (line === 'DATA') data = true;
            socket.write(data ? '354 data\r\n' : '250 OK\r\n');
        }
    });
});
const port = (server: typeof smtp) => (server.address() as AddressInfo).port;
const meta = (uid: number, messageId: string) => ({
    uid,
    envelope: {
        messageId,
        subject: 'Test',
        from: [{ address: 'sender@example.invalid' }],
        to: [{ address: sender }],
        date: new Date(),
    },
    bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
            { type: 'text/plain', part: '1', size: 4 },
            {
                type: 'text/plain',
                part: '2',
                disposition: 'attachment',
                dispositionParameters: { filename: 'a.txt' },
                size: 4,
            },
        ],
    },
    referencesHeader: null,
    internalDate: new Date(),
    size: 4,
});
const connected: number[] = [];
const gateway = {
    searchUidsFrom: async () => [],
    searchAllUids: async () => [],
    openReadOnly: async () => ({ uidValidity: '1', uidNext: 10 }),
    logout: async () => {},
    sentFolderPath: async () => 'Sent',
    downloadRaw: async () => bytes,
    downloadStream: async () => ({
        content: Readable.from([bytes]),
        contentType: 'text/plain',
        expectedSize: 4,
    }),
    fetchMeta: async ([uid]: number[]) => [meta(uid, '<' + tag + uid + '@example.invalid>')],
};
const driveFile = {
    id: 'fileA',
    name: 'a.txt',
    size: 4,
    mimeType: 'text/plain',
    version: '4',
    modifiedTime: new Date().toISOString(),
    md5Checksum: createHash('md5').update(bytes).digest('hex'),
    parents: [tag],
};
function mockMail() {
    const drive = require('../tools/ToolsGd').default;
    require('../letters/mailDispatches/MailDispatchController').default.withAuth = async (work: any) => work(null, null);
    drive.getFilesMetaData = async (_auth: any, folder: string) => (folder === tag ? [driveFile] : []);
    drive.getFileOrFolderMetaDataById = async (_auth: any, id: string) => {
        assert.equal(id, driveFile.id);
        return driveFile;
    };
    drive.getFileBytes = async () => bytes;
    require('../letters/incomingMails/ImapMailboxGateway').connectMailbox = async (mb: { id: number }) => {
        connected.push(mb.id);
        await new Promise((resolve) => setTimeout(resolve, 150));
        return gateway;
    };
    ImapSentAppender.connect = async () =>
        ({
            reader: { ...gateway, fetchMeta: async ([uid]: number[]) => [meta(uid, sentId)] },
            ensure: async (_folder: string, id: string) => {
                sentId = id;
                return ++copies;
            },
        }) as any;
    SmtpDispatchGateway.send = async (_, d, raw) => {
        const transport = nodemailer.createTransport({
            host: '127.0.0.1',
            port: port(smtp),
            secure: false,
            ignoreTLS: true,
        });
        try {
            const info = await transport.sendMail({ envelope: { from: d.fromAddress, to: [recipient] }, raw });
            return classifySmtpOutcome(
                { response: info.response, accepted: info.accepted.map(String), rejected: [] },
                [recipient],
                [recipient],
            );
        } catch (e) {
            return classifySmtpOutcome(e as any, [recipient], [recipient]);
        } finally {
            transport.close();
        }
    };
}

async function main() {
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal(process.env.DB_HOST, '127.0.0.1');
    assert.equal(process.env.DB_PORT, '3306');
    assert.equal(process.env.DB_NAME, 'envikons_pisma');
    assert.equal((await one('SELECT DATABASE() db')).db, 'envikons_pisma');
    assert.equal(
        (
            await one(
                "SELECT COUNT(*) n FROM MailDispatches WHERE State='DRAFT' AND Attempt=0 AND DeletedAt<=UTC_TIMESTAMP(3)-INTERVAL 30 DAY",
            )
        ).n,
        0,
        'Próba nie może opróżnić cudzego kosza',
    );
    process.env.FIDMAN_MAIL_TOKEN = token;
    process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = 'target@example[.]invalid';
    mockMail();
    await new Promise<void>((ok) => smtp.listen(0, '127.0.0.1', ok));
    const app = express();
    app.use((req, res, next) => {
        if (req.get('x-test-lose-response') === '1')
            res.json = () => {
                res.destroy();
                return res;
            };
        next();
    });
    app.use('/fidmanMail', fidmanMail);
    const http = app.listen(0, '127.0.0.1');
    await new Promise<void>((ok) => http.once('listening', ok));
    const projects: number[] = [],
        boxes: number[] = [],
        contracts: number[] = [],
        persons: number[] = [],
        mails: number[] = [],
        keys: string[] = [];
    let milestone = 0,
        caseId = 0;
    const entity = await add('Entities', { Name: tag });
    try {
        const project = async (suffix: string) => {
            const OurId = tag + suffix;
            const ProjectId = await add('Projects', { OurId, Name: OurId, Status: 'Test', LettersGdFolderId: OurId });
            projects.push(ProjectId);
            return { OurId, ProjectId };
        };
        const a = await project('a'),
            b = await project('b');
        const contract = async (ProjectOurId: string) => {
            const fidmanContractId = (randomBytes(4).readUInt32LE() % 1000000000) + 10000000;
            const contractId = await add('Contracts', {
                ProjectOurId,
                Name: tag,
                MeetingProtocolsGdFolderId: tag,
                MaterialCardsGdFolderId: tag,
                GdFolderId: tag,
                FidmanContractId: fidmanContractId,
            });
            contracts.push(contractId);
            return { contractId, fidmanContractId };
        };
        const first = await contract(a.OurId),
            other = await contract(a.OurId),
            foreign = await contract(b.OurId);
        const box = async (ProjectId: number, Code: string, Address: string) => {
            const id = await add('Mailboxes', {
                ProjectId,
                Code,
                Address,
                PasswordVersion: 1,
                StatusCode: 'ACTIVE',
                AutoSync: 0,
            });
            boxes.push(id);
            return id;
        };
        const primary = await box(a.ProjectId, tag, sender);
        const role = async (name: string) => (await one('SELECT Id FROM SystemRoles WHERE Name=?', [name])).Id;
        const person = async (name: string) => {
            const PersonId = await add('Persons', {
                EntityId: entity,
                Name: 'Test',
                Surname: tag + name,
                Position: '',
                Cellphone: '',
                Phone: '',
            });
            persons.push(PersonId);
            await add('PersonAccounts', {
                PersonId,
                SystemEmail: tag + name + '@example.invalid',
                SystemRoleId: await role('ENVI_COOPERATOR'),
                IsActive: 1,
                FidmanEnabled: 1,
            });
            await add('PersonProjects', { PersonId, ProjectOurId: a.OurId });
            return PersonId;
        };
        const personId = await person('one'),
            second = await person('two');
        const identity = { personId, ...first };
        const call = async (op: string, body: object = {}, status = 200, headers: Record<string, string> = {}) => {
            const res = await fetch('http://127.0.0.1:' + port(http) + '/fidmanMail/' + op, {
                method: 'POST',
                headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
                body: JSON.stringify({ ...identity, ...body }),
            });
            assert.equal(res.headers.get('cache-control'), 'no-store');
            const value = await res.text();
            if (status === 0 && res.status !== 200) return res.status;
            if (res.status === 200) {
                const expected = examples[op];
                if (expected.binary) {
                    assert.equal(res.headers.get('content-type'), expected.binary.contentType);
                    assert.equal(res.headers.get('x-inline'), '0');
                    assert.equal(Buffer.from(value).toString('base64'), expected.binary.base64);
                    assert(res.headers.get('content-disposition')?.endsWith(expected.binary.filename));
                } else shape(JSON.parse(value), expected.response, op);
                verified.add(op);
            }
            if (status === 0) return res.status;
            assert.equal(res.status, status, op + ' ' + res.status + ' expected ' + status + ' ' + value.slice(0, 200));
            checks++;
            return res.headers.get('content-type')?.includes('application/json') ? JSON.parse(value) : value;
        };
        const senders = async (name: string) =>
            sql('UPDATE PersonAccounts SET SystemRoleId=? WHERE PersonId=?', [await role(name), personId]);
        await call('state', {}, 401, { authorization: 'Bearer ' + randomBytes(32).toString('hex') });
        await call('state', {}, 401, { origin: 'https://example.invalid' });
        for (const key of ['FIDMAN_LETTERS_TOKEN', 'EAG_FIDMAN_TOKEN', 'EAG_FIN_TOKEN']) {
            const previous = process.env[key];
            process.env[key] = token;
            await call('state', {}, 401);
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        }
        await call('state', { role: 'ADMIN' }, 400);
        await call('state', { personId: 2147483647 }, 403);
        await call('state', { fidmanContractId: foreign.fidmanContractId }, 404);
        await call('state', foreign, 403);
        await sql('UPDATE PersonAccounts SET IsActive=0 WHERE PersonId=?', [personId]);
        await call('state', {}, 403);
        await sql('UPDATE PersonAccounts SET IsActive=1,FidmanEnabled=0 WHERE PersonId=?', [personId]);
        await call('state', {}, 403);
        await sql('UPDATE PersonAccounts SET FidmanEnabled=1 WHERE PersonId=?', [personId]);
        for (const name of ['CLIENT', 'EXTERNAL_USER', 'CONTRACT_WORKER']) {
            await senders(name);
            await call('state', {}, 403);
        }
        for (const name of ['ADMIN', 'ENVI_MANAGER', 'ENVI_EMPLOYEE']) {
            await senders(name);
            assert.equal((await call('state', foreign, 404)).error, 'NO_MAILBOX');
        }
        await senders('ENVI_COOPERATOR');
        const outside = await box(b.ProjectId, tag + 'b', tag + 'b@example.invalid');
        process.env.MAIL_DISPATCH_MAILBOX_IDS = String(primary);
        const mail = async (MailboxId: number, subject: string, days = 0) => {
            const Uid = mails.length + 1,
                MessageId = '<' + tag + Uid + '@example.invalid>';
            const secret = subject === 'secret';
            const id = await add('IncomingMails', {
                Account: tag,
                Subject: subject,
                Body: 'Test',
                Html: '<p onclick="x">ok<img src="//example.invalid"><script>bad</script></p>',
                From: secret ? 'private@example.invalid' : 'sender@example.invalid',
                To: sender,
                MessageId,
                ThreadKey: MessageId,
                Date: new Date(Date.now() - days * 86400000),
                Attachments: JSON.stringify([
                    { part: '2', filename: 'a.txt', contentType: 'text/plain', size: 4, inline: false },
                ]),
            });
            mails.push(id);
            keys.push(MessageId);
            await add('MailboxMessages', {
                MailboxId,
                Folder: 'INBOX',
                Direction: 'IN',
                UidValidity: 1,
                Uid,
                IncomingMailId: id,
                ToText: sender,
            });
            return id;
        };
        assert.equal((await call('state')).syncedAt, null);
        const refreshes = await Promise.all([call('refresh'), call('refresh')]);
        assert.deepEqual(connected, [primary]);
        assert.equal(refreshes[0].ok, true);
        assert.ok(refreshes[0].syncedAt);
        assert.deepEqual(refreshes[0], refreshes[1]);
        assert.equal((await call('state')).syncedAt, refreshes[0].syncedAt);
        const initial = await mail(primary, 'first'),
            next = await mail(primary, 'next'),
            hidden = await mail(primary, 'secret'),
            away = await mail(outside, 'away');
        await mail(primary, 'past', 31);
        // Stare wiadomości bez ThreadKey nadal są kotwicą pod własnym Message-ID.
        await sql('UPDATE IncomingMails SET ThreadKey=NULL WHERE Id IN (?)', [[initial, hidden]]);
        const privacy = () => ToolsDb.transaction((c) => setThreadPrivacy(c, keys[2], true, personId));
        const secretDraft = await call('draft/create', { kind: 'REPLY', sourceMailId: hidden });
        await privacy();
        // Próba czułości na brak ochrony. Podmieniamy wyłącznie funkcję w tym procesie testowym.
        const privacyModule = require('../mailboxes/mailPrivacy');
        const visible = privacyModule.visible;
        try {
            privacyModule.visible = () => '1';
            await assert.rejects(call('thread', { messageId: hidden }, 404), /200 expected 404/);
        } finally {
            privacyModule.visible = visible;
        }
        console.log('Negative control: without privacy the denial test fails');
        const state = await call('state');
        await senders('ENVI_EMPLOYEE');
        assert.equal((await call('thread', { messageId: hidden })).messages[0].subject, 'secret');
        assert.equal((await call('addresses', { searchText: 'private' })).addresses.length, 0);
        await senders('ENVI_COOPERATOR');
        await call('addresses', { searchText: 'sender' });
        assert.equal(state.canSend, true);
        assert.deepEqual(state.unread, { contract: 0, general: 2 });
        assert.equal(state.contracts.length, 2);
        const notices: any[] = [];
        const notify = () =>
            collectNotices([primary], 'https://example.invalid', async (notice) => {
                notices.push(notice);
            });
        await notify();
        await notify();
        assert.equal(notices.length, 2);
        assert(!JSON.stringify(notices).includes('secret'));
        assert.equal((await call('threads', { view: 'general', searchText: 'secret' })).threads.length, 0);
        const page = await call('threads', { view: 'general' });
        assert.equal(page.threads.length, 3);
        assert.equal((await call('drafts')).drafts.length, 0);
        assert.equal((await call('addresses', { searchText: 'private' })).addresses.length, 0);
        for (const messageId of [hidden, away, 2147483647]) {
            for (const [op, extra] of Object.entries({
                thread: {},
                read: {},
                assign: { targetContractId: first.contractId },
                attachment: { part: '2' },
            }))
                assert.deepEqual(await call(op, { messageId, ...extra }, 404), { error: 'NOT_FOUND' });
            await call('draft/create', { sourceMailId: messageId, kind: 'REPLY_ALL' }, 404);
        }
        const file = { uploadId: 'local-1', filename: 'a.txt', contentType: 'text/plain', base64: bytes.toString('base64') };
        for (const [op, extra] of Object.entries({
            get: {},
            files: {},
            save: { version: 1 },
            remove: { version: 1 },
            upload: { version: 1, ...file },
            file: { index: 0, version: 1 },
            send: { version: 1 },
        }))
            await call('draft/' + op, { draftId: secretDraft.id, ...extra }, 404);
        const messageId = initial;
        await call('draft/create', { kind: 'FORWARD', sourceMailId: hidden }, 404);
        const forward = await call('draft/create', { kind: 'FORWARD', sourceMailId: messageId });
        assert.equal(forward.kind, 'FORWARD');
        assert.equal(forward.attachments[0].key, 'MAIL:2');
        const forwarded = { draftId: forward.id, version: forward.version };
        assert.equal(await call('draft/file', { ...forwarded, index: 0 }), 'Test');
        await call('draft/save', { ...forwarded, selection: [{ key: 'MAIL:7' }] }, 404);
        assert.deepEqual((await call('draft/save', { ...forwarded, selection: [] })).attachments, []);
        const thread = await call('thread', { messageId });
        assert.equal(thread.messages[0].html, '<p>ok</p>');
        assert.equal(thread.reply.to[0].address, 'sender@example.invalid');
        // Wskazówki z tekstu nie mogą wyłączać odpowiedzi. Adresat szkicu pochodzi z koperty IMAP.
        const names = ['Kowalski, Jan', 'Dział; Biuro', 'Jan "J." Nowak', 'inny@example.invalid'];
        for (const name of names) {
            await sql('UPDATE IncomingMails SET `From`=? WHERE Id=?', [name + ' <sender@example.invalid>', messageId]);
            const hint = (await call('thread', { messageId })).reply;
            assert.equal(hint?.sourceMailId, messageId, name);
            assert(hint.to.every((a: any) => a.address === 'sender@example.invalid'));
            if (name === names[0]) assert.deepEqual(hint, { sourceMailId: messageId, to: [], cc: [] });
            const prepared = await call('draft/create', { kind: 'REPLY', sourceMailId: messageId });
            assert.deepEqual(prepared.to.map((a: any) => a.address), ['sender@example.invalid']);
            await call('draft/remove', { draftId: prepared.id, version: prepared.version });
        }
        const fetchMeta = gateway.fetchMeta;
        try {
            gateway.fetchMeta = async (uids) => {
                const [source] = await fetchMeta(uids);
                source.envelope.from = [];
                return [source];
            };
            await call('draft/create', { kind: 'REPLY', sourceMailId: messageId }, 409);
        } finally {
            gateway.fetchMeta = fetchMeta;
        }
        process.env.MAIL_DISPATCH_MAILBOX_IDS = String(outside);
        assert.equal((await call('thread', { messageId })).reply, null);
        process.env.MAIL_DISPATCH_MAILBOX_IDS = String(primary);
        await sql('UPDATE IncomingMails SET `From`=? WHERE Id=?', ['sender@example.invalid', messageId]);
        assert.equal(await call('attachment', { messageId, part: '2' }), 'Test');
        await call('attachment', { messageId, part: '7' }, 404);
        await call('read', { messageId });
        assert.equal((await call('state')).unread.general, 1);
        assert.equal((await call('state', { personId: second })).unread.general, 2);
        const reply = await call('draft/create', { kind: 'REPLY', sourceMailId: messageId });
        const stillGeneral = async () => {
            for (const who of [personId, second]) {
                assert.equal((await call('thread', { messageId, personId: who })).contractId, null);
                // Druga osoba nie odwiedza listy (test powiadomień poniżej).
                if (who === personId) assert((await call('threads', { view: 'general' })).threads.some((t: any) => t.messageId === messageId));
            }
        };
        await stillGeneral();
        assert((await call('drafts')).drafts.some((d: any) => d.id === reply.id));
        assert.equal((await call('draft/get', { draftId: reply.id })).sourceMailId, messageId);
        await call('draft/remove', { draftId: reply.id, version: reply.version });
        await stillGeneral();
        const active = await call('draft/create', { kind: 'REPLY_ALL', sourceMailId: messageId });
        // Osobna gałąź wyboru umowy po kluczu próby działa także przed nadejściem kopii.
        await add('MailDispatchAttempts', { DispatchId: active.id, Attempt: 1, MessageId: '<reply-' + tag + '@example.invalid>', ThreadKey: keys[0], ClaimedAt: new Date() });
        for (const state of ['SENDING', 'TO_CLARIFY', 'DRAFT']) {
            await sql('UPDATE MailDispatches SET State=? WHERE Id=?', [state, active.id]);
            await stillGeneral();
            assert((await call('drafts')).drafts.some((d: any) => d.id === active.id && d.state === state));
        }
        milestone = await add('Milestones', { Name: tag, ContractId: other.contractId, Status: 'Test' });
        caseId = await add('Cases', { MilestoneId: milestone });
        await sql('UPDATE IncomingMails SET CaseId=? WHERE Id=?', [caseId, messageId]);
        assert.equal((await call('thread', { messageId })).contractId, other.contractId);
        await sql("UPDATE MailDispatches SET State='SENT' WHERE Id=?", [active.id]);
        assert.equal((await call('thread', { messageId })).contractId, first.contractId);
        await call('assign', { messageId, targetContractId: foreign.contractId }, 404);
        await call('assign', { messageId, targetContractId: first.contractId });
        await call('assign', { messageId: next, targetContractId: other.contractId });
        await ToolsDb.transaction((c) => mergeThreads(c, [keys[1]], keys[0]));
        const merged = async () => (await call('threads', { view: 'contract', ...other })).threads[0];
        await sql("UPDATE IncomingMails SET Attachments='[]' WHERE Id=?", [next]);
        assert.equal((await merged()).count, 2);
        const lastId = (await merged()).messageId;
        assert.equal((await merged()).to, null);
        const recipients = 'Kowalski, Jan <jan@example.invalid>, biuro@example.invalid';
        await sql("UPDATE MailboxMessages SET Direction='OUT',ToText=? WHERE IncomingMailId=? AND MailboxId=?", [recipients, lastId, primary]);
        assert.equal((await merged()).to, recipients);
        await sql("UPDATE MailboxMessages SET Direction='IN',ToText=? WHERE IncomingMailId=? AND MailboxId=?", [sender, lastId, primary]);
        assert.equal((await merged()).hasAttachments, true);
        await sql("UPDATE IncomingMails SET Attachments='[]' WHERE Id=?", [initial]);
        assert.equal((await merged()).hasAttachments, false);
        assert.equal((await call('threads', { view: 'contract' })).threads.length, 0);
        assert.equal((await one('SELECT CaseId FROM IncomingMails WHERE Id=?', [initial])).CaseId, caseId);
        await ToolsDb.transaction((c) => mergeThreads(c, [keys[2]], keys[0]));
        for (const id of [initial, next, hidden]) {
            await call('thread', { messageId: id }, 404);
            await call('read', { messageId: id }, 404);
        }
        await senders('ENVI_EMPLOYEE');
        assert.equal((await call('thread', { messageId: initial })).messages.length, 3);
        await senders('ENVI_COOPERATOR');
        await mail(primary, 'fresh');
        await notify();
        assert.equal(notices.length, 3);
        await mail(primary, 'fresh2');
        await notify();
        assert.equal(notices.length, 3);
        await sql('UPDATE MailPersonVisits SET NotifiedAt=UTC_TIMESTAMP()-INTERVAL 25 HOUR WHERE MailboxId=?', [primary]);
        await notify();
        assert.equal(notices.length, 5);
        await notify();
        assert.equal(notices.length, 5);
        console.log('SQL HTTP: access, privacy, personal reads, assignment merge, notices OK', checks);
        // Wysłane spoza FIDmana. Dwie wiadomości w jednej rozmowie przypisanej
        // przez przychodzący oryginał, pozostałe przez sprawę. Wszystkie daty równe.
        const sentPage = (searchText = '', page = 1) =>
            call('threads', { ...other, view: 'sent', searchText, page });
        const idsOf = (page: any) => page.threads.map((r: any) => r.messageId);
        const noLabel = (v: any) => assert(!('confidential' in v));
        const source = await mail(primary, 'incoming-only');
        await call('assign', { messageId: source, targetContractId: other.contractId });
        const topic = keys[keys.length - 1];
        const sentIds: number[] = [];
        for (let i = 0; i < 50; i++) {
            const id = await mail(primary, 'external-' + i);
            sentIds.push(id);
            await sql("UPDATE IncomingMails SET Date='2024-01-01', `From`=?, CaseId=?, ThreadKey=?, Body=?, Attachments=? WHERE Id=?", [
                sender, i < 2 ? null : caseId, i < 2 ? topic : keys[keys.length - 1],
                i === 1 ? 'body-of-second' : 'Test', i === 0 ? '[]' : '[{"filename":"test.pdf"}]', id,
            ]);
            await sql("UPDATE MailboxMessages SET Folder='External',Direction='OUT',ToText=?,CcText=? WHERE IncomingMailId=?", [
                i === 0 ? 'Unikat <unique@example.invalid>' : recipient, i === 1 ? 'copy@example.invalid' : null, id,
            ]);
        }
        const extraCopy = (id: number, direction: string, to: string) => add('MailboxMessages', {
            MailboxId: primary, Folder: 'Archive-' + direction, Direction: direction,
            UidValidity: 1, Uid: id, IncomingMailId: id, ToText: to,
        });
        await extraCopy(sentIds[0], 'OUT', 'Unikat <unique@example.invalid>');
        await extraCopy(sentIds[0], 'IN', 'incoming-recipients@example.invalid');
        await extraCopy(hidden, 'OUT', 'private-recipient@example.invalid');
        await extraCopy(await mail(primary, 'general-only'), 'OUT', recipient);
        const ordered = [...sentIds].reverse();
        const sentList = await sentPage();
        assert.deepEqual(idsOf(sentList), ordered);
        assert.equal(sentList.hasMore, false);
        assert.deepEqual(await sentPage('', 2), { page: 2, hasMore: false, threads: [] });
        assert.deepEqual(await sentPage('private-recipient'), { page: 1, hasMore: false, threads: [] });
        for (const r of sentList.threads) {
            noLabel(r);
            assert.deepEqual([r.direction, r.count, r.unread, r.hasAttachments], ['OUT', 1, 0, r.messageId !== sentIds[0]]);
        }
        assert.equal(sentList.threads[49].to, 'Unikat <unique@example.invalid>');
        assert.deepEqual(idsOf(await call('threads', { view: 'sent' })), []);
        assert.deepEqual(idsOf(await sentPage('unique@example.invalid')), [sentIds[0]]);
        assert.deepEqual(idsOf(await sentPage('copy@example.invalid')), [sentIds[1]]);
        assert.deepEqual(idsOf(await sentPage('body-of-second')), [sentIds[1]]);
        assert.deepEqual(idsOf(await sentPage('incoming-only')), []);
        assert.deepEqual(idsOf(await sentPage('incoming-recipients')), []);
        const opened = await call('thread', { messageId: sentIds[1], ...other });
        noLabel(opened);
        assert.equal(opened.contractId, other.contractId);
        assert.deepEqual(opened.messages.map((m: any) => m.id).sort(), [source, ...sentIds.slice(0, 2)].sort());
        await call('thread', { messageId: hidden, ...other }, 404);
        await senders('ENVI_EMPLOYEE');
        const office = await sentPage();
        assert.equal(office.hasMore, true);
        assert.deepEqual(idsOf(office), [hidden, ...ordered.slice(0, 49)]);
        assert.equal(office.threads[0].confidential, true);
        office.threads.slice(1).forEach(noLabel);
        assert.deepEqual(idsOf(await sentPage('', 2)), [sentIds[0]]);
        assert.deepEqual(idsOf(await sentPage('private-recipient')), [hidden]);
        assert.equal((await call('thread', { messageId: hidden, ...other })).confidential, true);
        const contractPage = await call('threads', { view: 'contract', ...other });
        assert.equal(contractPage.threads.filter((r: any) => r.confidential === true).length, 1);
        assert.equal((await call('draft/get', { draftId: secretDraft.id })).confidential, true);
        const privateReply = await call('draft/create', { kind: 'REPLY', sourceMailId: hidden });
        assert.equal(privateReply.confidential, true);
        const edited = await call('draft/save', { draftId: privateReply.id, version: privateReply.version });
        assert.equal(edited.confidential, true);
        const uploaded = await call('draft/upload', { draftId: edited.id, version: edited.version, ...file });
        assert.equal(uploaded.confidential, true);
        const privateRow = (await call('drafts')).drafts.find((r: any) => r.id === uploaded.id);
        assert.equal(privateRow.confidential, true);
        assert.equal(privateRow.updatedAt, (await one('SELECT UpdatedAt FROM MailDispatches WHERE Id=?', [uploaded.id])).UpdatedAt.toISOString());
        await senders('ENVI_COOPERATOR');
        assert(!(await call('drafts')).drafts.some((d: any) => d.id === uploaded.id));
        await call('draft/get', { draftId: uploaded.id }, 404);
        console.log('Sent: inspector 50+0, office 50+1, 2 sent in one thread, duplicate copies, search and privacy OK');
        const newDraft = async () => {
            const created = await call('draft/create', { kind: 'NEW' });
            return call('draft/save', {
                draftId: created.id,
                version: created.version,
                subject: 'Test',
                to: [{ name: '', address: recipient }],
                cc: [],
                bodyText: 'Test',
            });
        };
        const waitFor = async (draftId: number, condition: (d: any) => boolean) => {
            for (let i = 0; i < 100; i++) {
                const row = await one('SELECT * FROM MailDispatches WHERE Id=?', [draftId]);
                if (condition(row)) return row;
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new Error('Nie zakończono próby');
        };
        const submitted = await newDraft();
        const draftId = submitted.id;
        const change = { draftId, version: submitted.version };
        const publicRow = (await call('drafts')).drafts[0];
        assert.equal(publicRow.id, draftId);
        assert.equal(publicRow.updatedAt, new Date(publicRow.updatedAt).toISOString());
        noLabel(publicRow);
        noLabel(submitted);
        await call('draft/save', { ...change, selection: [{ key: 'DRIVE:outside', version: '1' }] }, 404);
        await call('draft/save', { ...change, version: 1 }, 409);
        await call('draft/get', { draftId, personId: second }, 404);
        await call('draft/get', { draftId, ...other }, 404);
        const files = await call('draft/files', { draftId });
        assert.equal(files.files[0].key, 'DRIVE:fileA');
        const driveDraft = await newDraft();
        const withDrive = await call('draft/save', {
            draftId: driveDraft.id,
            version: driveDraft.version,
            selection: [{ key: 'DRIVE:fileA', version: '4' }],
        });
        const preview = { draftId: driveDraft.id, version: withDrive.version, index: 0 };
        assert.equal(await call('draft/file', preview), 'Test');
        driveFile.parents = ['outside'];
        await call('draft/file', preview, 404);
        driveFile.parents = [tag];
        const [upload, replay] = await Promise.all([
            call('draft/upload', { ...change, ...file }),
            call('draft/upload', { ...change, ...file }),
        ]);
        assert.equal(replay.version, upload.version);
        assert.equal(upload.attachments.length, 1);
        assert.equal((await call('draft/upload', { ...change, ...file })).attachments.length, 1);
        await call('draft/upload', { ...change, ...file, filename: 'different.txt' }, 409);
        const current = { draftId, version: upload.version };
        assert.equal(await call('draft/file', { ...current, index: 0 }), 'Test');
        await call('draft/file', { ...current, personId: second, index: 0 }, 404);
        const chunks = async (id: number) =>
            Number((await one('SELECT COUNT(*) n FROM MailDispatchUploads WHERE DispatchId=?', [id])).n);
        assert.equal(await chunks(draftId), 1);
        await sql('DELETE FROM PersonProjects WHERE PersonId=?', [personId]);
        await call('draft/save', current, 403);
        await call('draft/send', current, 403);
        await add('PersonProjects', { PersonId: personId, ProjectOurId: a.OurId });
        const races = await Promise.all([call('draft/send', current, 0), call('draft/send', current, 0)]);
        assert.deepEqual(races.sort(), [200, 409]);
        const accepted = await waitFor(draftId, (d) => d.State === 'SENT' && d.CopyState === 'OK');
        assert.equal(accepted.ClaimedBy, personId);
        assert.equal(await chunks(draftId), 0);
        await call('draft/send', current, 409);
        assert.equal((await call('draft/get', { draftId })).state, 'SENT');
        assert.equal(delivered, 1);
        assert.equal(copies, 1);
        const lostHttp = await newDraft();
        const lostRequest = { draftId: lostHttp.id, version: lostHttp.version };
        await assert.rejects(call('draft/send', lostRequest, 200, { 'x-test-lose-response': '1' }), /fetch failed/);
        await waitFor(lostHttp.id, (d) => d.State === 'SENT' && d.CopyState === 'OK');
        assert.equal((await call('draft/get', { draftId: lostHttp.id })).state, 'SENT');
        await call('draft/send', lostRequest, 409);
        assert.equal(delivered, 2);
        const uncertain = await newDraft();
        const lost = { draftId: uncertain.id, version: uncertain.version };
        drop = true;
        await call('draft/send', lost);
        await waitFor(uncertain.id, (d) => d.State === 'TO_CLARIFY');
        const result = await call('draft/get', { draftId: uncertain.id });
        assert.equal(result.clarifyReason, 'UNKNOWN');
        assert.equal(result.preparationFailed, false);
        await call('draft/send', { draftId: uncertain.id, version: result.version }, 409);
        assert.equal(delivered, 3);
        drop = false;
        const revoked = await newDraft();
        const original = MailDispatchRepository.prototype.refreshClaim;
        MailDispatchRepository.prototype.refreshClaim = async function (d) {
            if (d.id === revoked.id) await sql('UPDATE PersonAccounts SET FidmanEnabled=0 WHERE PersonId=?', [personId]);
            return original.call(this, d);
        };
        await call('draft/send', { draftId: revoked.id, version: revoked.version });
        const stopped = await waitFor(revoked.id, (d) => d.State === 'DRAFT' && d.LastError);
        assert.equal(stopped.SmtpStartedAt, null);
        assert.equal(delivered, 3);
        MailDispatchRepository.prototype.refreshClaim = original;
        await sql('UPDATE PersonAccounts SET FidmanEnabled=1 WHERE PersonId=?', [personId]);
        const removed = await newDraft();
        MailDispatchRepository.prototype.refreshClaim = async function (d) {
            if (d.id === removed.id) await sql('DELETE FROM PersonProjects WHERE PersonId=?', [personId]);
            return original.call(this, d);
        };
        await call('draft/send', { draftId: removed.id, version: removed.version });
        const withdrawn = await waitFor(removed.id, (d) => d.State === 'DRAFT' && d.LastError);
        assert.equal(withdrawn.SmtpStartedAt, null);
        assert.equal(delivered, 3);
        MailDispatchRepository.prototype.refreshClaim = original;
        await add('PersonProjects', { PersonId: personId, ProjectOurId: a.OurId });
        const corrupted = await newDraft();
        const stored = await call('draft/upload', { draftId: corrupted.id, version: corrupted.version, ...file });
        await sql("UPDATE MailDispatchUploads SET Content='oops' WHERE DispatchId=?", [corrupted.id]);
        await call('draft/send', { draftId: corrupted.id, version: stored.version });
        const failed = await waitFor(corrupted.id, (d) => d.State === 'DRAFT' && d.LastError);
        assert.equal(failed.SmtpStartedAt, null);
        assert.equal(delivered, 3);
        const detached = await call('draft/save', { draftId: corrupted.id, version: failed.Version, selection: [] });
        assert.equal(await chunks(corrupted.id), 0);
        const big = await call('draft/upload', {
            draftId: corrupted.id,
            version: detached.version,
            ...file,
            uploadId: 'big',
            base64: Buffer.alloc(25 * 1024 * 1024).toString('base64'),
        });
        assert.equal(await chunks(corrupted.id), 7);
        await call(
            'draft/upload',
            {
                draftId: corrupted.id,
                version: big.version,
                ...file,
                uploadId: 'overflow',
                base64: Buffer.alloc(14 * 1024 * 1024).toString('base64'),
            },
            400,
        );
        await call('draft/remove', { draftId: corrupted.id, version: big.version });
        await call('draft/get', { draftId: corrupted.id }, 404);
        const trash = await newDraft();
        const trashWithFile = await call('draft/upload', { draftId: trash.id, version: trash.version, ...file });
        await call('draft/remove', { draftId: trash.id, version: trashWithFile.version });
        await sql('UPDATE MailDispatches SET DeletedAt=UTC_TIMESTAMP()-INTERVAL 31 DAY WHERE Id=?', [trash.id]);
        await ToolsDb.transaction((conn) => new MailDispatchRepository().purgeExpired(conn));
        assert.equal(await chunks(trash.id), 0);
        // Blokujemy wyłącznie wiersz testowego szkicu na osobnym połączeniu.
        const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
        const locked = async (id: number, work: () => Promise<void>) => {
            const conn = await ToolsDb.pool.getConnection();
            try {
                await conn.beginTransaction();
                await conn.query('SELECT Id FROM MailDispatches WHERE Id=? FOR UPDATE', [id]);
                await work();
            } finally {
                await conn.rollback();
                conn.release();
            }
        };
        const waiting = async (id: number) => {
            for (let i = 0; i < 100; i++) {
                const row = await one(
                    `SELECT COUNT(*) n FROM information_schema.PROCESSLIST WHERE DB=DATABASE() AND ID<>CONNECTION_ID()
                    AND (INFO LIKE ? OR INFO LIKE ?)`,
                    ['%FROM MailDispatches d WHERE Id=' + id + ' %FOR UPDATE', 'UPDATE MailDispatches SET %WHERE Id=' + id + ' %'],
                );
                if (row.n) return;
                await pause(30);
            }
            throw new Error('Nie zaobserwowano blokady szkicu');
        };
        for (const firstOp of ['save', 'send']) {
            const d = await newDraft();
            const unchanged = await call('draft/save', { draftId: d.id, version: d.version });
            assert.deepEqual(unchanged, { ...d, version: d.version + 1 });
            const params = { draftId: d.id, version: unchanged.version };
            const before: number = delivered;
            const pending: Promise<number>[] = [];
            await locked(d.id, async () => {
                pending.push(call('draft/' + firstOp, params, 0));
                await waiting(d.id);
                pending.push(call(firstOp === 'save' ? 'draft/send' : 'draft/save', params, 0));
                await pause(200);
            });
            const statuses = await Promise.all(pending);
            assert.deepEqual(statuses, [200, 409]);
            if (firstOp === 'send') await waitFor(d.id, (r) => r.State === 'SENT' && r.CopyState === 'OK');
            const final = await call('draft/get', { draftId: d.id });
            assert.equal(final.state, firstOp === 'save' ? 'DRAFT' : 'SENT');
            assert.equal(delivered - before, firstOp === 'save' ? 0 : 1);
            console.log('Locked race', firstOp, statuses, final.state, 'SMTP', delivered - before);
        }
        const abandoned = await newDraft();
        const abort = new AbortController();
        const beforeAbort = delivered;
        await locked(abandoned.id, async () => {
            const request = fetch('http://127.0.0.1:' + port(http) + '/fidmanMail/draft/send', {
                method: 'POST', signal: abort.signal,
                headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
                body: JSON.stringify({ ...identity, draftId: abandoned.id, version: abandoned.version }),
            });
            await waiting(abandoned.id);
            abort.abort();
            await assert.rejects(request, { name: 'AbortError' });
            await pause(100);
        });
        // Zapytanie blokujące zaczeka na koniec transakcji wysyłki.
        const afterAbort = await ToolsDb.transaction<RowDataPacket>(async (conn) => {
            const [rows] = await conn.query<RowDataPacket[]>(
                'SELECT State,Attempt,Version FROM MailDispatches WHERE Id=? FOR UPDATE', [abandoned.id],
            );
            return rows[0];
        });
        console.log('Abandoned before claim', afterAbort.State, afterAbort.Attempt);
        if (afterAbort.State !== 'DRAFT') await waitFor(abandoned.id, (r) => r.State === 'SENT' && r.CopyState === 'OK');
        assert.equal(afterAbort.State, 'DRAFT');
        assert.equal(afterAbort.Attempt, 0);
        assert.equal(afterAbort.Version, abandoned.version);
        assert.equal(delivered, beforeAbort);
        const blocked = await newDraft(), independent = await newDraft();
        const sample = await mail(primary, 'queue');
        const pending: Promise<number>[] = [];
        let completedBeforeUnlock = 0, unlocked = false;
        const started = Date.now();
        const elapsed = () => Date.now() - started;
        const reads = [
            ['state', {}], ['threads', { view: 'general' }], ['thread', { messageId: sample }],
            ['drafts', {}], ['draft/get', { draftId: blocked.id }],
        ] as const;
        await locked(blocked.id, async () => {
            const params = { draftId: blocked.id, version: blocked.version };
            pending.push(call('draft/save', params, 0));
            await waiting(blocked.id);
            pending.push(call('draft/send', { draftId: independent.id, version: independent.version }, 0)
                .then((status) => { console.log('Other draft send', status, elapsed()); return status; }));
            await pause(200);
            const locks = await one(
                `SELECT COUNT(*) n FROM information_schema.PROCESSLIST WHERE DB=DATABASE() AND ID<>CONNECTION_ID()
                AND INFO LIKE ?`, ['%FROM Mailboxes WHERE Id = ' + primary + ' FOR UPDATE'],
            );
            console.log('Waiting on mailbox FOR UPDATE', locks.n);
            console.log('Single blocked save + send, state', await call('state', {}, 0), elapsed());
            pending.push(call('draft/save', params, 0));
            await pause(200);
            for (const [op, body] of reads) {
                pending.push(call(op, body, 0).then((status) => {
                    if (!unlocked) completedBeforeUnlock++;
                    console.log('Read', op, status, elapsed());
                    return status;
                }));
            }
            await pause(3300);
            console.log('Unlock', elapsed(), 'completed reads', completedBeforeUnlock);
            unlocked = true;
        });
        const statuses = await Promise.all(pending);
        await waitFor(independent.id, (r) => r.State === 'SENT' && r.CopyState === 'OK');
        assert.equal(completedBeforeUnlock, reads.length);
        assert.deepEqual(statuses.slice(3), reads.map(() => 200));
        assert.deepEqual([...verified].sort(), Object.keys(examples).sort());
        console.log('Verified HTTP responses:', verified.size);
        console.log(
            'SQL HTTP: uploads, simultaneous sends, lost reply, UNKNOWN, revoked access, checksum, cleanup OK',
            checks,
            'SMTP',
            delivered,
            'copies',
            copies,
        );
    } finally {
        http.close();
        smtp.close();
        if (boxes.length) {
            const drafts = (await sql('SELECT Id FROM MailDispatches WHERE MailboxId IN (?)', [boxes])).map(
                (r: any) => r.Id,
            );
            const attempts = await sql(
                'SELECT a.MessageId FROM MailDispatchAttempts a JOIN MailDispatches d ON a.DispatchId=d.Id WHERE d.MailboxId IN (?)',
                [boxes],
            );
            const sent = attempts.map((r: any) => r.MessageId).filter(Boolean);
            if (sent.length) {
                await sql('DELETE FROM MailDispatchRaw WHERE MessageId IN (?)', [sent]);
                keys.push(...sent);
            }
            await sql(
                'DELETE a FROM MailDispatchAttempts a JOIN MailDispatches d ON a.DispatchId=d.Id WHERE d.MailboxId IN (?)',
                [boxes],
            );
            await sql('DELETE FROM MailDispatches WHERE MailboxId IN (?)', [boxes]);
            for (const table of [
                'MailboxSyncStates',
                'MailboxMessages',
                'MailContractAssignments',
                'MailPersonReads',
                'MailPersonVisits',
            ])
                await sql('DELETE FROM ?? WHERE MailboxId IN (?)', [table, boxes]);
            await sql('DELETE FROM Mailboxes WHERE Id IN (?)', [boxes]);
            if (drafts.length)
                for (const table of ['MailDispatchUploads', 'MailDispatchAttempts'])
                    assert.equal((await one('SELECT COUNT(*) n FROM ?? WHERE DispatchId IN (?)', [table, drafts])).n, 0);
            for (const table of [
                'MailboxMessages',
                'MailContractAssignments',
                'MailPersonReads',
                'MailPersonVisits',
                'MailDispatches',
            ])
                assert.equal((await one('SELECT COUNT(*) n FROM ?? WHERE MailboxId IN (?)', [table, boxes])).n, 0);
        }
        if (keys.length) {
            await sql('DELETE FROM MailThreadPrivacy WHERE ThreadKey IN (?)', [keys]);
            await sql('DELETE FROM IncomingMails WHERE MessageId IN (?)', [keys]);
        }
        if (persons.length) {
            await sql('DELETE FROM PersonProjects WHERE PersonId IN (?)', [persons]);
            await sql('DELETE FROM PersonAccounts WHERE PersonId IN (?)', [persons]);
            await sql('DELETE FROM Persons WHERE Id IN (?)', [persons]);
        }
        await sql('DELETE FROM Entities WHERE Id=?', [entity]);
        if (caseId) await sql('DELETE FROM Cases WHERE Id=?', [caseId]);
        if (milestone) await sql('DELETE FROM Milestones WHERE Id=?', [milestone]);
        if (contracts.length) await sql('DELETE FROM Contracts WHERE Id IN (?)', [contracts]);
        if (projects.length) await sql('DELETE FROM Projects WHERE Id IN (?)', [projects]);
        const remains = await one(
            'SELECT (SELECT COUNT(*) FROM Projects WHERE Name LIKE ?)+(SELECT COUNT(*) FROM Persons WHERE EntityId=?)+(SELECT COUNT(*) FROM IncomingMails WHERE Account=?)+(SELECT COUNT(*) FROM Mailboxes WHERE Code LIKE ?) n',
            [tag + '%', entity, tag, tag + '%'],
        );
        assert.equal(Number(remains.n), 0);
        console.log('SQL cleanup:', remains.n);
    }
}
main()
    .catch((e) => {
        console.error(e.code, e.message, e.stack?.split('\n').slice(1, 5));
        process.exitCode = 1;
    })
    .finally(() => ToolsDb.pool.end());
