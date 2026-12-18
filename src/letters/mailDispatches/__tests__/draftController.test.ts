import Controller from '../MailDispatchController';
import MailboxController from '../../../mailboxes/MailboxController';
import { ready } from '../dispatchRules';

jest.mock('../../../mailboxes/MailboxController');
jest.mock('../../../tools/ToolsDb');
jest.mock('../../../tools/ToolsGd');
jest.mock('../../incomingMails/ImapMailboxGateway');

const actor = { user: { enviId: 7 } } as any;
const box = { id: 5, project: 'Projekt', address: 'projekt@test.pl' };
beforeEach(() => {
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5]);
});
afterEach(() => { delete process.env.MAIL_DISPATCH_MAILBOX_IDS; });
test('utworzenie jest idempotentne, wieloznaczna odpowiedź wymaga świadomego wyboru i edycja zmienia ID', async () => {
    let saved: any;
    const repo = {
        boxes: async () => [box],
        letter: async (id: number) => id === 4 ? { id, isOur: 1, number: '42', description: 'Opis', related: 'x' } : undefined,
        find: async () => saved ? [{ ...saved }] : [],
        person: async () => ({ name: 'Jan', phone: null }),
        recipients: async () => [{ role: 'MAIN', email: 'a@test.pl' }, { role: 'CC', email: 'p@envi.com.pl' }],
        candidates: async () => [{ id: 8 }, { id: 9 }],
        insertDraft: jest.fn(async draft => {
            saved = { ...draft, id: 1, state: 'DRAFT', version: 1, attempt: 0 };
            return 1;
        }),
        updateDraft: jest.fn(async draft => { saved = { ...draft, version: draft.version + 1 }; return 1; }),
    };
    const controller = new Controller(repo as any);
    const draft = await controller.createDraft(actor, { letterId: 4 });
    expect(draft.letter).toEqual({ number: '42', description: 'Opis' });
    expect(draft).toMatchObject({ fromAddress: box.address, cc: [], repliesToLetterId: null, needsReplyChoice: true });
    expect((await controller.createDraft(actor, { letterId: 4 })).id).toBe(1);
    expect(repo.insertDraft).toHaveBeenCalledTimes(1);
    expect(() => ready(saved, null)).toThrow(/Wskaż pismo/);
    await expect(controller.save(actor, 1, { version: 1, repliesToLetterId: 77 })).rejects.toMatchObject({ status: 404 });
    expect((await controller.save(actor, 1, { version: 1, repliesToLetterId: null })).needsReplyChoice).toBe(false);
    Object.assign(saved, { messageId: '<ps-test@envi.com.pl>', attempt: 2 });
    await controller.save(actor, 1, { version: 2 });
    expect(repo.updateDraft).toHaveBeenLastCalledWith(expect.anything(), 7, false);
    await controller.save(actor, 1, { version: 3, subject: 'Inny temat' });
    expect(repo.updateDraft).toHaveBeenLastCalledWith(expect.anything(), 7, true);
    await expect(controller.remove(actor, 1, 4)).rejects.toMatchObject({ status: 409 });
});
test('odpowiedź nie użyje innej czytelnej skrzynki niż położenie źródła', async () => {
    const repo = { boxes: async () => [box], locations: jest.fn().mockResolvedValue([]), person: async () => ({ name: 'Jan', phone: null }) };
    const controller = new Controller(repo as any);
    await expect(controller.createDraft(actor, { kind: 'REPLY', sourceMailId: 7, mailboxId: 5 })).rejects.toMatchObject({ status: 404 });
    expect(repo.locations).toHaveBeenCalledWith(7, 5);
});
