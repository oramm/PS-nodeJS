import NamedLockRepository from '../../../repositories/NamedLockRepository';
import ToolsDb from '../../../tools/ToolsDb';
import { connectMailbox } from '../../incomingMails/ImapMailboxGateway';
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
    jest.spyOn(require('../../../sbAccess/SbAccessRepository').default.prototype, 'getPersonAccount')
        .mockResolvedValue({ isActive: true, systemRoleName: 'ENVI_EMPLOYEE' });
    (ToolsDb.transaction as jest.Mock).mockImplementation(fn => fn({}));
    jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue({ conn: {} as any, release: jest.fn() });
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
        signatures: async () => [],
        person: async () => ({ name: 'Jan', phone: null }),
        recipients: async () => [{ role: 'MAIN', email: 'a@test.pl' }, { role: 'CC', email: 'p@envi.com.pl' }],
        candidates: async () => [{ id: 8 }, { id: 9 }],
        insertDraft: jest.fn(async draft => {
            saved = { ...draft, id: 1, state: 'DRAFT', version: 1, attempt: 0 };
            return 1;
        }),
        purgeExpired: jest.fn(),
        removeDraft: jest.fn().mockResolvedValue(1),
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
    expect(repo.updateDraft).toHaveBeenLastCalledWith(expect.anything(), 7, false, expect.anything());
    await controller.save(actor, 1, { version: 3, subject: 'Inny temat' });
    expect(repo.updateDraft).toHaveBeenLastCalledWith(expect.anything(), 7, true, expect.anything());
    await expect(controller.remove(actor, 1, 4)).resolves.toEqual({ id: 1, deleted: true });
    expect(repo.removeDraft).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2 }), 7, expect.anything());
});
test.each(['REPLY', 'REPLY_ALL', 'FORWARD'])('%s bez aktywnej kopii w wybranej skrzynce zwraca 409 bez zapisu', async kind => {
    const insertDraft = jest.fn();
    const locations = jest.fn().mockResolvedValue([]);
    const controller = new Controller({ boxes: async () => [box], locations, insertDraft, forwardedLetter: async () => null,
        person: async () => ({ name: 'Jan', phone: null }) } as any);
    await expect(controller.createDraft(actor, { kind, sourceMailId: 7, mailboxId: 5 }))
        .rejects.toMatchObject({ status: 409, message: 'Wiadomość zmieniła się. Odśwież widok.' });
    expect(locations).toHaveBeenCalledWith(7, 5, undefined, actor.user);
    expect(insertDraft).not.toHaveBeenCalled();
});

// W7: wiadomość jest "nasza" tylko wtedy, gdy nadawca to skrzynka, z której odpowiadamy - folder kopii i historia Wysłanych nie mają znaczenia.
const OURS = 'PROJEKT', OTHER = 'inne@test.pl';
test.each([
    // [folder kopii, rodzaj, nadawca, Reply-To, oczekiwane Do, oczekiwane DW, tylko własne "Do"]
    ['OUT', 'REPLY', OURS, OURS, ['anna@test.pl'], []],
    ['OUT', 'REPLY_ALL', OURS, OURS, ['anna@test.pl'], ['dw@test.pl']],
    ['OUT', 'FORWARD', OURS, OURS, [], []],
    ['OUT', 'REPLY_ALL', OURS, OURS, [], ['dw@test.pl'], true],
    ['OUT', 'REPLY', OURS, OURS, [], [], true],
    // nasza wiadomość, w skrzynce została tylko kopia odebrana (własny adres w DW, Wysłane usunięte albo po resecie)
    ['IN', 'REPLY', OURS, OURS, ['anna@test.pl'], []],
    ['IN', 'REPLY_ALL', OURS, OURS, ['anna@test.pl'], ['dw@test.pl']],
    // wiadomość od innej skrzynki PS: odpowiedź do nadawcy, niezależnie od jego historii Wysłanych (przegląd 5, P1.2)
    ['IN', 'REPLY', OTHER, OTHER, [OTHER], []],
    ['IN', 'REPLY_ALL', OTHER, OTHER, [OTHER], ['anna@test.pl', 'dw@test.pl']],
    ['OUT', 'REPLY', OTHER, OTHER, [OTHER], []],
    // wiadomość od klienta
    ['IN', 'REPLY', 'klient@test.pl', '', ['klient@test.pl'], []],
    ['IN', 'REPLY', 'a@test.pl', 'kontakt@test.pl', ['kontakt@test.pl'], []],
    ['IN', 'REPLY_ALL', 'a@test.pl', 'kontakt@test.pl', ['kontakt@test.pl'], ['anna@test.pl', 'dw@test.pl']],
] as const)('szkic %# %s %s od %s zachowuje właściwych adresatów', async (direction, kind, sender, replyTo, to, cc, ownOnly: boolean = false) => {
    let confidential = false;
    const other = { ...box, id: 6, address: OTHER };
    const real = (address: string) => (address === OURS ? box.address : address);
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5, 6]);
    (connectMailbox as jest.Mock).mockResolvedValue({
        openReadOnly: async () => ({ uidValidity: '1' }), logout: jest.fn(), downloadRaw: async () => Buffer.from('abc'),
        fetchMeta: async () => [{ uid: 1, bodyStructure: { type: 'text/plain', size: 3 }, envelope: {
            messageId: '<m@test.pl>', from: [{ address: sender === OURS ? box.address.toUpperCase() : sender }],
            replyTo: replyTo ? [{ address: real(replyTo) }] : [],
            to: ownOnly ? [{ address: box.address }] : [{ address: box.address }, { address: 'anna@test.pl' }],
            cc: [...(sender === OURS ? [{ address: other.address.toUpperCase() }] : []), { address: 'dw@test.pl' }]
        } }]
    });
    let saved: any;
    const controller = new Controller({
        boxes: async () => [box], forwardedLetter: async () => null, mailboxAddresses: async (ids: number[]) => {
            expect(ids).toEqual([5, 6]);
            return [box.address, other.address];
        }, person: async () => ({ name: 'Jan', phone: null }),
        locations: async () => [{ confidential, direction, uid: 1, uidValidity: '1', mailboxId: 5, sourceMailId: 7 }],
        insertDraft: async (draft: object) => {
            saved = { ...draft, id: 1, state: 'DRAFT', version: 1, attempt: 0 };
            return 1;
        }, find: async () => [saved],
        updateDraft: async (draft: any) => { saved = { ...draft, version: draft.version + 1 }; return 1; },
    } as any);
    const draft = await controller.createDraft(actor, { kind, sourceMailId: 7, mailboxId: 5 });
    if (ownOnly) {
        expect(draft.warnings.join(' ')).toContain('Uzupełnij');
        const updated = await controller.save(actor, 1, { version: 1, to: 'anna@test.pl' });
        expect(updated.warnings.join(' ')).not.toContain('Uzupełnij');
        expect((await controller.get(actor, 1)).warnings.join(' ')).not.toContain('Uzupełnij');
        Object.assign(saved, { state: 'SENT', rejectedRecipients: [] });
        expect((await controller.get(actor, 1)).warnings.join(' ')).not.toContain('Uzupełnij');
    }
    expect(draft.to.map(a => a.address)).toEqual(to);
    expect(draft.cc.map(a => a.address)).toEqual(cc);

    confidential = true;
    const staff = { user: { ...actor.user, systemRoleName: 'ENVI_EMPLOYEE' } };
    const locked = kind !== 'FORWARD';
    const privateDraft = await controller.createDraft(staff, { kind, sourceMailId: 7, mailboxId: 5 });
    expect(privateDraft).toMatchObject({ confidential: true, confidentialityLocked: locked });
    const uncheck = controller.save(staff, 1, { version: 1, confidential: false });
    if (locked) await expect(uncheck).rejects.toMatchObject({ status: 409 });
    else await expect(uncheck).resolves.toMatchObject({ confidential: false });
});

test('nowy szkic może oznaczyć i odznaczyć pracownik, współpracownik nie może', async () => {
    let saved: any;
    const controller = new Controller({
        boxes: async () => [box], person: async () => ({ name: 'Jan', phone: null }),
        find: async () => [saved],
        insertDraft: async (draft: object) => {
            saved = { ...draft, id: 1, state: 'DRAFT', version: 1, attempt: 0 };
            return 1;
        },
        updateDraft: async (draft: any) => { saved = { ...draft, version: draft.version + 1 }; return 1; },
    } as any);
    const staff = { user: { ...actor.user, systemRoleName: 'ENVI_EMPLOYEE' } };
    const coop = { user: { ...actor.user, systemRoleName: 'ENVI_COOPERATOR' } };
    const create = { kind: 'NEW', mailboxId: 5, confidential: true };
    await expect(controller.createDraft(coop, create)).rejects.toMatchObject({ status: 404 });
    await expect(controller.createDraft(staff, create)).resolves.toMatchObject({ confidential: true });
    expect(saved).toMatchObject({ privacyChangedBy: 7, privacyChangedAt: expect.any(Date) });
    await expect(controller.get(coop, 1)).rejects.toMatchObject({ status: 404 });
    await expect(controller.save(staff, 1, { version: 1, confidential: false })).resolves.toMatchObject({ confidential: false });
});
