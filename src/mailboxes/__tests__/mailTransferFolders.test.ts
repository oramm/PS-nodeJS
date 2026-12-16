import { beforeEach, describe, expect, it, jest } from '@jest/globals';

type Msg = { uid: number; source: Buffer };
const store: Record<string, Record<string, Msg[]>> = {};
const log: string[] = [];

jest.mock('imapflow', () => ({
    ImapFlow: class {
        mailbox: any = false;
        constructor(private options: any) {}
        private get box() { return store[this.options.auth.user]; }
        async connect() { /* logowanie atrapy zawsze się udaje */ }
        async logout() { /* nic */ }
        async list() { return Object.keys(this.box).map(path => ({ path, flags: new Set<string>() })); }
        async mailboxCreate(path: string) { this.box[path] = []; log.push(`create ${path}`); }
        async getMailboxLock(path: string) { this.mailbox = { exists: this.box[path].length, uidValidity: '1', path }; return { release() { /* nic */ } }; }
        async *fetch() { for (const m of this.box[this.mailbox.path]) yield { uid: m.uid, source: m.source }; }
        async fetchOne() { return { flags: new Set<string>(), internalDate: new Date() }; }
        async download(uid: string) { const m = this.box[this.mailbox.path].find(x => x.uid === Number(uid))!; return { content: (async function* () { yield m.source; })() }; }
        async append(path: string, body: Buffer) { log.push(`append ${path}`); this.box[path].push({ uid: this.box[path].length + 1, source: body }); }
    },
}));

import { mailOps } from '../mailTransfer';

const msg = (i: number) => Buffer.from(`Message-ID: <${i}@x>\r\nSubject: s\r\n\r\nciało ${i}`);
const from = { address: 'old', password: 'p' }, to = { address: 'new', password: 'p' };

describe('R5 B2: znany folder źródła nie może zniknąć po cichu (atrapa IMAP)', () => {
    beforeEach(() => {
        log.length = 0;
        store.old = { INBOX: [{ uid: 1, source: msg(1) }], Drafts: [{ uid: 1, source: msg(2) }] };
        store.new = { INBOX: [] };
    });

    it('kopia zgłasza folder zaraz po odczycie, przed dopisaniem jego wiadomości', async () => {
        const seen: string[] = [];
        const result = await mailOps.copyMissing(from, to, undefined, {}, async (path) => { seen.push(path); log.push(`found ${path}`); });
        expect(result.ok).toBe(true);
        expect(seen).toEqual(['INBOX', 'Drafts']);
        expect(log.indexOf('found INBOX')).toBeLessThan(log.indexOf('append INBOX'));
        expect(log.indexOf('found Drafts')).toBeLessThan(log.indexOf('append Drafts'));
    });

    it('kopia: znany folder nieobecny w źródle = niepełny odczyt, nic nie jest dopisywane', async () => {
        delete store.old.Drafts;
        const result = await mailOps.copyMissing(from, to, undefined, { INBOX: '1', Drafts: '1' });
        expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('Znany folder') });
        expect(log).toEqual([]);
    });

    it('kontrola: znany folder nieobecny w źródle = incomplete (UNCLEAR bez ponawiania), a komplet folderów = ok', async () => {
        await mailOps.copyMissing(from, to);
        expect(await mailOps.verifyCopied(from, to, { INBOX: '1', Drafts: '1' })).toEqual({ ok: true });
        delete store.old.Drafts;
        expect(await mailOps.verifyCopied(from, to, { INBOX: '1', Drafts: '1' })).toMatchObject({ ok: false, incomplete: true, detail: expect.stringContaining('Drafts') });
    });
});
