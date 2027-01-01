import { withLetterDependencies } from '../../LetterDispatchGuard';
import NamedLockRepository from '../../../repositories/NamedLockRepository';
import { view } from '../dispatchDraft';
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
    signatures: jest.fn(async (): Promise<any[]> => []),
    purgeExpired: jest.fn(),
    removeDraft: jest.fn(async () => { saved.deletedAt = new Date(); saved.version++; return 1; }),
    restoreDraft: jest.fn(async () => { saved.deletedAt = null; saved.version++; return 1; }),
};
const service = new Controller(repo as any);
const meta = ToolsGd.getFileOrFolderMetaDataById as jest.Mock;
beforeEach(() => {
    jest.spyOn(require('../../../sbAccess/SbAccessRepository').default.prototype, 'getPersonAccount')
        .mockResolvedValue({ isActive: true, systemRoleName: 'ENVI_EMPLOYEE' });
    (ToolsDb.transaction as jest.Mock).mockImplementation(fn => fn({}));
    jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue({ conn: {} as any, release: jest.fn() });
    saved = undefined;
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '5';
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([5,6]);
    repo.letter.mockResolvedValue({ id: 9, number: 'P-9', folder: 'LETTER', isOur: 1, status: 'Projekt' });
    repo.folders.mockResolvedValue({ caseFolder: 'CASE', contractFolder: 'CONTRACT' });
    jest.spyOn(DraftController as any, 'withAuth').mockImplementation(async (fn: any) => fn(null, {}));
});
afterEach(() => { delete process.env.MAIL_DISPATCH_MAILBOX_IDS; jest.restoreAllMocks(); jest.clearAllMocks(); });

test('podpis po założeniu szkicu: karta otwarta wcześniej zapisuje szkic z podpisanym PDF i bez utraty innych plików', async () => {
    const pin = (id: string, name: string) => ({ ...file, kind: 'DRIVE', gdFileId: id, id: undefined, name, size: 20, source: 'LETTER' });
    saved = { id: 1, kind: 'LETTER', version: 1, state: 'DRAFT', attempt: 0, letterId: 9, repliesToLetterId: null, mailboxId: 5, fromAddress: box.address,
        subject: 'Pismo', bodyText: '', footer: '', to: [], cc: [], warnings: [], attachments: [pin('export', 'Pismo.pdf'), pin('map', 'Mapa.pdf')],
        rejectedRecipients: [], messageId: '<stary@test.pl>', rawSha256: 'stary' };
    repo.signatures.mockResolvedValue([{ sourceType: 'LETTER', sourceId: 'doc', signedId: 'signed', signedName: 'Pismo_pdp.pdf', isNew: 1 }]);
    // Źródło po podpisie jest w koszu.
    meta.mockImplementation(async (_: unknown, id: string) => ({ ...file, id, name: id === 'signed' ? 'Pismo_pdp.pdf' : 'Mapa.pdf', parents: ['LETTER'], trashed: id === 'export' }));
    const opened = await service.get(actor, 1);
    expect(opened.attachments.map((p: any) => [p.gdFileId, !!p.unavailable])).toEqual([['signed', false], ['map', false]]);
    expect(opened).toMatchObject({ unsigned: null, warnings: [expect.stringContaining('podpisany PDF')] });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    const after = await service.save(actor, 1, { version: 1, subject: 'Nowy', selection: [{ key: 'DRIVE:export', version: '2' }, { key: 'DRIVE:map', version: '2' }] });
    expect(after.attachments.map((p: any) => p.gdFileId)).toEqual(['signed', 'map']);
    expect(repo.updateDraft).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: null, rawSha256: null }), 7, true, expect.anything());
    // Podpisany plik zniknął z Dysku: zostaje dotychczasowy załącznik, a nie puste miejsce.
    saved.attachments = [pin('map', 'Mapa.pdf')];
    meta.mockImplementation(async (_: unknown, id: string) => { if (id === 'signed') throw { code: 404 }; return { ...file, id, name: 'Mapa.pdf', parents: ['LETTER'] }; });
    expect((await service.get(actor, 1)).attachments.map((p: any) => p.gdFileId)).toEqual(['map']);
    repo.signatures.mockResolvedValue([]);
});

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
    expect(await new Repository().restoreDraft({ id: 1, version: 7, attempt: 2 } as any, { query } as any)).toBe(0);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DeletedAt > UTC_TIMESTAMP(3) - INTERVAL 30 DAY'), [1,7,2]);
});

test('kosz zwalnia wszystkie klucze pisma i oddziela treść od historii prób', async () => {
    const query = jest.fn().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([[{ Id: 41 }]]);
    const repository = new Repository();
    const conn = { query } as any;
    expect(await repository.removeDraft({ id: 5, attempt: 2, version: 3 } as any, 7, conn)).toBe(1);
    await repository.purgeExpired(conn);
    expect(query.mock.calls[0][1]).toEqual([7,5,3,2]);
    expect(query.mock.calls[0][0]).toContain('LetterId=NULL,RepliesToLetterId=NULL,RegardingLetterId=NULL');
    expect(query.mock.calls[1][0]).toContain('INTERVAL 30 DAY');
    expect(query.mock.calls[2][0]).toContain('Attempt=0');
    expect(query).toHaveBeenCalledTimes(3);
});
test('przekazanie maila z jednym pismem dostaje „dotyczy pisma”, które osoba może odłączyć', async () => {
    const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
    const forwarded = (rows: object[]) => { query.mockResolvedValue(rows); return new Repository().forwardedLetter(box as any, 71, actor); };
    expect(await forwarded([{ id: 9 }])).toBe(9);
    expect(await forwarded([{ id: 9 }, { id: 10 }])).toBeNull();
    expect(await forwarded([])).toBeNull();
});
test('robocze powiązanie nie zajmuje formalnego zlecenia', async () => {
    await service.createDraft(actor, { ...input, regardingLetterId: 9 });
    Object.assign(repo, { recipients: async () => [] });
    (ToolsGd.getFilesMetaData as jest.Mock).mockResolvedValue([]);
    expect(await service.createDraft(actor, { letterId: 9 })).toMatchObject({ kind: 'LETTER', letterId: 9, regardingLetterId: null });
    expect(repo.insertDraft).toHaveBeenCalledTimes(2);
});

test('P1.2 kosz pomija próby i ich porcje', async () => {
    const query = jest.fn().mockResolvedValueOnce([[{ Id: 41 }]]);
    await (new Repository() as any).purgeExpired({ query });
    expect(query.mock.calls[0][0]).toContain('Attempt=0');
    expect(query.mock.calls.flat().join(' ')).not.toMatch(/MailDispatchRaw|BodyText/);
});
test('P2.5 kontroler sprząta na połączeniu usunięcia', async () => {
    const conn = {};
    (ToolsDb.transaction as jest.Mock).mockImplementation(fn => fn(conn));
    await service.createDraft(actor, input);
    await service.remove(actor, 1, 1);
    expect(repo.purgeExpired).toHaveBeenCalledWith(conn);
    expect(repo.removeDraft).toHaveBeenCalledWith(expect.anything(), 7, conn);
});
test('P1.3 usunięta sprawa pozwala odpiąć plik i zobaczyć próbę', async () => {
    await service.createDraft(actor, { ...input, caseId: 4 });
    saved.attachments = [{ ...file, kind: 'DRIVE', source: 'CASE', gdFileId: 'pdf' }];
    repo.folders.mockResolvedValue(undefined);
    Object.assign(repo, { missingLinks: async () => ({ missingCase: 1, missingContract: 0 }) });
    expect(await service.get(actor, 1)).toMatchObject({ caseId: null, warnings: [expect.stringContaining('spraw')] });
    expect(await service.save(actor, 1, { version: 1, selection: [] })).toMatchObject({ attachments: [], caseId: null });
    Object.assign(saved, { caseId: 4, state: 'TO_CLARIFY' });
    expect(await service.get(actor, 1)).toMatchObject({ caseId: null });
});
test('P1.4 zajęta blokada pisma wyklucza utworzenie, dopięcie i przywrócenie', async () => {
    const linked = { ...input, regardingLetterId: 9 };
    const lock = jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue(null);
    await expect(service.createDraft(actor, linked)).rejects.toMatchObject({ status: 409 });
    await service.createDraft(actor, input);
    await expect(service.save(actor, 1, { version: 1, regardingLetterId: 9 })).rejects.toMatchObject({ status: 409 });
    Object.assign(saved, { deletedAt: new Date(), regardingLetterId: 9 });
    await expect(service.restore(actor, 1, 1)).rejects.toMatchObject({ status: 409 });
    expect(lock).toHaveBeenCalledWith('letter:dispatch:9');
    expect(repo.restoreDraft).not.toHaveBeenCalled();
});
test('P2.1 utrata skrzynki podczas odczytu pliku pozostawia kosz', async () => {
    await service.createDraft(actor, { ...input, caseId: 4 });
    Object.assign(saved, { deletedAt: new Date(), attachments: [{ kind: 'DRIVE', source: 'CASE', gdFileId: 'pdf' }] });
    meta.mockImplementationOnce(async () => {
        (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
        return { ...file, parents: ['CASE'] };
    });
    await expect(service.restore(actor, 1, 1)).rejects.toMatchObject({ status: 404 });
    expect(repo.restoreDraft).not.toHaveBeenCalled();
});
test('P2.4 tylko PDF właściwego pisma, również dotyczy i stare przypięcie', async () => {
    await service.createDraft(actor, input);
    const pin = { ...file, kind: 'DRIVE', gdFileId: 'pdf' };
    const letter = { document: 'doc' };
    meta.mockResolvedValue({ id: 'doc', modifiedTime: '2026-03-01', version: '3' });
    const warning = (source: string | undefined, ctx: object) =>
        (service as any).warning({ attachments: [{ ...pin, source }] }, ctx);
    expect(await warning('CASE', { letter })).toBeNull();
    expect(await warning('LETTER', { regarding: letter })).toBeTruthy();
    expect(await warning(undefined, { letter })).toBeTruthy();
    expect(view({ ...saved, letterId: 1, attachments: [{ ...pin, source: 'CASE' }] }, null).warnings.join()).toContain('Wybierz PDF');
});

test('P1.4 blokady w kolejności ID na jednym połączeniu, zwolnienie po błędzie', async () => {
    const conn = {} as any;
    const released: string[] = [];
    const lock = jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockImplementation(async name =>
        ({ conn, release: async () => { released.push(name); } }));
    await expect(withLetterDependencies([9, 7, 9], async current => {
        expect(current).toBe(conn);
        throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(lock.mock.calls).toEqual([['letter:dispatch:7'], ['letter:dispatch:9', conn]]);
    expect(released).toEqual(['letter:dispatch:9', 'letter:dispatch:7']);
});
test('P1.3 istniejąca sprawa poza zakresem nadal blokuje odczyt', async () => {
    await service.createDraft(actor, { ...input, caseId: 4 });
    repo.folders.mockResolvedValue(undefined);
    Object.assign(repo, { missingLinks: async () => ({ missingCase: 0, missingContract: 1 }) });
    await expect(service.get(actor, 1)).rejects.toMatchObject({ status: 404 });
});

test.each([true, false])('P1.4 transakcja na połączeniu blokady bez zwolnienia do puli, sukces %s', async success => {
    const db = jest.requireActual('../../../tools/ToolsDb').default;
    const conn = { beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
    const run = db.transaction(async (current: unknown) => {
        expect(current).toBe(conn);
        if (!success) throw new Error('test');
        return 42;
    }, conn, 'start');
    if (success) await expect(run).resolves.toBe(42);
    else await expect(run).rejects.toThrow('test');
    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(Number(success));
    expect(conn.rollback).toHaveBeenCalledTimes(Number(!success));
    expect(conn.release).not.toHaveBeenCalled();
});
test('P1.3 usunięty kontrakt nie blokuje przywrócenia oraz odpięcia', async () => {
    await service.createDraft(actor, { ...input, contractId: 13 });
    Object.assign(saved, { deletedAt: new Date(), attachments: [{ kind: 'DRIVE', source: 'CONTRACT', gdFileId: 'pdf' }] });
    repo.folders.mockResolvedValue(undefined);
    Object.assign(repo, { missingLinks: async () => ({ missingCase: 0, missingContract: 1 }) });
    expect(await service.restore(actor, 1, 1)).toMatchObject({ contractId: null, warnings: [expect.stringContaining('kontrakt')] });
    expect(await service.save(actor, 1, { version: 2, selection: [] })).toMatchObject({ attachments: [], warnings: [] });
});

test.each(['CONTRACT', 'OTHER'])('P2.8 zmiana sprawy, folder %s', async folder => {
    await service.createDraft(actor, { ...input, contractId: 13 });
    saved.attachments = [{ ...file, kind: 'DRIVE', source: 'CONTRACT', gdFileId: 'pdf', size: 20 }];
    repo.folders.mockResolvedValueOnce({ contractFolder: 'CONTRACT' })
        .mockResolvedValue({ contractFolder: folder, contractId: 13, caseFolder: 'CASE' });
    meta.mockResolvedValue({ ...file, parents: ['CONTRACT'] });
    const result = await service.save(actor, 1, { version: 1, caseId: 4 });
    expect(result.attachments).toHaveLength(folder === 'CONTRACT' ? 1 : 0);
    expect(result.effectiveContractId).toBe(13);
});

test('P2.5 opisy dziedziczone ze sprawy znikają przy utracie dostępu', async () => {
    const labels = { contractNumber: 'U-1', contractName: 'Budowa', caseName: 'Odbiór', caseNumber: 8 };
    repo.folders.mockResolvedValue({ ...labels, contractId: 13, caseFolder: 'CASE', contractFolder: 'CONTRACT' });
    expect(await service.createDraft(actor, { ...input, caseId: 4 })).toMatchObject({ ...labels, effectiveContractId: 13 });
    expect(await service.list(actor, {})).toMatchObject([{ ...labels, fromAddress: box.address }]);
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
    expect(await service.list(actor, {})).toEqual([]);
});

test('N1 odpowiedź należy do zapisu A, nawet gdy B zapisuje tuż po commit', async () => {
    await service.createDraft(actor, input);
    (ToolsDb.transaction as jest.Mock).mockImplementationOnce(async fn => {
        const result = await fn({});
        saved = { ...saved, version: 3, subject: 'B' };
        return result;
    });
    expect(await service.save(actor, 1, { version: 1, subject: 'A' })).toMatchObject({ version: 2, subject: 'A' });
});
test.each(['CASE','CONTRACT','moved'])('N2 N8 niedostępne przypięcie %s wymaga decyzji', async source => {
    await service.createDraft(actor, { ...input, caseId: 4 });
    saved.attachments = [{ ...file, source: source === 'moved' ? 'CASE' : source, kind: 'DRIVE', gdFileId: 'pdf', size: 20 }];
    if (source !== 'moved') {
        repo.folders.mockResolvedValue(undefined);
        Object.assign(repo, { missingLinks: async () => ({ missingCase: 1 }) });
    }
    meta.mockResolvedValue({ ...file, parents: ['OTHER'] });
    (ToolsGd.getFilesMetaData as jest.Mock).mockResolvedValue([]);
    const expected = { attachments: [{ name: 'a.pdf', unavailable: true }] };
    expect(await service.save(actor, 1, { version: 1, subject: 'A' })).toMatchObject(expected);
    expect(await service.get(actor, 1)).toMatchObject(expected);
    expect(await service.files(actor, 1)).toMatchObject({ files: [] });
    await expect(service.send(actor, 1, { version: 2 })).rejects.toMatchObject({ status: 404 });
    expect(ToolsGd.getFileBytes).not.toHaveBeenCalled();
    await expect(service.preview(actor, 1, '0', 2)).rejects.toMatchObject({ status: 404 });
    expect(await service.save(actor, 1, { version: 2, selection: [] })).toMatchObject({ attachments: [] });
});
test('N3 odebrane przypisanie mimo dostępu ręcznego', async () => {
    const scoped = { ...actor, scope: { projectOurIds: ['P'] } };
    await service.createDraft(scoped, input);
    Object.assign(saved, { deletedAt: new Date(), caseId: 4 });
    repo.folders.mockImplementation(async (_, a) => a.scope.projectOurIds.length ? { caseFolder: 'CASE' } : undefined);
    Object.assign(repo, { missingLinks: async () => ({ missingCase: 0 }) });
    const accounts = require('../../../sbAccess/SbAccessRepository').default;
    jest.spyOn(accounts.prototype, 'getPersonAccount').mockResolvedValue({ isActive: true, systemRoleName: 'ENVI_COOPERATOR' });
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValue([]);
    await expect(service.restore(scoped, 1, 1)).rejects.toMatchObject({ status: 404 });
    expect(repo.restoreDraft).not.toHaveBeenCalled();
});
test('N4 N5 strażnik przekazuje połączenie i chroni kopertę SENT', async () => {
    const { withMutableLetter } = require('../../LetterDispatchGuard');
    const conn = { query: jest.fn().mockResolvedValue([[{ EffectiveState: 'SENT' }]]) };
    jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue({ conn: conn as any, release: jest.fn() });
    await expect(withMutableLetter(1, async () => true, false, true)).rejects.toMatchObject({ status: 409 });
    expect(await withMutableLetter(1, async (db: unknown) => db)).toBe(conn);
});
test('N6 migracja rozpoznaje wyłącznie jednoznaczne klucze z położenia', () => {
    const sql = require('fs').readFileSync('src/letters/migrations/011_mail_decisions.sql', 'utf8');
    expect(sql).toMatch(/SHA1.*MailboxId.*Folder.*UidValidity.*Uid/);
    expect(sql).toContain('COUNT(DISTINCT BINARY');
    expect(sql).toContain('OriginalMessageId IS NULL');
});
test('P2.5 podpis sprawy unikalnej i podsprawy', () => {
    const { caseLabel } = require('../../incomingMails/caseLabel');
    const base = { folderNumber: '02', typeName: 'Odbiór' };
    expect(caseLabel({ ...base, isUnique: 1 })).toBe('02 Odbiór');
    expect(caseLabel({ ...base, parentNumber: 8, subCaseNumber: 2 })).toBe('02 Odbiór | S08.02');
});

test('N5 dwie blokady i dwie transakcje mieszczą się w dwóch połączeniach', async () => {
    jest.restoreAllMocks();
    const db = jest.requireActual('../../../tools/ToolsDb').default;
    const { withMutableLetter } = require('../../LetterDispatchGuard');
    const slots = [1, 2].map(threadId => ({
        threadId, release: jest.fn(), beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(),
        query: jest.fn(async (sql: string) => sql.includes('GET_LOCK') ? [[{ got: 1 }]] : [[]]),
    }));
    const getConnection = jest.fn().mockResolvedValueOnce(slots[0]).mockResolvedValueOnce(slots[1])
        .mockRejectedValue(new Error('trzecie połączenie'));
    Object.defineProperty(ToolsDb, 'pool', { configurable: true, value: { getConnection } });
    const results = await Promise.all([1, 2].map(id => withMutableLetter(id, async (lock: unknown) =>
        db.transaction(async (conn: any) => {
            expect(conn).toBe(lock);
            await db.getQueryCallbackAsync('SELECT 1');
            return conn.threadId;
        }))));
    expect(results).toEqual([1, 2]);
    expect(getConnection).toHaveBeenCalledTimes(2);
    for (const conn of slots) {
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(conn.commit).toHaveBeenCalledTimes(1);
        expect(conn.query).toHaveBeenCalledWith('SELECT 1', []);
    }
});
