import nodemailer from 'nodemailer';
import { DatabaseSync } from 'node:sqlite';
import ToolsDb from '../../../tools/ToolsDb';
import SmtpDispatchGateway from '../SmtpDispatchGateway';
import MailDispatchRepository from '../MailDispatchRepository';
import { addresses } from '../dispatchRules';

jest.mock('nodemailer');
jest.mock('../../../mailboxes/MailboxPasswordService', () => ({ mailboxPassword: jest.fn(() => 'fake') }));

test('transport STARTTLS dostaje dokładne bajty i wyłącznie dozwoloną kopertę', async () => {
    const transport = {
        sendMail: jest.fn().mockResolvedValue({ response: '250 OK', accepted: ['a@test.pl'], rejected: ['b@test.pl'] }),
        close: jest.fn(),
    };
    (nodemailer.createTransport as jest.Mock).mockReturnValue(transport);
    const raw = Buffer.from('mime');
    const box = { address: 'p@test.pl' } as any;
    const d = { fromAddress: box.address, to: addresses('a@test.pl'), cc: addresses('b@test.pl') } as any;
    process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = 'a@test.pl';
    await expect(SmtpDispatchGateway.send(box, d, raw)).rejects.toMatchObject({ status: 400 });
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = '[ab]@test.pl';
    try {
        expect((await SmtpDispatchGateway.send(box, d, raw)).result).toBe('ACCEPTED');
        expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587, requireTLS: true, auth: { user: box.address, pass: 'fake' } }));
        expect(transport.sendMail).toHaveBeenCalledWith({ raw, envelope: { from: box.address, to: ['a@test.pl', 'b@test.pl'] } });
        expect(transport.close).toHaveBeenCalled();
    } finally { delete process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST; }
});
test('SQL bramki wyklucza drugiego pracownika i starą próbę', async () => {
    const conn = { query: jest.fn().mockResolvedValue([{ affectedRows: 0 }]) };
    const r = new MailDispatchRepository();
    const claimedAt = new Date(0);
    expect(await r.startSmtp(conn as any, { id: 5, attempt: 7, rawSha256: 'hash', claimedAt } as any)).toBe(0);
    expect(conn.query).toHaveBeenCalledWith(expect.stringMatching(/ClaimedAt=\?\s+WHERE Id=\? AND State='SENDING' AND Attempt=\? AND SmtpStartedAt IS NULL AND RawSha256=\?/), [claimedAt, 5, 7, 'hash']);
});

test('SQL kopii: cztery błędy pozwalają ponowić, piąty kończy próby, niezgodność kończy je od razu', async () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec(`CREATE TABLE MailDispatches (Id,Attempt,CopyAttempts,CopyState,CopyError);
            INSERT INTO MailDispatches VALUES (5,7,0,'PENDING',NULL)`);
        jest.spyOn(ToolsDb, 'pool', 'get').mockReturnValue({
            query: async (sql: string, params: number[]) => db.prepare(sql).run(...params),
        } as any);
        const repo = new MailDispatchRepository();
        const d = { id: 5, attempt: 7 } as any;
        const row = () => db.prepare('SELECT * FROM MailDispatches').get();
        for (let i = 1; i < 5; i++) {
            await repo.copyFailure(d, false);
            expect(row()).toMatchObject({ CopyState: 'PENDING', CopyAttempts: i });
        }
        await repo.copyFailure(d, false);
        await repo.copyFailure(d, false);
        expect(row()).toMatchObject({ CopyState: 'FAILED', CopyAttempts: 5, CopyError: expect.stringContaining('5 próbach') });
        db.exec("UPDATE MailDispatches SET CopyState='PENDING',CopyAttempts=0");
        await repo.copyFailure(d, true);
        expect(row()).toMatchObject({ CopyState: 'FAILED', CopyAttempts: 1, CopyError: expect.stringContaining('Niezgodna') });
    } finally { db.close(); }
});
