import { hiddenMailSql } from '../../incomingMails/CorrespondenceRepository';
import ImapSentAppender, { CopyMismatch } from '../ImapSentAppender';
import { sha256 } from '../dispatchComposer';
import MailDispatchRepository from '../MailDispatchRepository';

const id = '<ps-test@envi.com.pl>';
const raw = Buffer.from('Message-ID: ' + id + '\r\n\r\nTreść\r\n');
const hash = sha256(raw);
function fake() {
    const client = {
        search: jest.fn().mockResolvedValue([7]),
        fetchOne: jest.fn().mockResolvedValue({ uid: 7, source: raw }),
        append: jest.fn(),
    };
    return { client, ensure: () => new ImapSentAppender(client as any).ensure('Sent', id, hash, raw) };
}
test('utrata odpowiedzi po APPEND, ponowienie po restarcie znajduje te same bajty', async () => {
    const { client, ensure } = fake();
    client.search.mockResolvedValueOnce([]);
    client.append.mockRejectedValueOnce(new Error('socket'));
    await expect(ensure()).rejects.toThrow('socket');
    expect(await ensure()).toBe(7);
    expect(client.append).toHaveBeenCalledTimes(1);
    expect(client.append).toHaveBeenCalledWith('Sent', raw, ['\\Seen']);
    expect(client.search).toHaveBeenCalledWith({ header: { 'Message-ID': id } }, { uid: true });
});
test('spóźniony wynik SEARCH po limicie zadania nie uruchamia APPEND', async () => {
    const { client } = fake();
    client.search.mockResolvedValueOnce([]);
    const controller = new AbortController();
    const pending = new ImapSentAppender(client as any).ensure('Sent', id, hash, raw, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.append).not.toHaveBeenCalled();
});
test('false i błąd SEARCH nie uprawniają do APPEND', async () => {
    const { client, ensure } = fake();
    client.search.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error());
    await expect(ensure()).rejects.toThrow();
    await expect(ensure()).rejects.toThrow();
    expect(client.append).not.toHaveBeenCalled();
});
test('wielokrotne trafienia, obce ID i inna suma wymagają człowieka', async () => {
    const { client, ensure } = fake();
    client.search.mockResolvedValueOnce([7, 8]);
    await expect(ensure()).rejects.toBeInstanceOf(CopyMismatch);
    client.fetchOne.mockResolvedValueOnce({ uid: 7, source: Buffer.concat([raw, Buffer.from('x')]) });
    await expect(ensure()).rejects.toBeInstanceOf(CopyMismatch);
    const other = Buffer.from('Message-ID: extra' + id + '\r\n\r\n');
    client.fetchOne.mockResolvedValueOnce({ uid: 7, source: other });
    await expect(new ImapSentAppender(client as any).ensure('Sent', id, sha256(other), other)).rejects.toBeInstanceOf(CopyMismatch);
    expect(client.append).not.toHaveBeenCalled();
});
test('porcje raw do 4 MiB i weryfikacja rzeczywistego położenia przed usunięciem', async () => {
    const c = { execute: jest.fn(), query: jest.fn().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([[{ IncomingMailId: 12 }]]) };
    const r = new MailDispatchRepository();
    const d = { id: 9, messageId: id, attempt: 7 } as any;
    const bytes = Buffer.alloc(4194305);
    await r.storeRaw(c as any, d, bytes, sha256(bytes));
    expect(c.execute.mock.calls.map(([, args]) => args[2].length)).toEqual([4194304, 1]);
    expect(await r.confirmCopy(c as any, d, 'Sent', '10', 7, 11)).toBe(false);
    expect(c.query).toHaveBeenCalledTimes(2);
});

test.each([0, 1])('potwierdzenie kopii pod kluczem pochodnym wymaga wpisu próby (%i)', async affectedRows => {
    const query = jest.fn().mockResolvedValueOnce([[{ IncomingMailId: 71 }]])
        .mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows }]).mockResolvedValue([[]]);
    const d = { id: 9, mailboxId: 1, attempt: 2, messageId: id } as any;
    const result = new MailDispatchRepository().confirmCopy({ query } as any, d, 'Sent', '10', 7, 71);
    if (affectedRows) await expect(result).resolves.toBe(true);
    else {
        await expect(result).rejects.toThrow('historii');
        expect(query).toHaveBeenCalledTimes(3);
    }
    expect(query.mock.calls[2]).toEqual(['UPDATE MailDispatchAttempts SET ? WHERE DispatchId=? AND Attempt=?',
        [{ IncomingMailId: 71 }, 9, 2]]);
    expect(hiddenMailSql).toContain('MailDispatchAttempts a WHERE a.IncomingMailId=im.Id)');
});

test('potwierdzenie kopii zapisuje sprawę i powiązanie robocze w tej samej transakcji', async () => {
    const query = jest.fn().mockResolvedValueOnce([[{ IncomingMailId: 71 }]]).mockResolvedValue([{ affectedRows: 1 }]);
    const d = { id: 9, mailboxId: 1, attempt: 2, messageId: id, caseId: 31, regardingLetterId: 88, claimedBy: 7 } as any;
    expect(await new MailDispatchRepository().confirmCopy({ query } as any, d, 'Sent', '10', 7, 71)).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE IncomingMails SET CaseId'), [31, 71]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO Letters_Mails'), [88, 71, 'ABOUT', 7]);
});

test('P1.1 ochrona obejmuje pierwotny identyfikator przy kluczu pochodnym', () => {
    expect(hiddenMailSql).toContain('im.OriginalMessageId');
});
test('P2.3 późna kopia uzupełnia wyłącznie puste pola', async () => {
    const query = jest.fn().mockResolvedValueOnce([[{ IncomingMailId: 71 }]]).mockResolvedValue([{ affectedRows: 1 }]);
    await new MailDispatchRepository().confirmCopy({ query } as any, { caseId: 4, regardingLetterId: 9 } as any, 'Sent', '2', 1, 71);
    const sql = query.mock.calls.map(call => String(call[0])), at = sql.findIndex(text => text.includes('SET CaseId='));
    expect(sql[at]).toContain('COALESCE(CaseId,');
    expect(sql[at]).toContain('CaseManuallySet');
    // Kolejność blokad: pismo, mail, dopiero potem zmiana maila. Odwrotna zakleszcza się z powiązaniem robionym przez człowieka.
    expect(at).toBeGreaterThan(sql.findIndex(text => text.includes('FROM Letters WHERE Id=? FOR UPDATE')));
});
