jest.mock('../../../tools/ToolsDb');
jest.mock('../../../tools/ToolsMail');
jest.mock('../../../mailboxes/MailboxRepository');
jest.mock('../../../sbAccess/SbAccessController');
jest.mock('../../../sbAccess/SbAccessRepository');
jest.mock('../../../persons/projectAssignments/ProjectAssignmentRepository');

import { Readable } from 'stream';
import MailboxController from '../../../mailboxes/MailboxController';
import MailboxRepository from '../../../mailboxes/MailboxRepository';
import SbAccessController from '../../../sbAccess/SbAccessController';
import SbAccessRepository from '../../../sbAccess/SbAccessRepository';
import { SystemRoleName, UserData } from '../../../types/sessionTypes';
import CorrespondenceController, { canDisplayInline, CorrespondenceDeps } from '../CorrespondenceController';
import CorrespondenceValidator from '../CorrespondenceValidator';

const user = (enviId: number, role: SystemRoleName): UserData => ({ enviId, systemEmail: `u${enviId}@envi.com.pl`, userName: 'x', picture: '', systemRoleName: role, systemRoleId: 1 });
const mailbox = (id: number, code: string, projectOurId: string | null = 'A', passwordVersion: number | null = 1) => ({ id, code, address: `${code}@envi.com.pl`, projectOurId, passwordVersion, projectId: id, contractId: null });

describe('MailboxController.readableMailboxIds', () => {
    const repo = MailboxRepository.prototype as unknown as Record<string, jest.Mock>;
    const mailboxes = [mailbox(1, 'proj-a'), mailbox(2, 'proj-b', 'B'), mailbox(3, 'biuro', null, null)];
    // osoba 7 przypisana do projektu A; osoba 8 dodatkowo ma wyjatek reczny na proj-b
    const rows = [
        { code: 'proj-a', address: 'a', personId: 7, owned: true, allEmployees: false, passwordVersion: 1 },
        { code: 'proj-b', address: 'b', personId: null, owned: true, allEmployees: false, passwordVersion: 1 },
        { code: 'biuro', address: 'c', personId: null, owned: false, allEmployees: false, passwordVersion: null },
    ];
    let manual: string[] = [];
    let account: any;

    beforeEach(() => {
        manual = [];
        account = { isActive: true, systemRoleName: SystemRoleName.ENVI_COOPERATOR };
        repo.find.mockResolvedValue(mailboxes);
        repo.findWithAssignees.mockResolvedValue(rows);
        (SbAccessController.canManage as jest.Mock).mockResolvedValue(false);
        (SbAccessRepository.prototype.getPersonAccount as jest.Mock).mockImplementation(async () => account);
        (SbAccessRepository.prototype.getByPersonId as jest.Mock).mockImplementation(async () => ({ levels: { mail: manual } }));
    });

    test('pracownik ENVI czyta kazda zarzadzana skrzynke projektu, ale nie ogolnofirmowa bez hasla PS', async () => {
        account.systemRoleName = SystemRoleName.ENVI_EMPLOYEE;
        expect(await MailboxController.readableMailboxIds(user(5, SystemRoleName.ENVI_EMPLOYEE))).toEqual([1, 2]);
    });
    test('wspolpracownik czyta tylko przypisane projekty', async () => {
        expect(await MailboxController.readableMailboxIds(user(7, SystemRoleName.ENVI_COOPERATOR))).toEqual([1]);
        expect(await MailboxController.readableMailboxIds(user(9, SystemRoleName.ENVI_COOPERATOR))).toEqual([]);
    });
    test('pracownik wykonawcy i klient nie czytaja niczego, nawet przypisani', async () => {
        for (const role of [SystemRoleName.CONTRACT_WORKER, SystemRoleName.CLIENT]) {
            account.systemRoleName = role;
            expect(await MailboxController.readableMailboxIds(user(7, role))).toEqual([]);
        }
    });
    test('wyjatek reczny (levels.mail) daje dostep bez przypisania', async () => {
        manual = ['proj-b'];
        expect(await MailboxController.readableMailboxIds(user(9, SystemRoleName.ENVI_COOPERATOR))).toEqual([2]);
    });
    test('konto nieaktywne i brak enviId: nic; kierownik Dostepow SB: wszystko', async () => {
        account.isActive = false;
        expect(await MailboxController.readableMailboxIds(user(7, SystemRoleName.ENVI_COOPERATOR))).toEqual([]);
        expect(await MailboxController.readableMailboxIds(undefined)).toEqual([]);
        (SbAccessController.canManage as jest.Mock).mockResolvedValue(true);
        expect(await MailboxController.readableMailboxIds(user(1, SystemRoleName.ADMIN))).toEqual([1, 2, 3]);
    });
    test('tworca skrzynki bez przypisania nie czyta jej (skrot assertAccess dotyczy zarzadzania)', async () => {
        repo.find.mockResolvedValue([{ ...mailbox(1, 'proj-a'), createdByPersonId: 9 }]);
        expect(await MailboxController.readableMailboxIds(user(9, SystemRoleName.ENVI_COOPERATOR))).toEqual([]);
    });
});

describe('CorrespondenceController', () => {
    const attachments = JSON.stringify([{ part: '2', filename: 'Zażółć.pdf', contentType: 'application/pdf', size: 10, inline: false }]);
    const target = { mailboxId: 1, code: 'proj-a', address: 'a@envi.com.pl', passwordVersion: 1, folder: 'INBOX', uidValidity: '10', uid: 4 };
    let repo: Record<string, jest.Mock>;
    let gateway: any;
    let deps: CorrespondenceDeps;
    let controller: CorrespondenceController;
    const u = user(5, SystemRoleName.ENVI_EMPLOYEE);

    beforeEach(() => {
        repo = {
            visibleMessage: jest.fn().mockResolvedValue({ id: 3 }),
            attachmentsJson: jest.fn().mockResolvedValue(attachments),
            attachmentTarget: jest.fn().mockResolvedValue(target),
            setCase: jest.fn(), linkLetter: jest.fn().mockResolvedValue(true), unlinkLetter: jest.fn().mockResolvedValue(true),
            mailHasLocations: jest.fn().mockResolvedValue(true), mailReadable: jest.fn().mockResolvedValue(false),
            letterIncomingMailId: jest.fn().mockResolvedValue(null),
        };
        gateway = {
            openReadOnly: jest.fn().mockResolvedValue({ uidValidity: '10', uidNext: 5 }),
            downloadStream: jest.fn().mockResolvedValue({ content: Readable.from([Buffer.from('%PDF-1.4 tresc')]), contentType: 'application/pdf', expectedSize: 14 }),
            logout: jest.fn().mockResolvedValue(undefined),
        };
        deps = {
            repo: repo as any, readableMailboxIds: async () => [1], connect: async () => gateway, transaction: (w) => w(undefined as any),
            scope: { assertCaseInScope: jest.fn(), assertLetterInScope: jest.fn() } as any,
        };
        controller = new CorrespondenceController(deps);
    });

    test('obca wiadomosc to 404, nie 403', async () => {
        repo.visibleMessage.mockResolvedValue(undefined);
        await expect(controller.thread(u, undefined, 3)).rejects.toMatchObject({ status: 404 });
        await expect(controller.openAttachment(u, 3, '2')).rejects.toMatchObject({ status: 404 });
        await expect(controller.setCase(u, undefined, 3, { caseId: 1 })).rejects.toMatchObject({ status: 404 });
        await expect(controller.setLetter(u, undefined, 3, { letterId: 1 })).rejects.toMatchObject({ status: 404 });
    });

    test('numer czesci spoza metadanych albo w zlym formacie to 400', async () => {
        await expect(controller.openAttachment(u, 3, '9')).rejects.toMatchObject({ status: 400 });
        await expect(controller.openAttachment(u, 3, '../etc')).rejects.toMatchObject({ status: 400 });
        expect(gateway.openReadOnly).not.toHaveBeenCalled();
    });

    test('niezgodna UIDVALIDITY to 409 i wylogowanie', async () => {
        gateway.openReadOnly.mockResolvedValue({ uidValidity: '11', uidNext: 5 });
        await expect(controller.openAttachment(u, 3, '2')).rejects.toMatchObject({ status: 409 });
        expect(gateway.logout).toHaveBeenCalledTimes(1);
        expect(gateway.downloadStream).not.toHaveBeenCalled();
    });

    test('brak nieusunietego polozenia to 409', async () => {
        repo.attachmentTarget.mockResolvedValue(undefined);
        await expect(controller.openAttachment(u, 3, '2')).rejects.toMatchObject({ status: 409 });
    });

    test('poprawny PDF: strumien z pierwszymi bajtami, inline, jednokrotne wylogowanie', async () => {
        const out = await controller.openAttachment(u, 3, '2');
        expect(out).toMatchObject({ filename: 'Zażółć.pdf', contentType: 'application/pdf', inline: true });
        const chunks: Buffer[] = [];
        for await (const c of out.content) chunks.push(c as Buffer);
        expect(Buffer.concat(chunks).toString()).toBe('%PDF-1.4 tresc');
        await out.close();
        await out.close();
        expect(gateway.logout).toHaveBeenCalledTimes(1);
    });

    test('PDF z podrobionymi bajtami nie jest pokazywany inline', async () => {
        gateway.downloadStream.mockResolvedValue({ content: Readable.from([Buffer.from('<html><script>')]), contentType: 'application/pdf', expectedSize: 14 });
        expect((await controller.openAttachment(u, 3, '2')).inline).toBe(false);
        expect(canDisplayInline('image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
        expect(canDisplayInline('text/html', Buffer.from('<html>'))).toBe(false);
    });

    test('pismo ma juz inny mail: 409; odpiecie cudzego pisma: 409', async () => {
        repo.linkLetter.mockResolvedValue(false);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ status: 409 });
        repo.unlinkLetter.mockResolvedValue(false);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8, unlink: true })).rejects.toMatchObject({ status: 409 });
    });

    test('pismo wiazane z cudzym mailem: tylko gdy wolajacy czyta jego polozenie', async () => {
        await expect(controller.assertMailLinkAllowed(u, 3)).rejects.toMatchObject({ status: 403 });
        repo.mailReadable.mockResolvedValue(true);
        await expect(controller.assertMailLinkAllowed(u, 3)).resolves.toBeUndefined();
        repo.mailReadable.mockResolvedValue(false);
        await expect(controller.assertMailLinkAllowed(u, 3, 3)).resolves.toBeUndefined(); // bez zmiany powiazania
        repo.mailHasLocations.mockResolvedValue(false); // stara koperta skilla
        await expect(controller.assertMailLinkAllowed(u, 3)).resolves.toBeUndefined();
        expect(await controller.canReadMail(u, 3)).toBe(true);
    });

    test('walidator listy: zamkniety zbior folderow, typy i dlugosc frazy', () => {
        expect(CorrespondenceValidator.listRequest({ orConditions: [{ folder: 'SENT', mailboxId: '4', dateFrom: '2026-12-01T10:00:00Z', searchText: ' ab ' }] }))
            .toEqual([{ folder: 'SENT', mailboxId: 4, dateFrom: '2026-12-01', searchText: 'ab' }]);
        for (const bad of [{ folder: 'DRAFTS' }, { folder: 'INBOX', mailboxId: 'x' }, { folder: 'INBOX', dateTo: 'wczoraj' }, { folder: 'INBOX', searchText: 'x'.repeat(201) }, { folder: 'INBOX', toReview: 'tak' }])
            expect(() => CorrespondenceValidator.listRequest({ orConditions: [bad] })).toThrow();
        expect(() => CorrespondenceValidator.listRequest({})).toThrow();
    });

    test('confirmSent: pismo spoza dopasowania i obca skrzynka koncza sie 409 bez zapisu', async () => {
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', IncomingMailId: null, ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocation: jest.fn().mockResolvedValue(undefined),
            markLetterSent: jest.fn(),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ status: 409 });
        repo.visibleOutLocation.mockResolvedValue({ mailboxId: 1, projectDbId: 50 });
        Object.assign(repo, {
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', to: 'klient@gmina.pl', cc: null, attachments: null }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', incomingMailId: null, entityEmails: ['inny@gmina.pl'] }]),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markLetterSent).not.toHaveBeenCalled();
        repo.sentCandidates.mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', incomingMailId: null, entityEmails: ['klient@gmina.pl'] }]);
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8 })).toMatchObject({ status: 'Wysłany', registrationDate: '2026-12-10' });
        expect(repo.markLetterSent).toHaveBeenCalledWith(undefined, 8, 3, '2026-12-10', 5);
        // idempotencja
        repo.lockLetter.mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Wysłany', IncomingMailId: 3, ProjectId: 50, CreationDay: '2026-12-05' });
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8 })).toMatchObject({ alreadyConfirmed: true });
        expect(repo.markLetterSent).toHaveBeenCalledTimes(1);
    });
});
