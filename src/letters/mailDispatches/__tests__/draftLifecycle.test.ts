import DraftController from '../MailDispatchController';
import Controller from '../DeliveryController';
import Repository from '../MailDispatchRepository';
import ToolsGd from '../../../tools/ToolsGd';
import ToolsDb from '../../../tools/ToolsDb';
import MailboxController from '../../../mailboxes/MailboxController';

jest.mock('../../../tools/ToolsDb');
jest.mock('../../../tools/ToolsGd');
jest.mock('../../../mailboxes/MailboxController');
jest.mock('../SmtpDispatchGateway');
jest.mock('../ImapSentAppender');

const actor = { user: { enviId: 7, isPersonAgent: true } } as any;
const box = { id: 5, project: 'Projekt', address: 'projekt@test.pl', contractId: 13 };
const input = { kind: 'NEW', mailboxId: 5 };
const file = { id: 'pdf', name: 'a.pdf', size: '20', version: '2', modifiedTime: '2026-01-01',
    md5Checksum: 'hash', mimeType: 'application/pdf' };
const selection = [{ key: 'DRIVE:pdf', version: '2' }];
let saved: any;
const repo = {
    boxes: async (ids: number[]) => ids.includes(5) ? [box] : [],
    letter: jest.fn(), folders: jest.fn(), candidates: async () => [],
    person: async () => ({ name: 'Jan', phone: null }),
    find: async ({ letterId }: any) => saved && (!letterId || saved.letterId === letterId) ? [{ ...saved }] : [],
    insertDraft: jest.fn(async d => { saved = { ...d, id: 1, version: 1, state: 'DRAFT', attempt: 0 }; return 1; }),
    updateDraft: jest.fn(async d => { saved = { ...d, version: d.version + 1 }; return 1; }),
    removeDraft: jest.fn(async () => { saved.deletedAt = new Date(); saved.version++; return 1; }),
    restoreDraft: jest.fn(async () => { saved.deletedAt = null; saved.version++; return 1; }),
};
const service = new Controller(repo as any);
const meta = ToolsGd.getFileOrFolderMetaDataById as jest.Mock;
beforeEach(() => {
    saved = undefined;
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5,6]);
    repo.letter.mockResolvedValue({ id: 9, number: 'P-9', folder: 'LETTER', isOur: 1, status: 'Projekt' });
    repo.folders.mockResolvedValue({ caseFolder: 'CASE', contractFolder: 'CONTRACT' });
    jest.spyOn(DraftController as any, 'withAuth').mockImplementation(async (fn: any) => fn(null, {}));
});
afterEach(() => { delete process.env.MAIL_DISPATCH_MAILBOX_IDS; jest.restoreAllMocks(); jest.clearAllMocks(); });

test('nowa wiadomość bez źródła, autor z sesji i odmowa poza pilotażem', async () => {
    await expect(service.createDraft(actor, { ...input, mailboxId: 6 })).rejects.toMatchObject({ status: 404 });
    expect(repo.insertDraft).not.toHaveBeenCalled();
    expect(await service.senders(actor)).toEqual([{ id: 5, address: box.address, project: box.project, contractId: 13 }]);
    expect(await service.createDraft(actor, { ...input, subject: 'Start', to: 'x@test.pl' }))
        .toMatchObject({ ...input, subject: 'Start', to: [{ address: 'x@test.pl' }], isByAgent: 1, sourceMailId: null, letterId: null });
    expect(await service.save(actor, 1, { version: 1, subject: 'Temat', bodyText: 'Treść', to: 'a@test.pl' }))
        .toMatchObject({ subject: 'Temat', to: [{ address: 'a@test.pl' }] });
});
test('powiązanie robocze wymaga widocznego pisma i wyklucza formalne', async () => {
    await expect(service.createDraft(actor, { letterId: 8, regardingLetterId: 9 })).rejects.toMatchObject({ status: 400 });
    expect(await service.createDraft(actor, { ...input, regardingLetterId: 9 })).toMatchObject({ regardingLetter: { number: 'P-9' } });
    await expect(service.save(actor, 1, { version: 1, letterId: 8 })).rejects.toMatchObject({ status: 400 });
    repo.letter.mockResolvedValue(undefined);
    await expect(service.get(actor, 1)).rejects.toMatchObject({ status: 404 });
    expect(await service.list(actor, {})).toEqual([]);
});
test.each(['CASE','CONTRACT','LETTER'])('pochodzenie i wersja pliku %s przy zapisie i wysyłce', async source => {
    await service.createDraft(actor, { ...input, caseId: 4, regardingLetterId: 9 });
    (ToolsGd.getFilesMetaData as jest.Mock).mockImplementation(async (_, folder) => folder === source ? [file] : []);
    const edit = { version: 1, selection, subject: 'Temat', to: 'a@test.pl' };
    meta.mockResolvedValue({ ...file, parents: ['OBCE'] });
    await expect(service.save(actor, 1, edit)).rejects.toMatchObject({ status: 404 });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    meta.mockResolvedValue({ ...file, parents: [source] });
    expect(await service.save(actor, 1, edit)).toMatchObject({ attachments: [{ source }] });
    meta.mockResolvedValue({ ...file, parents: ['OBCE'] });
    await expect(service.send(actor, 1, { version: 2 })).rejects.toMatchObject({ status: 404 });
    meta.mockResolvedValue({ ...file, parents: [source], version: '3' });
    await expect(service.send(actor, 1, { version: 2 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('zmianie') });
});
test('kosz zachowuje próby, odrzuca wysłanie i edycję, pozwala przywrócić bieżącą wersję', async () => {
    await service.createDraft(actor, input);
    saved.attempt = 2;
    await service.remove(actor, 1, 1);
    const error = { status: 409, message: 'Szkic przeniesiono do kosza' };
    await expect(service.send(actor, 1, { version: 1 })).rejects.toMatchObject(error);
    await expect(service.save(actor, 1, { version: 1 })).rejects.toMatchObject(error);
    await expect(service.restore(actor, 1, 1)).rejects.toMatchObject({ status: 409 });
    expect(await service.restore(actor, 1, 2)).toMatchObject({ attempt: 2, version: 3, deletedAt: null });
});
test('termin przywrócenia jest sprawdzany atomowo także przy wyścigu z upływem 30 dni', async () => {
    const query = jest.fn().mockResolvedValue([{ affectedRows: 0 }]);
    Object.defineProperty(ToolsDb, 'pool', { configurable: true, value: { query } });
    expect(await new Repository().restoreDraft({ id: 1, version: 7 } as any)).toBe(0);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DeletedAt > UTC_TIMESTAMP(3) - INTERVAL 30 DAY'), [1,7]);
});

test('kosz zwalnia wszystkie klucze pisma i oddziela treść od historii prób', async () => {
    const query = jest.fn().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([[{ Id: 41 }]]);
    (ToolsDb.transaction as jest.Mock).mockImplementation(fn => fn({ query }));
    expect(await new Repository().removeDraft({ id: 5, attempt: 2, version: 3 } as any, 7)).toBe(1);
    expect(query.mock.calls[0][1]).toEqual([7,5,3,2]);
    expect(query.mock.calls[0][0]).toContain('LetterId=NULL,RepliesToLetterId=NULL,RegardingLetterId=NULL');
    expect(query.mock.calls[1][0]).toContain('INTERVAL 30 DAY');
    expect(query.mock.calls[2][0]).toContain('Attempt=0');
    expect(query.mock.calls[3][0]).toContain('DELETE r FROM MailDispatchRaw');
    expect(query.mock.calls[4][0]).toContain("BodyText=''");
});
test('robocze powiązanie nie zajmuje formalnego zlecenia', async () => {
    await service.createDraft(actor, { ...input, regardingLetterId: 9 });
    Object.assign(repo, { recipients: async () => [] });
    (ToolsGd.getFilesMetaData as jest.Mock).mockResolvedValue([]);
    expect(await service.createDraft(actor, { letterId: 9 })).toMatchObject({ kind: 'LETTER', letterId: 9, regardingLetterId: null });
    expect(repo.insertDraft).toHaveBeenCalledTimes(2);
});
