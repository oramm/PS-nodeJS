import { createHash } from 'crypto';
import DeliveryController from '../DeliveryController';
import LetterDispatchRepository from '../../LetterDispatchRepository';
import NamedLockRepository from '../../../repositories/NamedLockRepository';
import MailboxController from '../../../mailboxes/MailboxController';
import ToolsDb from '../../../tools/ToolsDb';
import SmtpDispatchGateway from '../SmtpDispatchGateway';
import { withMutableLetter } from '../../LetterDispatchGuard';
import { makeProjectFooter, sha256 } from '../dispatchComposer';
import { Dispatch } from '../dispatchDraft';
import { MAX_RAW } from '../dispatchRules';

jest.mock('../../../tools/ToolsDb');
jest.mock('../../../mailboxes/MailboxController');
jest.mock('../SmtpDispatchGateway', () => ({ ...jest.requireActual('../SmtpDispatchGateway'), __esModule: true, default: { send: jest.fn() } }));
jest.mock('../ImapSentAppender');
const smtp = SmtpDispatchGateway.send as jest.Mock;
const actor = { user: { enviId: 3 } } as any;
const box = { id: 1, address: 'box@test.pl', project: 'P' };
const incoming = { isOur: false, number: '42', status: 'Przyjęte', folder: 'folder', lastUpdated: new Date(0) };
const ctx = { box, incoming, get letter() { return { isOur: true, number: '42', status: approval, folder: 'folder' }; } } as any;
const raw = Buffer.from('raw');
const accepted = { result: 'ACCEPTED', accepted: ['a@test.pl'], rejected: [], response: '250 OK' };
let d: Dispatch;
let service: DeliveryController;
let repo: any;
let mark: jest.SpyInstance;
let reply: jest.SpyInstance;
let approval: string;
const setup = () => {
    jest.spyOn(require('../../../sbAccess/SbAccessRepository').default.prototype, 'getPersonAccount')
        .mockResolvedValue({ isActive: true, systemRoleName: 'ENVI_EMPLOYEE' });
    process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = 'a@test.pl';
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '1';
    d = {
        id: 9, version: 1, mailboxId: 1, fromName: 'Jan | ENVI - P', fromAddress: box.address, letterId: 7,
        repliesToLetterId: 8, subject: 'Test', bodyText: 'Treść', to: [{ name: '', address: 'a@test.pl' }], cc: [],
        attachments: [{ kind: 'DRIVE', gdFileId: 'signed' }], state: 'SENDING', attempt: 1, claimedBy: 3, claimedAt: new Date(), smtpStartedAt: null,
        messageId: '<ps-test@envi.com.pl>', rawSha256: sha256(raw), copyState: 'NONE', warnings: [], rejectedRecipients: []
    } as any;
    approval = 'Zatwierdzony';
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([1]);
    jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue({ conn: {} as any, release: jest.fn() });
    jest.spyOn(LetterDispatchRepository, 'dispatchState').mockResolvedValue(undefined);
    mark = jest.spyOn(LetterDispatchRepository.prototype, 'markSent').mockResolvedValue();
    reply = jest.spyOn(LetterDispatchRepository.prototype, 'markReplied').mockResolvedValue();
    (ToolsDb.transaction as jest.Mock).mockImplementation((fn: any) => fn({}));
    repo = {
        letter: jest.fn(async (id: number) => id === 8 ? { ...incoming } : { isOur: true, number: '42', status: approval, folder: 'folder' }),
        boxes: jest.fn(async (ids: number[]) => ids.includes(1) ? [box] : []),
        find: jest.fn(async () => [{ ...d }]), person: async () => ({ name: 'Jan', phone: null }),
        raw: jest.fn().mockResolvedValue(raw), attempt: jest.fn().mockResolvedValue(undefined), beginAttempt: jest.fn(),
        change: jest.fn(async (_: unknown, old: Dispatch, next: any, patch: any) => {
            if (old.state !== d.state || old.attempt !== d.attempt || old.version !== d.version) return 0;
            d = { ...d, ...next, version: d.version + 1, claimedBy: 3, claimedAt: new Date(), smtpStartedAt: patch.SmtpStartedAt ?? null };
            if ('RepliesToLetterId' in patch) d.repliesToLetterId = patch.RepliesToLetterId;
            if ('ResolutionNote' in patch) d.resolutionNote = patch.ResolutionNote;
            return 1;
        }),
        refreshClaim: jest.fn(async () => { d.claimedAt = new Date(); return 1; }),
        copyFailure: jest.fn().mockResolvedValue(undefined),
        startSmtp: jest.fn(async () => { d.smtpStartedAt = new Date(); return 1; }),
        signatures: jest.fn(async () => [{ sourceType: 'LETTER', sourceId: 'doc', signedId: 'signed', signedName: 'Pismo_pdp.pdf', isNew: 0 }]),
        outcome: jest.fn(), history: jest.fn().mockResolvedValue([]), evidence: jest.fn().mockResolvedValue(undefined),
    };
    service = new DeliveryController(repo);
    jest.spyOn(service as any, 'access').mockImplementation(async () => ({ ...ctx }));
    jest.spyOn(service as any, 'inFolder').mockResolvedValue(true);
    jest.spyOn(service as any, 'current').mockResolvedValue(undefined);
    jest.spyOn(service, 'copyRetries').mockResolvedValue();
    smtp.mockResolvedValue(accepted);
};
beforeEach(setup);
afterEach(() => {
    jest.restoreAllMocks(); jest.clearAllMocks();
    delete process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST;
    delete process.env.MAIL_DISPATCH_MAILBOX_IDS;
});

test('K6: druga wysyłka czeka na APPEND w innym kontrolerze najwyżej do limitu zadania', async () => {
    jest.useFakeTimers();
    let release!: () => void;
    const append = new Promise<void>(resolve => { release = resolve; });
    const first = new DeliveryController(repo);
    jest.spyOn(first as any, 'access').mockResolvedValue(ctx);
    jest.spyOn(first as any, 'current').mockResolvedValue(undefined);
    jest.spyOn(first, 'copyRetries').mockReturnValue(append);
    const second = { ...d, id: 10, messageId: '<second@test.pl>' };
    const one = first.deliver({ ...d }, actor, ctx);
    const two = service.deliver({ ...second }, actor, ctx);
    try {
        await jest.advanceTimersByTimeAsync(0);
        expect(first.copyRetries).toHaveBeenCalledTimes(1);
        d = second;
        await jest.advanceTimersByTimeAsync(9 * 60_000);
        expect(await service.details(actor, 10)).toMatchObject({ state: 'SENDING' });
        expect(repo.raw).toHaveBeenCalledTimes(1);
        expect(smtp).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(repo.copyFailure).toHaveBeenCalledWith(expect.objectContaining({ id: 9 }), false);
        expect(smtp).toHaveBeenCalledTimes(2);
    } finally {
        release();
        jest.useRealTimers();
        await Promise.all([one, two]);
    }
    expect(repo.raw).toHaveBeenCalledTimes(2);
    expect(smtp).toHaveBeenCalledTimes(2);
    expect(service.copyRetries).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('SENT');
});

test('K6: po 10 minutach przygotowania wraca do szkicu, spóźniony plik nie uruchamia SMTP', async () => {
    jest.useFakeTimers();
    try {
        let release!: () => void;
        const content = jest.spyOn(service as any, 'content').mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
        const done = service.deliver({ ...d, rawSha256: null }, actor, ctx);
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        await done;
        expect(content.mock.calls[0][2]).toMatchObject({ aborted: true });
        expect(d.state).toBe('DRAFT');
        expect(repo.attempt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ Outcome: 'PRE_FAILURE' }), {});
        release();
        await jest.advanceTimersByTimeAsync(0);
        expect(repo.startSmtp).not.toHaveBeenCalled();
        expect(smtp).not.toHaveBeenCalled();
        expect(repo.change).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
});

test('K6: po limicie SMTP rozstrzyga przegląd, spóźnione 250 trafia tylko do historii', async () => {
    jest.useFakeTimers();
    try {
        let release!: (value: typeof accepted) => void;
        smtp.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
        const done = service.deliver({ ...d }, actor, ctx);
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        await done;
        expect(repo.change).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(6 * 60_000);
        expect(await service.details(actor, 9)).toMatchObject({ state: 'TO_CLARIFY', clarifyReason: 'UNKNOWN' });
        release(accepted);
        await jest.advanceTimersByTimeAsync(0);
        expect(repo.attempt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ Outcome: 'ACCEPTED' }));
        expect(repo.change).toHaveBeenCalledTimes(1);
        expect(mark).not.toHaveBeenCalled();
        expect(service.copyRetries).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
});

test('K6: po godzinie w kolejce ustają odnowienia i przeterminowana wysyłka nie rusza', async () => {
    jest.useFakeTimers();
    try {
        const retry = new DeliveryController(repo);
        jest.spyOn(retry as any, 'copyNow').mockReturnValue(new Promise(() => {}));
        const copies = Array.from({ length: 7 }, () => retry.copyRetries({ ...d, id: 10 }, actor));
        const done = service.deliver({ ...d }, actor, ctx);
        await jest.advanceTimersByTimeAsync(55 * 60_000);
        expect(repo.refreshClaim).toHaveBeenCalledTimes(11);
        await jest.advanceTimersByTimeAsync(15 * 60_000);
        await Promise.all([...copies, done]);
        expect(repo.refreshClaim).toHaveBeenCalledTimes(11);
        expect(d.state).toBe('DRAFT');
        expect(smtp).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
});

test('K6: awaria zadania nie blokuje kolejki, utracona próba nie składa wiadomości', async () => {
    repo.refreshClaim.mockRejectedValueOnce(new Error('DB')).mockResolvedValueOnce(0);
    const send = () => service.deliver({ ...d }, actor, ctx);
    const results = await Promise.allSettled([send(), send(), send()]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(repo.raw).toHaveBeenCalledTimes(1);
    expect(smtp).toHaveBeenCalledTimes(1);
});

test('K5: zapis, SHA-256, SMTP i kopia używają tych samych bajtów MIME z CRLF', async () => {
    const message = {
        ...d, rawSha256: null, dateHeader: new Date(), footer: makeProjectFooter({ name: 'Łukasz', phone: '600881774' }, box.address),
        bodyText: 'Dzień dobry,\r\nprzesyłam pismo.\nPozdrawiam\rŁukasz',
    };
    jest.spyOn(service as any, 'content').mockResolvedValue({
        filename: 'pismo.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7\n%%EOF'),
    });
    repo.storeRaw = jest.fn().mockResolvedValue(1);
    await service.deliver(message, actor, ctx);

    const [, , mime, hash] = repo.storeRaw.mock.calls[0];
    const bytes = mime.toString('latin1');
    expect(bytes.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(bytes.endsWith('\r\n')).toBe(true);
    expect(hash).toBe(createHash('sha256').update(mime).digest('hex'));
    expect(message).toMatchObject({ rawSha256: hash, rawSize: mime.length });
    expect(smtp).toHaveBeenCalledWith(box, message, mime);
    expect(service.copyRetries).toHaveBeenCalledWith(message, actor, mime, expect.objectContaining({ stage: 'COPY' }));
});
test('bramka SMTP: stary proces po cofnięciu, zero wysyłek', async () => {
    repo.startSmtp.mockResolvedValue(0);
    await service.deliver({ ...d }, actor, ctx);
    expect(repo.startSmtp).toHaveBeenCalled();
    expect(smtp).not.toHaveBeenCalled();
});
test.each(['SENDING', 'TO_CLARIFY'])('ochrona pisma %s przed edycją, podpisem i usunięciem', async state => {
    (LetterDispatchRepository.dispatchState as jest.Mock).mockResolvedValue(state);
    const change = jest.fn();
    await expect(withMutableLetter(7, change)).rejects.toMatchObject({ status: 409 });
    expect(change).not.toHaveBeenCalled();
});
test('250 i utrata potwierdzenia COMMIT, jedno SENT i jedna odpowiedź', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    let commits = 0;
    (ToolsDb.transaction as jest.Mock).mockImplementation(async (fn: any) => {
        const result = await fn({});
        if (++commits === 2) throw new Error('utracono COMMIT');
        return result;
    });
    try {
        const done = service.deliver({ ...d }, actor, ctx);
        await jest.runAllTimersAsync();
        await done;
        expect(mark).toHaveBeenCalledTimes(1);
        expect(mark.mock.calls[0][5]).not.toMatch(/250|a@test/);
        expect(reply).toHaveBeenCalledWith({}, 8, '42');
        expect(repo.change.mock.calls[0][3]).not.toHaveProperty('ResolutionNote');
        expect(repo.change.mock.calls[0][3]).not.toHaveProperty('RepliesToLetterId');
        expect(d.state).toBe('SENT');
        expect(service.copyRetries).toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
});
test.each([undefined, { ...incoming, isOur: true }, { ...incoming, number: '43' }, { ...incoming, lastUpdated: new Date(1) }])(
    '250 po zmianie źródła (%j): zapisuje wysyłkę i ostrzeżenie bez zmiany źródła', async changed => {
        smtp.mockImplementation(async () => {
            repo.letter.mockImplementation(async (id: number) => id === 8 ? changed : { isOur: true, number: '42' });
            return accepted;
        });
        await service.deliver({ ...d }, actor, ctx);
        expect(d.state).toBe('SENT');
        expect(mark).toHaveBeenCalledTimes(1);
        expect(mark.mock.calls[0][1]).toBe(7);
        expect(reply).not.toHaveBeenCalled();
        expect(repo.attempt).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }),
            { ResolutionNote: expect.stringContaining('Pismo źródłowe') }, {});
        if (!changed || changed.isOur) expect(repo.change.mock.calls[0][3]).toMatchObject({ RepliesToLetterId: null });
        else expect(repo.change.mock.calls[0][3]).not.toHaveProperty('RepliesToLetterId');
        expect(service.copyRetries).toHaveBeenCalledTimes(1);
    });

describe('dostęp po przepięciu pisma źródłowego', () => {
    const confirm = { action: 'CONFIRM_SENT', basis: 'telefon', sentAt: '2026-01-03T23:10:00Z', version: 1 };
    beforeEach(() => {
        service = new DeliveryController(repo);
        d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN'; d.copyState = 'OK';
        d.attachments = [];
    });
    const moveSource = () => repo.letter.mockImplementation(async (id: number) =>
        id === 8 ? undefined : { isOur: true, number: '42' });

    test('potwierdzenie zachowuje podstawę i ostrzeżenie bez oznaczania źródła', async () => {
        moveSource();
        await expect(service.details(actor, 9)).resolves.toMatchObject({ repliesToLetter: null });
        await expect(service.resolve(actor, 9, confirm)).resolves.toMatchObject({ state: 'SENT' });
        expect(mark).toHaveBeenCalledTimes(1);
        expect(reply).not.toHaveBeenCalled();
        expect(repo.attempt.mock.calls[0][1].ResolutionNote).toMatch(/telefon\nPismo źródłowe/);
    });
    test('dostępne źródło jest widoczne i otrzymuje numer odpowiedzi', async () => {
        await expect(service.details(actor, 9)).resolves.toMatchObject({ repliesToLetter: { number: '42' } });
        await service.resolve(actor, 9, confirm);
        expect(reply).toHaveBeenCalledWith({}, 8, '42');
        expect(repo.attempt.mock.calls[0][1].ResolutionNote).toBe('telefon');
    });
    test('zakres projektu nadal chroni pismo wychodzące, niedostępne źródło jest ukryte', async () => {
        const scoped = { ...actor, scope: { projectOurIds: ['P'] } };
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async (_, __, [id]) =>
            [{ ProjectOurId: id === 7 ? 'P' : 'Q' }]);
        await expect(service.details(scoped, 9)).resolves.toMatchObject({ repliesToLetter: null });
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockResolvedValue([]);
        await expect(service.details(scoped, 9)).rejects.toMatchObject({ status: 404 });
    });
    test('szkic wymaga źródła, ale powrót z rozstrzygnięcia odłącza niedostępne powiązanie', async () => {
        moveSource();
        d.state = 'DRAFT';
        await expect(service.get(actor, 9)).rejects.toMatchObject({ status: 404 });
        d.state = 'TO_CLARIFY'; d.clarifyReason = 'REJECTED';
        await expect(service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', version: 1 }))
            .resolves.toMatchObject({ state: 'DRAFT', repliesToLetterId: null });
    });
    test('przegląd zawieszonej wysyłki przechodzi do wyjaśnienia', async () => {
        moveSource();
        d.state = 'SENDING'; d.clarifyReason = null; d.copyState = 'NONE';
        d.smtpStartedAt = new Date(Date.now() - 16 * 60_000);
        await expect(service.details(actor, 9)).resolves.toMatchObject({ state: 'TO_CLARIFY', clarifyReason: 'UNKNOWN' });
        expect(smtp).not.toHaveBeenCalled();
    });
    test.each(['PENDING', 'FAILED'] as const)('wysłane z kopią %s pozostaje na liście i w podglądzie', async copy => {
        moveSource();
        d.state = 'SENT'; d.copyState = copy;
        await expect(service.list(actor, {})).resolves.toMatchObject([{ id: 9 }]);
        await expect(service.details(actor, 9)).resolves.toMatchObject({ repliesToLetter: null });
    });
});

test('baza niedostępna po 250, dowód i kopia mimo awarii zapisu pisma', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    repo.change.mockRejectedValue(new Error('DB'));
    try {
        const done = service.deliver({ ...d }, actor, ctx);
        await jest.runAllTimersAsync();
        await done;
        expect(repo.change).toHaveBeenCalledTimes(4);
        expect(d.state).toBe('SENDING');
        expect(repo.evidence).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ SmtpResponse: '250 OK', CopyState: 'PENDING' }));
        expect(service.copyRetries).toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
});
test.each(['PARTIAL', 'REJECTED', 'UNKNOWN'])('wynik %s nie zamyka żadnego pisma', async result => {
    smtp.mockResolvedValue({ ...accepted, result });
    await service.deliver({ ...d }, actor, ctx);
    expect(d).toMatchObject({ state: 'TO_CLARIFY', clarifyReason: result });
    expect(mark).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(service.copyRetries).toHaveBeenCalledTimes(result === 'PARTIAL' ? 1 : 0);
});
test('przegląd nie zawiesza świeżego SMTP po długim przygotowaniu, po limicie oznacza UNKNOWN', async () => {
    d.claimedAt = new Date(Date.now() - 20 * 60_000);
    d.smtpStartedAt = new Date();
    expect((await service.details(actor, 9)).state).toBe('SENDING');
    expect(repo.change).not.toHaveBeenCalled();
    d.smtpStartedAt = new Date(Date.now() - 16 * 60_000);
    expect(await service.details(actor, 9)).toMatchObject({ state: 'TO_CLARIFY', clarifyReason: 'UNKNOWN' });
    expect(smtp).not.toHaveBeenCalled();
});
test('późne 250 po zawieszeniu, po ręcznym rozstrzygnięciu tylko historia', async () => {
    const original = { ...d };
    smtp.mockImplementation(async () => {
        d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN';
        return accepted;
    });
    await service.deliver(original, actor, ctx);
    expect(mark).toHaveBeenCalledTimes(1);
    smtp.mockImplementation(async () => { d.state = 'SENT'; return accepted; });
    await service.deliver(original, actor, ctx);
    expect(mark).toHaveBeenCalledTimes(1);
});
test('dwa przejęcia tej samej wersji, jeden pracownik w tle', async () => {
    const work: (() => void)[] = [];
    jest.spyOn(global, 'setImmediate').mockImplementation(((f: () => void) => work.push(f)) as any);
    d.state = 'DRAFT'; d.attempt = 0;
    jest.spyOn(service as any, 'load').mockImplementation(async () => ({ d: { ...d }, ctx: { box, letter: { folder: 'folder' } }, signatures: await repo.signatures() }));
    const requests = await Promise.allSettled([service.send(actor, 9, { version: 1 }), service.send(actor, 9, { version: 1 })]);
    expect(requests.map(r => r.status === 'fulfilled' ? r.value.state : r.reason.status).sort()).toEqual([409, 'SENDING']);
    expect(work).toHaveLength(1);
    const deliver = jest.spyOn(service, 'deliver');
    work[0]();
    await deliver.mock.results[0].value;
    expect(smtp).toHaveBeenCalledTimes(1);
});
test('przed przejęciem: odmowa adresata, pliku i niezatwierdzonego pisma', async () => {
    d.state = 'DRAFT';
    jest.spyOn(service as any, 'load').mockResolvedValue({ d, ctx: { box, letter: { folder: 'folder' } }, signatures: await repo.signatures() });
    delete process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST;
    await expect(service.send(actor, 9, { version: 1 })).rejects.toMatchObject({ status: 400 });
    process.env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = '.*';
    (service as any).current.mockRejectedValueOnce({ status: 409 });
    await expect(service.send(actor, 9, { version: 1 })).rejects.toMatchObject({ status: 409 });
    approval = 'Do poprawy';
    await expect(service.send(actor, 9, { version: 1 })).rejects.toMatchObject({ status: 409 });
    expect(repo.beginAttempt).not.toHaveBeenCalled();
});
test.each([['NO_SIGNATURE', []], ['NOT_ATTACHED', [{ sourceType: 'LETTER', sourceId: 'doc', signedId: 'inny', signedName: 'Inny_pdp.pdf', isNew: 0 }]]] as const)(
    '%s: wysyłka wymaga potwierdzenia tego ostrzeżenia i zapisuje, kto je dał', async (reason, signatures) => {
    d.state = 'DRAFT'; d.attempt = 0; d.repliesToLetterId = null;
    d.attachments = [{ kind: 'DRIVE', gdFileId: 'skan', name: 'Skan.pdf' }] as any;
    repo.signatures.mockResolvedValue(signatures);
    const other = reason === 'NO_SIGNATURE' ? 'NOT_ATTACHED' : 'NO_SIGNATURE';
    for (const unsignedConfirmed of [undefined, true, other])
        await expect(service.send(actor, 9, { version: 1, unsignedConfirmed })).rejects.toMatchObject({ status: 409 });
    expect(repo.beginAttempt).not.toHaveBeenCalled();
    expect(await service.get(actor, 9)).toMatchObject({ unsigned: reason });
    jest.spyOn(service, 'deliver').mockResolvedValue(undefined as any);
    await service.send({ user: { enviId: 3, userName: 'Jan Testowy' } } as any, 9, { version: 1, unsignedConfirmed: reason });
    expect(repo.beginAttempt).toHaveBeenCalledWith({}, expect.objectContaining({ claimedBy: 3 }), false, expect.stringMatching(/Potwierdzono wysyłkę bez .*: Jan Testowy\.$/));
    expect(d.resolutionNote).toContain('Jan Testowy');
});
test('brak dostępu i skrzynka poza pilotażem dają 404', async () => {
    const real = new DeliveryController(repo);
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '2';
    await expect(real.get(actor, 9)).rejects.toMatchObject({ status: 404 });
    process.env.MAIL_DISPATCH_MAILBOX_IDS = '1';
    (MailboxController.readableMailboxIds as jest.Mock).mockResolvedValue([]);
    await expect(real.list(actor, { letterId: 7 })).resolves.toEqual([]);
    await expect(real.get(actor, 9)).rejects.toMatchObject({ status: 404 });
});
test('za duży raw odrzucony przed bramką', async () => {
    const large = Buffer.alloc(MAX_RAW + 1);
    repo.raw.mockResolvedValue(large);
    d.rawSha256 = sha256(large);
    await service.deliver({ ...d }, actor, ctx);
    expect(d.state).toBe('DRAFT');
    expect(smtp).not.toHaveBeenCalled();
});
test('UNKNOWN: potwierdzenie wymaga daty i podstawy, RESEND zgody', async () => {
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN'; d.smtpStartedAt = new Date(); d.copyState = 'OK';
    for (const action of ['RESEND', 'CONFIRM_SENT'])
        await expect(service.resolve(actor, 9, { action, version: 1 })).rejects.toMatchObject({ status: action === 'RESEND' ? 409 : 400 });
    await service.resolve(actor, 9, { action: 'CONFIRM_SENT', basis: 'telefon', sentAt: '2026-01-03T23:10:00Z', version: 1 });
    expect(mark.mock.calls[0][3]).toBe('2026-01-04');
    expect(d.state).toBe('SENT');
    expect(smtp).not.toHaveBeenCalled();
});

describe.each(['PARTIAL', 'UNKNOWN'] as const)('częściowe przyjęcie, powód %s', reason => {
    const proof = { Outcome: 'PARTIAL', AcceptedRecipients: '["a@test.pl"]', RejectedRecipients: '["b@test.pl"]' };
    beforeEach(() => {
        d.state = 'TO_CLARIFY'; d.clarifyReason = reason; d.smtpStartedAt = new Date();
        repo.outcome.mockResolvedValue(proof);
    });
    test('tylko świadome potwierdzenie zamyka pismo, zachowuje dowód i odblokowuje edycję', async () => {
        const confirm = { action: 'CONFIRM_SENT', sentAt: '2026-01-03T23:10:00Z', version: 1 };
        await expect(service.resolve(actor, 9, { ...confirm, basis: ' ' })).rejects.toMatchObject({ status: 400 });
        await expect(service.resolve(actor, 9, { action: 'RESEND', acceptDuplicateRisk: true, version: 1 })).rejects.toMatchObject({ status: 409 });
        d.copyState = 'OK';
        await service.resolve(actor, 9, { ...confirm, basis: 'telefon' });
        expect(d.state).toBe('SENT');
        expect(mark).toHaveBeenCalledTimes(1);
        expect(repo.attempt.mock.calls[0][1]).toEqual({ ResolvedBy: 3, Resolution: 'CONFIRM_SENT', ResolutionNote: 'telefon', ResolvedAt: expect.any(Date) });
        (LetterDispatchRepository.dispatchState as jest.Mock).mockResolvedValue(d.state);
        await expect(withMutableLetter(7, async () => true)).resolves.toBe(true);
        expect(smtp).not.toHaveBeenCalled();
    });
    test('kopia w toku blokuje powrót także wtedy, gdy jej stan zmienił się tuż przed blokadą wiersza', async () => {
        repo.find.mockResolvedValueOnce([{ ...d }]);
        d.copyState = 'PENDING';
        await expect(service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', version: 1 }))
            .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/kopi.*Wysłanych/) });
        expect(repo.change).not.toHaveBeenCalled();
        expect(repo.attempt).not.toHaveBeenCalled();
        expect(smtp).not.toHaveBeenCalled();
    });
    test.each(['OK', 'FAILED'] as const)('po wyniku kopii %s powrót nie wysyła ponownie i nie przenosi kopii', async copy => {
        d.copyState = copy;
        await expect(service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', version: 1 })).rejects.toMatchObject({ status: 409 });
        expect(repo.attempt).not.toHaveBeenCalled();
        await service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', version: 1, confirmPossibleDuplicate: true });
        expect(d).toMatchObject({ state: 'DRAFT', attempt: 2 });
        expect(repo.change.mock.calls[0][3]).toMatchObject({ MessageId: null, RawSha256: null, CopyState: 'NONE', IncomingMailId: null });
        expect(repo.attempt.mock.calls[0][1]).toEqual({ ResolvedBy: 3, Resolution: 'BACK_TO_DRAFT',
            ResolutionNote: 'Pismo źródłowe nr 42 (Id 8).\nPotwierdzono ryzyko ponownej wysyłki.', ResolvedAt: expect.any(Date) });
        expect(mark).not.toHaveBeenCalled();
        expect(smtp).not.toHaveBeenCalled();
    });
});

test('limit w przerwie przed ponowieniem nie nalicza drugiej awarii kopii', async () => {
    jest.useFakeTimers();
    try {
        d.copyState = 'PENDING';
        const retry = new DeliveryController(repo);
        jest.spyOn(retry as any, 'access').mockResolvedValue(ctx);
        const copy = jest.spyOn(retry as any, 'copyOnce').mockImplementation(() =>
            new Promise((_, reject) => setTimeout(() => reject(new Error('IMAP')), 599_000)));
        const done = retry.copyRetries(d, actor);
        await jest.advanceTimersByTimeAsync(610_000);
        await done;
        expect(copy).toHaveBeenCalledTimes(1);
        expect(repo.copyFailure).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
});
test('po restarcie, przepięciu źródła i podmianie PDF ponowienie kopii nie pobiera pliku z Dysku', async () => {
    const { default: Appender, CopyMismatch } = await import('../ImapSentAppender');
    const { default: Store } = await import('../../incomingMails/MailboxMessageRepository');
    const retry = new DeliveryController(repo);
    repo.letter.mockImplementation(async (id: number) => id === 8 ? undefined : { isOur: true, number: '42' });
    const ensure = jest.fn().mockRejectedValue(new CopyMismatch());
    const reader = { sentFolderPath: async () => 'Sent', openReadOnly: async () => ({ uidValidity: '1' }), logout: jest.fn() };
    (Appender.connect as jest.Mock).mockResolvedValue({ reader, ensure });
    jest.spyOn(Store.prototype, 'tryLock').mockResolvedValue({ conn: {} as any, release: jest.fn() });
    const content = jest.spyOn(retry as any, 'content');
    repo.copyFailure = jest.fn().mockResolvedValue(undefined);
    d.smtpStartedAt = new Date();
    d.state = 'SENT';
    d.copyState = 'PENDING';
    await retry.copyRetries(d, actor);
    expect(ensure).toHaveBeenCalledWith('Sent', d.messageId, d.rawSha256, raw, expect.objectContaining({ aborted: false }));
    expect(repo.copyFailure).toHaveBeenCalledWith(d, true);
    expect(content).not.toHaveBeenCalled();
    expect(smtp).not.toHaveBeenCalled();
});
test('BACK_TO_DRAFT po częściowej wysyłce zachowuje numer i Id źródła utraconego po przejęciu', async () => {
    d.state = 'DRAFT'; d.attempt = 0;
    await (service as any).claim({ ...d }, actor, { box, letter: { folder: 'folder' } }, null);
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'PARTIAL'; d.copyState = 'FAILED';
    (service as any).access.mockResolvedValue({ box });
    repo.history.mockImplementation(async () => [{ resolutionNote: repo.attempt.mock.calls[0][1].ResolutionNote }]);
    const response = await service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', confirmPossibleDuplicate: true, version: d.version });
    expect(JSON.stringify(response)).not.toContain('Pismo źródłowe nr 42 (Id 8).');
    expect(response.attempts[0].resolutionNote).toContain('Potwierdzono ryzyko');
    expect(d.resolutionNote).toContain('Pismo źródłowe nr 42 (Id 8).');
    expect(d).toMatchObject({ state: 'DRAFT', repliesToLetterId: null });
    expect(repo.attempt.mock.calls[0][1]).toMatchObject({
        Resolution: 'BACK_TO_DRAFT', ResolutionNote: expect.stringContaining('Pismo źródłowe nr 42 (Id 8).'),
    });
    expect(smtp).not.toHaveBeenCalled();
});
test('RESEND nie wysyła samoczynnie i wyklucza spóźnione 250 poprzedniej próby', async () => {
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN'; d.smtpStartedAt = new Date();
    const previous = { ...d };
    await service.resolve(actor, 9, { action: 'RESEND', acceptDuplicateRisk: true, version: 1 });
    expect(d.state).toBe('DRAFT');
    expect(smtp).not.toHaveBeenCalled();
    await (service as any).finish(previous, ctx, 'ACCEPTED', {});
    expect(mark).not.toHaveBeenCalled();
    expect(d.attempt).toBe(2);
});
test('dwie osoby rozstrzygają UNKNOWN, jedna wygrywa', async () => {
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN'; d.smtpStartedAt = new Date();
    const resolve = () => service.resolve(actor, 9, { action: 'CONFIRM_SENT', basis: 'telefon', sentAt: '2026-01-03T23:10:00Z', version: 1 });
    const results = await Promise.allSettled([resolve(), resolve()]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(mark).toHaveBeenCalledTimes(1);
});

test.each(['SENT','SENDING','TO_CLARIFY'] as const)('odmowa każdej edycji w stanie %s', async state => {
    d.state = state;
    for (const patch of [{ subject: 'x' }, { bodyText: 'x' }, { to: [] }, { cc: [] }, { selection: [] }, { letterId: null }])
        await expect(service.save(actor, 9, { version: 1, ...patch })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('szkicu') });
});

test('szkic można edytować', async () => {
    d.state = 'DRAFT';
    repo.updateDraft = jest.fn(async edited => { d = { ...edited, version: 2 }; return 1; });
    await service.save(actor, 9, { version: 1, subject: 'Nowy' });
    expect(repo.updateDraft.mock.calls[0][0].subject).toBe('Nowy');
});

test('podsumowanie pisma zawiera adresatów i datę oraz stare pola', async () => {
    d.sentAt = new Date();
    d.state = 'SENT';
    expect(await service.list(actor, { letterId: 7 })).toEqual([{
        id: 9, kind: d.kind, mailboxId: 1, letterId: 7, subject: 'Test', state: 'SENT', version: 1,
        copyState: 'NONE', clarifyReason: d.clarifyReason, sourceMailId: d.sourceMailId, sentAt: d.sentAt, to: d.to, cc: d.cc,
    }]);
});

test('RESEND wymaga zgody logicznej i zapisuje rozstrzygnięcie bez wysyłki', async () => {
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'UNKNOWN'; d.smtpStartedAt = new Date();
    const decide = (confirmPossibleDuplicate: unknown) =>
        service.resolve(actor, 9, { action: 'RESEND', version: 1, confirmPossibleDuplicate });
    await expect(decide('true')).rejects.toMatchObject({ status: 409 });
    expect(repo.change).not.toHaveBeenCalled();
    await decide(true);
    expect(repo.attempt.mock.calls[0][1]).toMatchObject({ Resolution: 'RESEND', ResolvedBy: 3,
        ResolutionNote: expect.stringContaining('ryzyko'), ResolvedAt: expect.any(Date) });
    expect(d.state).toBe('DRAFT');
    expect(smtp).not.toHaveBeenCalled();
});

test('brak historii przerywa transakcję rozstrzygnięcia po zmianie stanu', async () => {
    const Repository = (await import('../MailDispatchRepository')).default;
    d.state = 'TO_CLARIFY'; d.clarifyReason = 'PARTIAL'; d.copyState = 'OK';
    repo.attempt = Repository.prototype.attempt;
    const query = jest.fn().mockResolvedValue([{ affectedRows: 0 }]);
    const before = d;
    (ToolsDb.transaction as jest.Mock).mockImplementation(async fn => {
        try { return await fn({ query }); }
        catch (error) { d = before; throw error; }
    });
    await expect(service.resolve(actor, 9, { action: 'BACK_TO_DRAFT', version: 1, confirmPossibleDuplicate: true }))
        .rejects.toThrow('historii');
    expect(repo.change).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('TO_CLARIFY');
});

test('przejęcie do wysyłki pomiędzy odczytem i zapisem edycji blokuje zapis', async () => {
    d.state = 'DRAFT'; d.attempt = 0;
    repo.updateDraft = jest.fn(async (edited: Dispatch) => {
        await (service as any).claim({ ...d }, actor, { box, letter: { folder: 'folder' } }, null);
        return d.version === edited.version && d.state === 'DRAFT' ? 1 : 0;
    });
    await expect(service.save(actor, 9, { version: 1, subject: 'Nowy' })).rejects.toMatchObject({ status: 409 });
    expect(d).toMatchObject({ state: 'SENDING', subject: 'Test' });
    expect(repo.beginAttempt).toHaveBeenCalledTimes(1);
});

test('bez letterId pozostaje dokładny zestaw pól podsumowania', async () => {
    expect(await service.list(actor, {})).toStrictEqual([{
        id: 9, kind: d.kind, mailboxId: 1, letterId: 7, subject: 'Test', state: 'SENDING', version: 1,
        copyState: 'NONE', clarifyReason: d.clarifyReason, sourceMailId: d.sourceMailId,
    }]);
});

test('po awarii historii PARTIAL zapisuje ten sam wynik w transakcji kończącej', async () => {
    smtp.mockResolvedValue({ ...accepted, result: 'PARTIAL', rejected: ['b@test.pl'] });
    repo.attempt.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('DB'));
    await service.deliver({ ...d }, actor, ctx);
    expect(d.clarifyReason).toBe('PARTIAL');
    const [, history] = repo.attempt.mock.calls[1];
    expect(history).toMatchObject({ Outcome: 'PARTIAL', FinishedAt: expect.any(Date),
        AcceptedRecipients: '["a@test.pl"]', RejectedRecipients: '["b@test.pl"]' });
    expect(repo.attempt.mock.calls[2]).toEqual([expect.objectContaining({ id: 9, attempt: 1 }), history, repo.change.mock.calls[0][0]]);
});

test('samo DW nie wystarcza do wysłania szkicu odpowiedzi', async () => {
    d.state = 'DRAFT';
    d.cc = d.to;
    d.to = [];
    jest.spyOn(service as any, 'load').mockResolvedValue({ d, ctx });
    await expect(service.send(actor, 9, { version: 1 })).rejects.toMatchObject({ status: 400 });
    expect(repo.beginAttempt).not.toHaveBeenCalled();
    expect(smtp).not.toHaveBeenCalled();
});

test('robocza wysyłka ze wskazaniem pisma nie zmienia jego statusu ani odpowiedzi', async () => {
    Object.assign(d, { letterId: null, repliesToLetterId: null, regardingLetterId: 7, kind: 'NEW' });
    approval = 'W przygotowaniu';
    await service.deliver({ ...d }, actor, ctx);
    expect(d.state).toBe('SENT');
    expect(mark).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
});

test('P2.2 zajęta koperta blokuje przejęcie', async () => {
    d.state = 'DRAFT';
    const letter = { isOur: true, status: approval, incomingMailId: 71, number: '42' };
    (service as any).access.mockResolvedValueOnce({ ...ctx, letter });
    await expect((service as any).claim(d, actor, { ...ctx, letter })).rejects.toMatchObject({ status: 409 });
    expect(repo.beginAttempt).not.toHaveBeenCalled();
});

test.each([['claim', 'NEW'], ['smtp', 'NEW'], ['claim', 'REPLY'], ['smtp', 'REPLY']])(
    'W9: utrata projektu przed %s przy zachowanej skrzynce (%s)', async (stage, kind) => {
        const scoped = { ...actor, scope: { projectOurIds: ['P'] } };
        let allowed = true;
        (service as any).access.mockRestore();
        jest.spyOn(require('../../../sbAccess/SbAccessRepository').default.prototype, 'getPersonAccount')
            .mockResolvedValue({ isActive: true, systemRoleName: 'ENVI_COOPERATOR' });
        (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async () => allowed ? [{ ProjectOurId: 'P' }] : []);
        repo.folders = jest.fn(async (_box, a) => a.scope.projectOurIds.includes('P') ? { caseFolder: 'CASE' } : undefined);
        repo.missingLinks = jest.fn().mockResolvedValue({});
        repo.locations = jest.fn().mockResolvedValue([{ sourceMailId: 12, mailboxId: 1 }]);
        Object.assign(d, { state: 'DRAFT', attempt: 0, letterId: null, repliesToLetterId: null, caseId: 5,
            kind, sourceMailId: kind === 'REPLY' ? 12 : null,
            attachments: [{ kind: 'DRIVE', source: 'CASE' }] });
        jest.spyOn(service as any, 'prepare').mockResolvedValue(raw);
        (service as any).current.mockImplementation(async () => { if (stage === 'claim') allowed = false; });
        const work: (() => void)[] = [];
        jest.spyOn(global, 'setImmediate').mockImplementation(((f: () => void) => work.push(f)) as any);
        const deliver = jest.spyOn(service, 'deliver');
        const result = await service.send(scoped, 9, { version: 1 }).catch(e => e);
        if (work.length) {
            allowed = false;
            work[0]();
            await deliver.mock.results[0].value;
        }
        const connection = (ToolsDb.getQueryCallbackAsync as jest.Mock).mock.calls.at(-1)[1];
        expect(connection).toBeDefined();
        expect(repo.folders.mock.calls.at(-1)[4]).toBe(connection);
        expect(repo.boxes.mock.calls.at(-1)[1]).toBe(connection);
        expect(smtp).not.toHaveBeenCalled();
        expect(repo.startSmtp).not.toHaveBeenCalled();
        expect(d.state).toBe('DRAFT');
        if (stage === 'claim') {
            expect(result.status).toBe(404);
            expect(d.version).toBe(1);
            expect(repo.beginAttempt).not.toHaveBeenCalled();
        } else {
            expect(result.state).toBe('SENDING');
            expect(repo.attempt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ Outcome: 'PRE_FAILURE' }), {});
        }
    });
