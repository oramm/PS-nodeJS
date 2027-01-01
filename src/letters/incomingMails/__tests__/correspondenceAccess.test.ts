let sendState: string | undefined;
jest.mock('../../LetterDispatchGuard', () => ({ withMutableLetter: (_id: unknown, work: (lock: undefined, state?: string) => unknown) => work(undefined, sendState) }));
afterEach(() => { sendState = undefined; });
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
const outLoc = (mailboxId: number, recipientAddresses: string, extra: object = {}) => ({
    locationId: mailboxId * 10, mailboxId, projectDbId: 50, incomingMailId: 3, folder: 'Sent', direction: 'OUT', deletedAt: null, recipientAddresses, toText: recipientAddresses, ccText: null, ...extra,
});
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

    test('P2.1 weryfikacja skrzynki korzysta z połączenia zapisu', async () => {
        const conn = {} as any;
        repo.get.mockResolvedValue(mailboxes[0]);
        const actor = user(7, SystemRoleName.ENVI_COOPERATOR);
        expect(await MailboxController.readableMailboxIds(actor, { conn, id: 1 })).toEqual([1]);
        expect(repo.get).toHaveBeenCalledWith(1, conn, true);
        expect(repo.findWithAssignees).toHaveBeenCalledWith(true, { conn, personId: 7, id: 1 });
        expect(SbAccessRepository.prototype.getByPersonId).toHaveBeenCalledWith(7, conn, true);
        account.isActive = false;
        expect(await MailboxController.readableMailboxIds(actor, { conn, id: 1 })).toEqual([]);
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
    test('pkt 15: pracownik wykonawcy i klient nie czytaja Korespondencji takze z recznym wyjatkiem (levels.mail)', async () => {
        manual = ['proj-a', 'proj-b'];
        for (const role of [SystemRoleName.CONTRACT_WORKER, SystemRoleName.CLIENT]) {
            account.systemRoleName = role;
            expect(await MailboxController.readableMailboxIds(user(9, role))).toEqual([]);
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
            visibleLetter: jest.fn().mockResolvedValue(true),
            visibleMessage: jest.fn().mockResolvedValue({ id: 3 }),
            attachmentsJson: jest.fn().mockResolvedValue(attachments),
            attachmentTarget: jest.fn().mockResolvedValue(target),
            setCase: jest.fn(), linkLetter: jest.fn().mockResolvedValue(true), unlinkLetter: jest.fn().mockResolvedValue(true),
            mailProtected: jest.fn().mockResolvedValue(true), mailReadable: jest.fn().mockResolvedValue(false),
            forbiddenEnvelope: jest.fn().mockResolvedValue(false),
            mailsOfLetter: jest.fn().mockResolvedValue([]),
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

    test.each([SystemRoleName.ENVI_COOPERATOR, SystemRoleName.EXTERNAL_USER, SystemRoleName.CLIENT, SystemRoleName.CONTRACT_WORKER])(
        '%s nie zmienia poufności i nie poznaje id przy próbie powiązania', async role => {
            const reader = { ...user(5, role), isPersonAgent: true };
            repo.setConfidential = jest.fn();
            await expect(controller.setConfidential(reader, 3, true)).rejects.toMatchObject({ status: 404 });
            await expect(controller.assertMailLinkAllowed(reader, 3)).rejects.toMatchObject({ status: 404 });
            repo.mailProtected.mockResolvedValue(false);
            await expect(controller.assertMailLinkAllowed(reader, 999)).rejects.toMatchObject({ status: 404 });
            expect(repo.setConfidential).not.toHaveBeenCalled();
        });

    test.each([SystemRoleName.ADMIN, SystemRoleName.ENVI_MANAGER, SystemRoleName.ENVI_EMPLOYEE])(
        '%s zmienia poufność tylko z aktualną rolą i czytelnym położeniem', async role => {
            const reader = user(5, role);
            const account = SbAccessRepository.prototype.getPersonAccount as jest.Mock;
            account.mockResolvedValueOnce({ isActive: true, systemRoleName: SystemRoleName.ENVI_COOPERATOR });
            repo.setConfidential = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
            await expect(controller.setConfidential(reader, 3, true)).rejects.toMatchObject({ status: 404 });
            expect(repo.setConfidential).not.toHaveBeenCalled();
            account.mockResolvedValue({ isActive: true, systemRoleName: role });
            await expect(controller.setConfidential(reader, 3, true)).rejects.toMatchObject({ status: 404 });
            await expect(controller.setConfidential(reader, 3, false)).resolves.toEqual({ confidential: false });
            expect(repo.setConfidential).toHaveBeenLastCalledWith(undefined, 3, [1], 5, false);
        });

    test.each(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])('ponawia całą transakcję do 3 razy po %s', async code => {
        (SbAccessRepository.prototype.getPersonAccount as jest.Mock).mockResolvedValue({ isActive: true, systemRoleName: u.systemRoleName });
        const error = Object.assign(new Error('blokada'), { code });
        repo.setConfidential = jest.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(error)
            .mockResolvedValueOnce(true).mockRejectedValue(error);
        const transaction = jest.spyOn(deps, 'transaction');
        await expect(controller.setConfidential(u, 3, true)).resolves.toEqual({ confidential: true });
        expect(transaction).toHaveBeenCalledTimes(3);
        await expect(controller.setConfidential(u, 3, false)).rejects.toBe(error);
        expect(transaction).toHaveBeenCalledTimes(6);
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

    test('pismo przyjmuje drugi mail i role „dotyczy”; odpiecie cudzego pisma: 409', async () => {
        repo.mailsOfLetter.mockResolvedValue([2]);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).resolves.toMatchObject({ linked: true });
        expect(repo.linkLetter).toHaveBeenLastCalledWith(8, 3, 'CARRIES', 5, undefined);
        await controller.setLetter(u, undefined, 3, { letterId: 8, role: 'ABOUT' });
        expect(repo.linkLetter).toHaveBeenLastCalledWith(8, 3, 'ABOUT', 5, undefined);
        expect(repo.unlinkLetter).not.toHaveBeenCalled();
        repo.mailsOfLetter.mockResolvedValue([3]); // z „niesie” na „dotyczy”: najpierw odpiecie
        await controller.setLetter(u, undefined, 3, { letterId: 8, role: 'ABOUT' });
        expect(repo.unlinkLetter).toHaveBeenCalledWith(8, 3, undefined);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8, role: 'THREAD' })).rejects.toMatchObject({ status: 400 });
        repo.unlinkLetter.mockResolvedValue(false);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8, unlink: true })).rejects.toMatchObject({ status: 409 });
    });

    test('dowodu wysylki PS nie wskazuje ani nie zdejmuje czlowiek, kolejne maile wolno dopisac', async () => {
        sendState = 'SENT';
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ status: 409 }); // PS jeszcze nie wskazal koperty
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8, role: 'ABOUT' })).resolves.toMatchObject({ linked: true });
        repo.mailsOfLetter.mockResolvedValue([3, 4]);
        for (const body of [{ unlink: true }, { role: 'ABOUT' }])
            await expect(controller.setLetter(u, undefined, 3, { letterId: 8, ...body })).rejects.toMatchObject({ status: 409 });
        await expect(controller.setLetter(u, undefined, 4, { letterId: 8 })).resolves.toMatchObject({ linked: true });
        repo.forbiddenEnvelope.mockResolvedValue(true); // ponowne przekazanie z PS: po odpięciu pierwszego maila zostałoby kopertą
        await expect(controller.setLetter(u, undefined, 4, { letterId: 8 })).rejects.toMatchObject({ status: 409 });
        await expect(controller.setLetter(u, undefined, 4, { letterId: 8, role: 'ABOUT' })).resolves.toMatchObject({ linked: true });
        await expect(controller.setLetter(u, undefined, 4, { letterId: 8, unlink: true })).resolves.toMatchObject({ linked: false });
    });

    test('pismo wiazane z cudzym mailem: tylko gdy wolajacy czyta jego polozenie', async () => {
        await expect(controller.assertMailLinkAllowed(u, 3)).rejects.toMatchObject({ status: 403 });
        repo.mailReadable.mockResolvedValue(true);
        await expect(controller.assertMailLinkAllowed(u, 3)).resolves.toBeUndefined();
        repo.mailReadable.mockResolvedValue(false);
        await expect(controller.assertMailLinkAllowed(u, 3, [3])).resolves.toBeUndefined(); // bez zmiany powiazania
        repo.mailProtected.mockResolvedValue(false); // stara koperta skilla
        await expect(controller.assertMailLinkAllowed(u, 3)).resolves.toBeUndefined();
        expect(await controller.envelopeFor(u, 3)).toBe('legacy');
    });

    test('r5 B2: koperta duplikatu tylko z czytelnej kopii (ta sama regula co ekran); bez czytelnej kopii null', async () => {
        const copies = [
            { locationId: 10, mailboxId: 1, toText: 'only1@test', code: 'box1' },
            { locationId: 20, mailboxId: 2, toText: 'only2@test', code: 'box2' },
        ];
        repo.mailCopies = jest.fn(async (_id: number, ids: number[] | null) => copies.filter((c) => !ids || ids.includes(c.mailboxId)));
        controller = new CorrespondenceController({ ...deps, readableMailboxIds: async () => [2] });
        expect(await controller.envelopeFor(u, 3)).toEqual({ to: 'only2@test', account: 'box2' });
        controller = new CorrespondenceController({ ...deps, readableMailboxIds: async () => [7] });
        expect(await controller.envelopeFor(u, 3)).toBeNull();
        const agent = { ...u, systemEmail: 'agent@ps.envi.com.pl', isPersonAgent: false } as UserData;
        expect(await controller.envelopeFor(agent, 3)).toEqual({ to: 'only1@test', account: 'box1' });
        expect(repo.mailCopies).toHaveBeenLastCalledWith(3, null, agent);
    });

    test('walidator listy: zamkniety zbior folderow, typy i dlugosc frazy', () => {
        expect(CorrespondenceValidator.listRequest({ orConditions: [{ folder: 'SENT', mailboxId: '4', dateFrom: '2026-12-01T10:00:00Z', searchText: ' ab ' }] }))
            .toEqual([{ folder: 'SENT', mailboxId: 4, dateFrom: '2026-12-01', searchText: 'ab' }]);
        for (const bad of [
            { folder: 'DRAFTS' }, { folder: 'INBOX', mailboxId: 'x' }, { folder: 'INBOX', dateTo: 'wczoraj' }, { folder: 'INBOX', searchText: 'x'.repeat(201) }, { folder: 'INBOX', toReview: 'tak' },
            // pkt 20: data kalendarzowa, nie prefiks
            { folder: 'INBOX', dateFrom: '2026-02-31abc' }, { folder: 'INBOX', dateFrom: '2026-02-31' }, { folder: 'INBOX', dateTo: '2026-13-01' }, { folder: 'INBOX', dateTo: '2026-12-01 ; DROP' },
        ])
            expect(() => CorrespondenceValidator.listRequest({ orConditions: [bad] })).toThrow();
        expect(() => CorrespondenceValidator.listRequest({})).toThrow();
    });

    test('confirmSent: pismo spoza dopasowania i obca skrzynka koncza sie 409 bez zapisu', async () => {
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocations: jest.fn().mockResolvedValue([]),
            markSent: jest.fn(),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        expect(repo.visibleOutLocations).toHaveBeenCalledWith(undefined, 3, [1], u); // wszystkie czytelne kopie OUT, projekt pisma sprawdzany po wyborze
        repo.visibleOutLocations.mockResolvedValue([outLoc(1, 'klient@gmina.pl')]);
        Object.assign(repo, {
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['inny@gmina.pl'] }]),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
        repo.sentCandidates.mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]);
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).toMatchObject({ status: 'Wysłany', registrationDate: '2026-12-10' });
        expect(repo.markSent).toHaveBeenCalledWith(undefined, 8, 3, '2026-12-10', 5);
        // idempotencja
        repo.mailsOfLetter.mockResolvedValue([3]);
        repo.lockLetter.mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Wysłany', ProjectId: 50, CreationDay: '2026-12-05' });
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).toMatchObject({ alreadyConfirmed: true });
        expect(repo.markSent).toHaveBeenCalledTimes(1);
        // pkt 5/7: "już potwierdzone" też wymaga widocznego położenia w Wysłanych skrzynki projektu pisma
        repo.visibleOutLocations.mockResolvedValue([]);
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
    });

    test('pkt 5: adres w nazwie wyswietlanej ("a@example.local" <b@example.local>) nie daje dopasowania HIGH', async () => {
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            // kolumna To ma tekst z nazwą; RecipientAddresses kopii - same adresy z koperty IMAP
            visibleOutLocations: jest.fn().mockResolvedValue([outLoc(1, 'b@example.local')]),
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['a@example.local'] }]),
            markSent: jest.fn(),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
    });

    test('pkt 4: propozycja pisma (_sentMatch) liczona tylko z pism w zakresie projektow wolajacego', async () => {
        const scope = { projectOurIds: [] as string[] } as any;
        Object.assign(repo, {
            listThreads: jest.fn().mockResolvedValue([{ id: 3, subject: 'Pismo 7093', from: 'p@envi', to: 'k@g.pl', cc: null, date: new Date('2026-12-10T10:00:00Z'), caseId: null, attachments: null }]),
            locations: jest.fn().mockResolvedValue([{ locationId: 1, incomingMailId: 3, mailboxId: 1, folder: 'Sent', direction: 'OUT', deletedAt: null, recipientAddresses: 'k@g.pl' }]),
            mailboxes: jest.fn().mockResolvedValue([{ mailboxId: 1, address: 'p@envi', projectId: 50, projectOurId: 'A', contractId: null, projectDbId: 50 }]),
            syncStates: jest.fn().mockResolvedValue([]), letters: jest.fn().mockResolvedValue([]), caseIdsOfLetters: jest.fn().mockResolvedValue([]), cases: jest.fn().mockResolvedValue([]),
            sentCandidates: jest.fn().mockResolvedValue([]),
        });
        const [dto] = await controller.list(u, scope, { orConditions: [{ folder: 'SENT' }] });
        expect(repo.sentCandidates).toHaveBeenCalledWith(50, '2026-12-10', scope, u);
        expect(repo.listThreads).toHaveBeenCalledWith([{ folder: 'SENT' }], [1], scope, 200, u);
        expect(dto._sentMatch).toMatchObject({ level: 'NONE' });
        expect(dto._sentMatch?.letterId).toBeUndefined();
    });

    test('pkt 19: sprawa wynikajaca z pisma jest oznaczona fromLetter (ekran nie proponuje jej odpiecia w mailu)', async () => {
        Object.assign(repo, {
            listThreads: jest.fn().mockResolvedValue([
                { id: 3, subject: 'a', from: '', to: '', cc: null, date: new Date(), caseId: null, attachments: null },
                { id: 4, subject: 'b', from: '', to: '', cc: null, date: new Date(), caseId: 21, attachments: null },
            ]),
            locations: jest.fn().mockResolvedValue([]), mailboxes: jest.fn().mockResolvedValue([]), syncStates: jest.fn().mockResolvedValue([]),
            letters: jest.fn().mockResolvedValue([{ id: 8, number: '2', incomingMailId: 3, role: 'THREAD' }, { id: 9, number: '1', incomingMailId: 3, role: 'CARRIES' }]),
            caseIdsOfLetters: jest.fn().mockResolvedValue([{ letterId: 8, caseId: 21 }, { letterId: 9, caseId: 20 }]),
            cases: jest.fn().mockResolvedValue([20, 21].map((id) => ({ id, name: `S${id}`, typeName: 'T', folderNumber: '01', isUnique: 1 }))),
        });
        const dtos = await controller.list(u, undefined, { orConditions: [{ folder: 'INBOX' }] });
        expect(dtos.map((d) => d._case && [d._case.id, d._case.fromLetter])).toEqual([[20, true], [21, false]]);
        expect(dtos[0]).toMatchObject({ _letters: [{ id: 9 }], _aboutLetters: [{ id: 8, role: 'THREAD' }] });
    });

    test('pkt 6: podglad (preview) pliku udajacego PDF konczy sie 415 i wylogowaniem, bez strumienia', async () => {
        gateway.downloadStream.mockResolvedValue({ content: Readable.from([Buffer.from('<html><script>')]), contentType: 'application/pdf', expectedSize: 14 });
        await expect(controller.openAttachment(u, 3, '2', true)).rejects.toMatchObject({ status: 415 });
        expect(gateway.logout).toHaveBeenCalledTimes(1);
    });

    test('pkt 17: stan synchronizacji z listy skrzynek w zawezeniu, takze bez wiadomosci i z bledem logowania', async () => {
        Object.assign(repo, {
            syncableInScope: jest.fn().mockResolvedValue([{ mailboxId: 1, address: 'a@envi.com.pl', projectOurId: 'A', autoSync: false }, { mailboxId: 4, address: 'nys@envi.com.pl', projectOurId: 'B', autoSync: true }]),
            // r3 pkt 12: próba i sukces osobno - skrzynka 4 próbowana, ale nigdy nie zsynchronizowana do końca
            syncStates: jest.fn().mockResolvedValue([{ mailboxId: 4, lastAttemptAt: new Date('2026-12-15T10:00:00Z'), lastSuccessAt: null, error: 'Logowanie odrzucone' }]),
        });
        const env = jest.replaceProperty(process, 'env', { ...process.env, MAIL_DISPATCH_MAILBOX_IDS: '1' });
        const status = await controller.status(u, { contractId: 7 });
        env.restore();
        expect(status).toEqual({
            mailboxes: [
                { id: 1, address: 'a@envi.com.pl', projectOurId: 'A', canDispatch: true, autoSync: false, lastAttemptAt: null, lastSuccessAt: null, error: null },
                { id: 4, address: 'nys@envi.com.pl', projectOurId: 'B', canDispatch: false, autoSync: true, lastAttemptAt: '2026-12-15T10:00:00.000Z', lastSuccessAt: null, error: 'Logowanie odrzucone' },
            ],
        });
        expect(repo.syncableInScope).toHaveBeenCalledWith([1], { contractId: 7 });
    });
    test('r3 pkt 3: kilka kopii w Wyslanych - propozycja, kandydaci i adresaci z kopii ogladanej skrzynki; bez wskazania brak propozycji', async () => {
        const candidates = (pid: number) => (pid === 60 ? [{ id: 9, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['b@gmina.pl'] }] : []);
        Object.assign(repo, {
            listThreads: jest.fn().mockResolvedValue([{ id: 3, subject: 'Pismo 7093', from: 'p@envi', to: '', cc: null, date: new Date('2026-12-10T10:00:00Z'), caseId: null, attachments: null }]),
            locations: jest.fn().mockResolvedValue([
                { locationId: 1, incomingMailId: 3, mailboxId: 1, folder: 'Sent', direction: 'OUT', deletedAt: null, recipientAddresses: 'a@gmina.pl' },
                { locationId: 2, incomingMailId: 3, mailboxId: 2, folder: 'Sent', direction: 'OUT', deletedAt: null, recipientAddresses: 'b@gmina.pl' },
            ]),
            mailboxes: jest.fn().mockResolvedValue([
                { mailboxId: 1, address: 'p1@envi', projectId: 50, projectOurId: 'A', contractId: null, projectDbId: 50 },
                { mailboxId: 2, address: 'p2@envi', projectId: 60, projectOurId: 'B', contractId: null, projectDbId: 60 },
            ]),
            syncStates: jest.fn().mockResolvedValue([]), letters: jest.fn().mockResolvedValue([]), caseIdsOfLetters: jest.fn().mockResolvedValue([]), cases: jest.fn().mockResolvedValue([]),
            sentCandidates: jest.fn().mockImplementation(async (pid: number) => candidates(pid)),
        });
        // bez wskazanej skrzynki: dwie kopie w różnych projektach - nie zgadujemy
        let [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT' }] });
        expect(dto._sentMatch).toBeUndefined();
        expect(repo.sentCandidates).not.toHaveBeenCalled();
        // ogląda skrzynkę 2: projekt 60 i adresaci tej kopii -> HIGH
        [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT', mailboxId: 2 }] });
        expect(repo.sentCandidates).toHaveBeenCalledWith(60, '2026-12-10', undefined, u);
        expect(dto._sentMatch).toMatchObject({ level: 'HIGH', letterId: 9 });
        // ogląda skrzynkę 1: projekt 50, inny adresat - brak propozycji pisma 9
        [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT', mailboxId: 1 }] });
        expect(repo.sentCandidates).toHaveBeenLastCalledWith(50, '2026-12-10', undefined, u);
        expect(dto._sentMatch?.letterId).toBeUndefined();
        // szczegóły wątku: ta sama reguła, skrzynka oglądana z parametru trasy
        Object.assign(repo, { visibleMessage: jest.fn().mockResolvedValue({ id: 3 }), threadMessages: repo.listThreads });
        expect((await controller.thread(u, undefined, 3)).messages[0]._sentMatch).toBeUndefined();
        expect((await controller.thread(u, undefined, 3, '2')).messages[0]._sentMatch).toMatchObject({ level: 'HIGH', letterId: 9, mailboxId: 2 });
        await expect(controller.thread(u, undefined, 3, 'x')).rejects.toThrow();
        // K4: kopia wysyłki z PS (np. mail roboczy z plikiem pisma, D1) nie dostaje propozycji "Potwierdź wysłanie"
        repo.listThreads.mockResolvedValue([{ id: 3, subject: 'Pismo 7093', from: 'p@envi', to: '', cc: null, date: new Date('2026-12-10T10:00:00Z'), caseId: null, attachments: null, psCopy: 1 }]);
        [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT', mailboxId: 2 }] });
        expect(dto._sentMatch).toBeUndefined();
        expect((await controller.thread(u, undefined, 3, '2')).messages[0]._sentMatch).toBeUndefined();
    });

    test('P3.1 nawet powiązana kopia PS zwraca konflikt', async () => {
        Object.assign(repo, {
            lockLetter: async () => ({ IsOur: 1, Status: 'Wysłany', ProjectId: 50 }),
            visibleOutLocations: async () => [outLoc(1, 'klient@gmina.pl')],
            mailForMatch: async () => ({ psCopy: 1 }),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
    });
    test('P2.2 kopia robocza nie może być kopertą pisma wychodzącego', async () => {
        repo.mailReadable.mockResolvedValue(true);
        repo.forbiddenEnvelope = jest.fn().mockResolvedValue(true);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ status: 409 });
        await expect(controller.assertLetterMailLinkAllowed(u, 8, 3)).rejects.toMatchObject({ status: 409 });
        await expect(controller.assertMailLinkAllowed(u, 3)).rejects.toMatchObject({ status: 409 });
        expect(repo.linkLetter).not.toHaveBeenCalled();
    });

    test('powiązanie z pismem ponawia się po zakleszczeniu', async () => {
        const locked = () => { throw Object.assign(new Error('x'), { code: 'ER_LOCK_DEADLOCK' }); };
        repo.linkLetter.mockImplementationOnce(locked).mockImplementationOnce(locked);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).resolves.toMatchObject({ linked: true });
        expect(repo.linkLetter).toHaveBeenCalledTimes(3);
        repo.linkLetter.mockImplementation(locked);
        await expect(controller.setLetter(u, undefined, 3, { letterId: 8 })).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' });
        expect(repo.linkLetter).toHaveBeenCalledTimes(6);
    });

    test('edycja pisma nie podmienia maila po cichu', async () => {
        repo.mailReadable.mockResolvedValue(true);
        repo.mailsOfLetter.mockResolvedValue([2, 4]);
        await expect(controller.assertLetterMailLinkAllowed(u, 8, 4)).resolves.toBeUndefined();
        await expect(controller.assertLetterMailLinkAllowed(u, 8, 3)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('odepnij') });
        repo.mailsOfLetter.mockResolvedValue([]);
        await expect(controller.assertLetterMailLinkAllowed(u, 8, 3)).resolves.toBeUndefined();
    });

    test('K4: confirmSent odmawia dla kopii wysylki z PS (mail roboczy nie ustawia statusu pisma)', async () => {
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Utworzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocations: jest.fn().mockResolvedValue([outLoc(1, 'klient@gmina.pl')]),
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null, psCopy: 1 }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Utworzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]),
            markSent: jest.fn(),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
        // ten sam mail spoza PS (np. z Outlooka) dalej daje się potwierdzić
        repo.mailForMatch.mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null });
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).toMatchObject({ status: 'Wysłany' });
    });

    test('r3 pkt 3: potwierdzenie przy kilku kopiach w projekcie pisma wymaga wskazania skrzynki i bierze adresatow tej kopii', async () => {
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocations: jest.fn().mockResolvedValue([outLoc(1, 'inny@gmina.pl'), outLoc(2, 'klient@gmina.pl')]),
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]),
            markSent: jest.fn(),
        });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId: 1, locationId: 10 })).rejects.toMatchObject({ status: 409 }); // adresat kopii 1 inny
        expect(repo.markSent).not.toHaveBeenCalled();
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId: 2, locationId: 20 })).toMatchObject({ status: 'Wysłany' });
    });

    // ---- runda 4
    const listRepo = (locations: object[], mailboxes: object[], candidates: object[] = []) =>
        Object.assign(repo, {
            // `to`/`cc` w wierszu udają wspólne pola wiadomości (adresaci pierwszej zapisanej kopii, np. z cudzej skrzynki): nie mogą trafić na ekran
            listThreads: jest.fn().mockResolvedValue([{ id: 3, subject: 'Pismo 7093', from: 'p@envi', to: 'Cudza kopia <c@x>', cc: 'cudze-dw@x', date: new Date('2026-12-10T10:00:00Z'), caseId: null, attachments: null }]),
            locations: jest.fn().mockResolvedValue(locations),
            mailboxes: jest.fn().mockResolvedValue(mailboxes),
            syncStates: jest.fn().mockResolvedValue([]), letters: jest.fn().mockResolvedValue([]), caseIdsOfLetters: jest.fn().mockResolvedValue([]), cases: jest.fn().mockResolvedValue([]),
            sentCandidates: jest.fn().mockResolvedValue(candidates),
        });
    const confirmRepo = (copies: object[]) =>
        Object.assign(repo, {
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocations: jest.fn().mockResolvedValue(copies),
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null }),
            sentCandidates: jest.fn().mockResolvedValue([{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]),
            markSent: jest.fn(),
        });
    const box = (mailboxId: number, projectDbId: number) => ({ mailboxId, address: `p${mailboxId}@envi`, projectId: projectDbId, projectOurId: 'A', contractId: null, projectDbId });

    test('r4 blad 2: Do i DW z kopii czytelnej - przy wskazanej skrzynce z niej, bez wskazania z kopii o najnizszym numerze', async () => {
        listRepo(
            [
                { locationId: 7, incomingMailId: 3, mailboxId: 2, folder: 'INBOX', direction: 'IN', deletedAt: null, recipientAddresses: 'b@x', toText: 'B <b@x>', ccText: 'cc-b@x' },
                { locationId: 4, incomingMailId: 3, mailboxId: 1, folder: 'INBOX', direction: 'IN', deletedAt: null, recipientAddresses: 'a@x', toText: 'A <a@x>', ccText: null },
            ],
            [box(1, 50), box(2, 60)],
        );
        let [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'INBOX', mailboxId: 2 }] });
        expect([dto.to, dto.cc]).toEqual(['B <b@x>', 'cc-b@x']);
        [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'INBOX' }] });
        expect([dto.to, dto.cc]).toEqual(['A <a@x>', null]);
        // osoba czytająca tylko skrzynkę 2: repozytorium oddaje wyłącznie jej kopię, więc i adresatów tylko z niej
        repo.locations.mockResolvedValue([{ locationId: 7, incomingMailId: 3, mailboxId: 2, folder: 'INBOX', direction: 'IN', deletedAt: null, recipientAddresses: 'b@x', toText: 'B <b@x>', ccText: null }]);
        [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'INBOX' }] });
        expect(dto.to).toBe('B <b@x>');
    });

    test('r4 blad 3: kopie OUT w skrzynkach dwoch projektow bez wskazania - brak propozycji i 409, choc tylko jedna jest w projekcie pisma', async () => {
        const copies = [outLoc(1, 'klient@gmina.pl'), outLoc(2, 'klient@gmina.pl', { projectDbId: 60 })];
        listRepo(copies, [box(1, 50), box(2, 60)], [{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]);
        const [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT' }] });
        expect(dto._sentMatch).toBeUndefined();
        confirmRepo(copies);
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 10 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
        // wskazana skrzynka projektu pisma: zgodnie z propozycją
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId: 1, locationId: 10 })).toMatchObject({ status: 'Wysłany' });
    });

    test('r4 blad 3: dwie kopie OUT w tej samej skrzynce o roznych adresatach - brak propozycji i 409; ci sami adresaci - pierwsza', async () => {
        const copies = [outLoc(1, 'inny@gmina.pl', { locationId: 11 }), outLoc(1, 'klient@gmina.pl', { locationId: 12 })];
        listRepo(copies, [box(1, 50)], [{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }]);
        const [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT', mailboxId: 1 }] });
        expect(dto._sentMatch).toBeUndefined();
        confirmRepo(copies);
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId: 1, locationId: 11 })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
        const same = [outLoc(1, 'klient@gmina.pl', { locationId: 11 }), outLoc(1, 'klient@gmina.pl', { locationId: 12 })];
        confirmRepo(same);
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId: 1, locationId: 11 })).toMatchObject({ status: 'Wysłany' });
    });

    test('r4 blad 3: wybrana kopia w skrzynce innego projektu niz pismo - 409 po wyborze', async () => {
        confirmRepo([outLoc(2, 'klient@gmina.pl', { projectDbId: 60 })]);
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, locationId: 20 })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/innego projektu/) });
        expect(repo.markSent).not.toHaveBeenCalled();
    });
});

// ---- runda 5 B3: propozycja pokazuje adresatów tej kopii OUT, na której stoi, a potwierdzenie odsyła jej numer
describe('r5 B3: adresaci propozycji z wybranej kopii OUT', () => {
    const candidate = [{ id: 8, number: '7093', creationDay: '2026-12-05', status: 'Zatwierdzony', mailIds: [], entityEmails: ['klient@gmina.pl'] }];
    const loc = (locationId: number, mailboxId: number, direction: 'IN' | 'OUT', to: string, extra: object = {}) => ({
        locationId, incomingMailId: 3, mailboxId, folder: direction === 'OUT' ? 'Sent' : 'INBOX', direction, deletedAt: null,
        recipientAddresses: to, toText: `Do <${to}>`, ccText: `dw-${locationId}@x`, projectDbId: 50, ...extra,
    });
    const box = (mailboxId: number) => ({ mailboxId, address: `p${mailboxId}@envi`, projectId: 50, projectOurId: 'A', contractId: null, projectDbId: 50 });
    let repo: Record<string, jest.Mock>;
    let controller: CorrespondenceController;
    const u = user(5, SystemRoleName.ENVI_EMPLOYEE);
    const setup = (locations: object[], mailboxIds: number[]) => {
        repo = {
            visibleLetter: jest.fn().mockResolvedValue(true),
            listThreads: jest.fn().mockResolvedValue([{ id: 3, subject: 'Pismo 7093', from: 'p@envi', to: 'wspolne@x', cc: null, date: new Date('2026-12-10T10:00:00Z'), caseId: null, attachments: null }]),
            locations: jest.fn().mockResolvedValue(locations),
            mailboxes: jest.fn().mockResolvedValue(mailboxIds.map(box)),
            syncStates: jest.fn().mockResolvedValue([]), letters: jest.fn().mockResolvedValue([]), caseIdsOfLetters: jest.fn().mockResolvedValue([]), cases: jest.fn().mockResolvedValue([]),
            sentCandidates: jest.fn().mockResolvedValue(candidate),
            lockLetter: jest.fn().mockResolvedValue({ Id: 8, IsOur: 1, Status: 'Zatwierdzony', ProjectId: 50, CreationDay: '2026-12-05' }),
            visibleOutLocations: jest.fn().mockResolvedValue(locations.filter((l: any) => l.direction === 'OUT')),
            mailForMatch: jest.fn().mockResolvedValue({ id: 3, date: new Date('2026-12-10T10:00:00Z'), subject: 'Pismo 7093', attachments: null }),
            markSent: jest.fn(),
        };
        controller = new CorrespondenceController({
            repo: repo as any, readableMailboxIds: async () => mailboxIds, connect: async () => ({}) as any, transaction: (w) => w(undefined as any),
            scope: { assertCaseInScope: jest.fn(), assertLetterInScope: jest.fn() } as any,
        });
    };
    test('replyFrom dla każdej karty: From, oglądana, najniższy numer, brak aktywnej kopii lub prawa', async () => {
        const env = jest.replaceProperty(process, 'env', { ...process.env, MAIL_DISPATCH_MAILBOX_IDS: '1,2,3' });
        try {
            setup([loc(1, 3, 'OUT', 'k@x'), loc(2, 2, 'IN', 'b@x'), loc(3, 1, 'IN', 'a@x'),
                loc(4, 3, 'IN', 'c@x', { incomingMailId: 4, deletedAt: new Date() })], [1, 2, 3]);
            repo.visibleMessage = jest.fn().mockResolvedValue({ id: 4 });
            const [row] = await repo.listThreads();
            repo.threadMessages = jest.fn().mockResolvedValue([{ ...row, from: 'Projekt <P3@envi>' }, { ...row, id: 4 }]);
            repo.syncableInScope = jest.fn(async ids => [3, 2, 1].filter(id => ids.includes(id)).map(box));
            const replies = async (viewed?: number) => (await controller.thread(u, undefined, 4, viewed)).messages.map(m => m.replyFrom);
            const reply = (mailboxId: number) => ({ mailboxId, address: box(mailboxId).address });
            expect(await replies(2)).toEqual([reply(3), null]);
            process.env.MAIL_DISPATCH_MAILBOX_IDS = '1,2';
            expect(await replies(2)).toEqual([reply(2), null]);
            expect(await replies()).toEqual([reply(1), null]);
            process.env.MAIL_DISPATCH_MAILBOX_IDS = '';
            expect(await replies(2)).toEqual([null, null]);
        } finally { env.restore(); }
    });

    test('replyFrom przy From obciętym do 255 znaków nadal wskazuje skrzynkę nadawcy (W8)', async () => {
        const env = jest.replaceProperty(process, 'env', { ...process.env, MAIL_DISPATCH_MAILBOX_IDS: '1,2,3' });
        try {
            const replies = async (from: string, locations: object[]) => {
                setup(locations, [1, 2, 3]);
                repo.visibleMessage = jest.fn().mockResolvedValue({ id: 3 });
                const [row] = await repo.listThreads();
                repo.threadMessages = jest.fn().mockResolvedValue([{ ...row, from }]);
                repo.syncableInScope = jest.fn(async ids => [3, 2, 1].filter(id => ids.includes(id)).map(box));
                return (await controller.thread(u, undefined, 3, 2)).messages[0].replyFrom?.mailboxId;
            };
            const withOut = [loc(1, 3, 'OUT', 'k@x'), loc(2, 2, 'IN', 'b@x')];
            const onlyIn = [loc(1, 3, 'IN', 'k@x'), loc(2, 2, 'IN', 'b@x')];
            const cut = (from: string) => from.slice(0, 255);
            // pełne pole: wygrywa adres nadawcy, nawet bez kopii w Wysłanych
            expect(await replies(`${'N'.repeat(200)} <P3@envi>`, onlyIn)).toBe(3);
            // obcięte pole (bez ">" albo bez adresu): wskazuje skrzynka z kopią w Wysłanych
            expect(await replies(cut(`${'N'.repeat(246)} <P3@envi>`), withOut)).toBe(3);
            expect(await replies('N'.repeat(255), withOut)).toBe(3);
            // obcięta nazwa zawierająca adres innej skrzynki nie może jej wybrać (przegląd 7)
            const fake = cut(`${'N'.repeat(246)} <${box(2).address}> Test <P3@envi>`);
            expect(fake.endsWith(`<${box(2).address}`)).toBe(true);
            expect(await replies(fake, withOut)).toBe(3);
            // obcięte pole bez kopii w Wysłanych: zostaje skrzynka oglądana
            expect(await replies(cut(`${'N'.repeat(246)} <P3@envi>`), onlyIn)).toBe(2);
        } finally { env.restore(); }
    });

    /** Propozycja (lista z filtrem Wysłane) -> potwierdzenie z numerem kopii z propozycji; inny numer -> 409. */
    const proposeAndConfirm = async (mailboxId: number | undefined, outLocationId: number, outTo: string, otherLocationId: number) => {
        const [dto] = await controller.list(u, undefined, { orConditions: [{ folder: 'SENT', ...(mailboxId ? { mailboxId } : {}) }] });
        expect(dto._sentMatch).toMatchObject({ level: 'HIGH', letterId: 8, locationId: outLocationId, to: `Do <${outTo}>`, cc: `dw-${outLocationId}@x` });
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId, locationId: otherLocationId })).rejects.toMatchObject({ status: 409 });
        expect(repo.markSent).not.toHaveBeenCalled();
        expect(await controller.confirmSent(u, undefined, 3, { letterId: 8, mailboxId, locationId: outLocationId })).toMatchObject({ status: 'Wysłany' });
    };

    test('IN i OUT w tej samej skrzynce: propozycja z adresatami kopii OUT, nie IN o nizszym numerze', async () => {
        setup([loc(5, 1, 'IN', 'ktos@x'), loc(6, 1, 'OUT', 'klient@gmina.pl')], [1]);
        await proposeAndConfirm(1, 6, 'klient@gmina.pl', 5);
    });

    test('IN i OUT w dwoch skrzynkach: propozycja z adresatami kopii OUT', async () => {
        setup([loc(5, 1, 'IN', 'ktos@x'), loc(9, 2, 'OUT', 'klient@gmina.pl')], [1, 2]);
        await proposeAndConfirm(undefined, 9, 'klient@gmina.pl', 5);
    });

    test('dawna usunieta kopia OUT i biezaca: propozycja z adresatami biezacej', async () => {
        setup([loc(4, 1, 'OUT', 'stary@x', { deletedAt: new Date('2026-12-11T00:00:00Z') }), loc(8, 1, 'OUT', 'klient@gmina.pl')], [1]);
        await proposeAndConfirm(1, 8, 'klient@gmina.pl', 4);
    });

    test('potwierdzenie bez numeru kopii to 400 bez zapisu', async () => {
        setup([loc(6, 1, 'OUT', 'klient@gmina.pl')], [1]);
        await expect(controller.confirmSent(u, undefined, 3, { letterId: 8 })).rejects.toThrow();
        expect(repo.lockLetter).not.toHaveBeenCalled();
    });
});

describe('CorrespondenceRepository - SQL', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ToolsDb = require('../../../tools/ToolsDb').default;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const CorrespondenceRepository = require('../CorrespondenceRepository').default;
    const repo = new CorrespondenceRepository();
    const reader = user(5, SystemRoleName.ENVI_COOPERATOR);
    const lastSql = () => {
        const calls = (ToolsDb.getQueryCallbackAsync as jest.Mock).mock.calls;
        const call = calls[calls.length - 1];
        // to samo, co zrobi mysql2: format z przekazanymi parametrami (pusta lista nie rusza `?`)
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require('mysql2').format(call[0], call[2] ?? []) as string;
    };
    beforeEach(() => (ToolsDb.getQueryCallbackAsync as jest.Mock).mockReset().mockResolvedValue([]));

    test('pkt 8: fraza ze znakiem zapytania formatowana raz - LIKE zawiera "Termin?", LIMIT ma wartosc', async () => {
        await repo.listThreads([{ folder: 'INBOX', searchText: 'Termin?' }], [1, 2], undefined, 200, reader);
        const sql = lastSql();
        expect(sql).toContain("LIKE '%Termin?%'");
        expect(sql).not.toMatch(/Termin200/);
        expect(sql).toMatch(/LIMIT 200$/);
    });

    test('pkt 4: wyszukiwanie po numerach pism i nazwach spraw ograniczone zakresem projektow', async () => {
        await repo.listThreads([{ folder: 'INBOX', searchText: '7093' }], [1], { projectOurIds: ['ABC'] }, 200, reader);
        const sql = lastSql();
        expect(sql).toMatch(/sl\.Number LIKE '%7093%' AND EXISTS \(SELECT 1 FROM Letters[\s\S]*Letters\.Id=sl\.Id[\s\S]*Contracts\.ProjectOurId IN \('ABC'\)[\s\S]*Projects\.OurId IN \('ABC'\)\)/);
        expect(sql).toMatch(/sc\.MilestoneId AND sk\.ProjectOurId IN \('ABC'\)/);
        await repo.listThreads([{ folder: 'INBOX', searchText: '7093' }], [1], { projectOurIds: [] }, 200, reader);
        expect(lastSql()).toMatch(/sl\.Number LIKE '%7093%' AND 0\)/);
    });

    test('pkt 4: kandydaci propozycji pisma tylko z zakresu (pusty zakres = zadnych)', async () => {
        await repo.sentCandidates(50, '2026-12-10', { projectOurIds: [] }, reader);
        expect(lastSql()).toMatch(/l\.ProjectId = 50 AND [\s\S]*AND 0 GROUP BY/);
    });

    test('pkt 4: korespondencja chroniona takze bez polozen, gdy zalozyla ja synchronizacja', async () => {
        await repo.mailProtected(5);
        expect(lastSql()).toMatch(/im\.SyncStatus IS NOT NULL OR EXISTS \(SELECT 1 FROM MailboxMessages/);
    });

    test('r3 pkt 5: filtr sprawy ograniczony zakresem projektow (sprawa maila i sprawa pisma)', async () => {
        await repo.listThreads([{ folder: 'INBOX', caseId: 77 }], [1], { projectOurIds: ['ABC'] }, 200, reader);
        const sql = lastSql();
        expect(sql).toMatch(/fc\.Id = 77 AND EXISTS \(SELECT 1 FROM Milestones sm JOIN Contracts sk ON sk\.Id = sm\.ContractId WHERE sm\.Id = fc\.MilestoneId AND sk\.ProjectOurId IN \('ABC'\)\)/);
        expect(sql).toMatch(/clc\.CaseId = 77 AND EXISTS \(SELECT 1 FROM Letters[\s\S]*Letters\.Id=cl\.Id[\s\S]*Contracts\.ProjectOurId IN \('ABC'\)[\s\S]*Projects\.OurId IN \('ABC'\)\) AND EXISTS [\s\S]*fcc\.MilestoneId AND sk\.ProjectOurId IN \('ABC'\)/);
        await repo.listThreads([{ folder: 'INBOX', caseId: 77 }], [1], { projectOurIds: [] }, 200, reader);
        expect(lastSql()).toMatch(/fc\.Id = 77 AND 0\)/);
    });
    test('r4 blad 2: lista nie bierze Do i DW ze wspolnych pol; szukanie po adresatach tylko w czytelnych kopiach', async () => {
        await repo.listThreads([{ folder: 'INBOX', searchText: 'klient' }], [2], undefined, 200, reader);
        let sql = lastSql();
        expect(sql).not.toMatch(/im\.`To`|im\.Cc/);
        expect(sql).toMatch(/EXISTS \(SELECT 1 FROM MailboxMessages rm WHERE rm\.IncomingMailId = im\.Id AND rm\.MailboxId IN \(2\) AND \(rm\.ToText LIKE '%klient%' OR rm\.CcText LIKE '%klient%'\)\)/);
        await repo.listThreads([{ folder: 'INBOX', searchText: 'klient', mailboxId: 2 }], [1, 2], undefined, 200, reader);
        expect(lastSql()).toMatch(/rm\.MailboxId IN \(1, 2\) AND rm\.MailboxId = 2 AND \(rm\.ToText LIKE/);
        await repo.threadMessages(3, [2]);
        expect(lastSql()).not.toMatch(/im\.`To`|im\.Cc/);
        await repo.locations([3], [2]);
        sql = lastSql();
        expect(sql).toMatch(/ToText AS toText, CcText AS ccText/);
        expect(sql).toMatch(/MailboxId IN \(2\)/);
    });

    test('r4 blad 3: kopie OUT do potwierdzenia bez zawezenia do projektu pisma', async () => {
        await repo.visibleOutLocations(undefined, 3, [1, 2]);
        const sql = lastSql();
        expect(sql).toMatch(/mm\.Direction = 'OUT' AND mm\.DeletedAt IS NULL AND mm\.MailboxId IN \(1, 2\) ORDER BY mm\.Id/);
        expect(sql).not.toMatch(/COALESCE\(mb\.ProjectId, pk\.Id\) = /);
    });
});

test('ukrycie i przywrócenie sprawdzają skrzynkę oraz powiązania przy zapisie', async () => {
    const query = require('../../../tools/ToolsDb').default.getQueryCallbackAsync as jest.Mock;
    const repo = new (require('../CorrespondenceRepository').default)();
    const reader = user(7, SystemRoleName.ENVI_COOPERATOR);
    const service = new CorrespondenceController({ repo, readableMailboxIds: async () => [5] } as CorrespondenceDeps);
    query.mockReset().mockResolvedValueOnce({ affectedRows: 1 }).mockResolvedValueOnce({ affectedRows: 1 });
    for (const hidden of [true, false])
        await expect(service.setHidden(reader, 3, hidden)).resolves.toEqual({ id: 3, hidden });
    const sql = query.mock.calls[0][0];
    expect(sql).toContain('mm.MailboxId IN (5)');
    expect(sql).toContain('a.IncomingMailId=im.Id');
    expect(sql).toContain('HiddenBy=?, HiddenAt=UTC_TIMESTAMP');
    expect(query.mock.calls[0][2]).toEqual([1, 7, 3, 1]);
    expect(query.mock.calls[1][0]).toContain('RestoredBy=?, RestoredAt=UTC_TIMESTAMP');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM Letters');
    expect(sql).toContain('AND NOT (EXISTS (SELECT 1 FROM MailDispatches'); // kopie wysyłek z PS: NOT (... OR ...)
    for (const relation of ['Letters', 'MailDispatches', 'MailDispatchAttempts']) {
        expect(sql).toContain('SELECT 1 FROM ' + relation);
        query.mockResolvedValueOnce({ affectedRows: 0 }).mockResolvedValueOnce([{ id: 3 }]);
        await expect(service.setHidden(reader, 3, true)).rejects.toMatchObject({ status: 409 });
    }
    for (const hidden of [true, false]) {
        query.mockResolvedValueOnce({ affectedRows: 0 }).mockResolvedValueOnce([]);
        await expect(service.setHidden(reader, 3, hidden)).rejects.toMatchObject({ status: 404 });
        for (const [statement] of query.mock.calls.slice(-2)) {
            expect(statement).toContain('mm.MailboxId IN (5)');
            expect(statement).toContain('mm.DeletedAt IS NULL');
            expect(statement).not.toContain('OR EXISTS (SELECT 1 FROM Letters hl');
        }
    }
});

test('P1.1 ponowny odczyt OUT zachowuje oryginalny Message-ID przy osobnym kluczu', async () => {
    const Store = require('../MailboxMessageRepository').default;
    const query = require('../../../tools/ToolsDb').default.getQueryCallbackAsync as jest.Mock;
    const conn = { query: async (sql: string) => sql.includes('FROM MailDispatchAttempts')
        ? [[]] : [[{ threadKey: '<nowy@ps.collision>' }]] };
    const messageId = '<ps-test@envi.com.pl>';
    const derived = '<nowy@ps.collision>';
    const old = [{ id: 71, messageId, syncStatus: 'COMPLETE', contentHash: 'first' }];
    const location = { mailboxId: 5, folder: 'Sent', uidValidity: '2', uid: 3, direction: 'OUT' };
    const store = new Store();
    for (const complete of [false, true]) {
        const known = complete ? [{ id: 72, messageId: derived, syncStatus: 'PARTIAL' }] : [];
        query.mockReset().mockResolvedValueOnce(known).mockResolvedValueOnce(old);
        if (!complete) query.mockResolvedValueOnce([]);
        query.mockResolvedValueOnce(old.map(r => ({ MessageId: r.messageId, ThreadKey: r.messageId })));
        if (!complete) query.mockResolvedValueOnce({ insertId: 72 });
        const message = { messageId, threadKey: messageId, status: complete ? 'COMPLETE' : 'PARTIAL',
            contentHash: complete ? 'second' : null };
        expect(await store.storeMessage(conn, message, location, () => derived))
            .toMatchObject({ incomingMailId: 72, messageId: derived });
        expect(query).toHaveBeenCalledWith(expect.stringContaining('SET OriginalMessageId=?'), conn, [messageId, 72]);
    }
});
