import { randomBytes } from 'crypto';
import ToolsDb from '../../tools/ToolsDb';
import { Dispatch } from '../../letters/mailDispatches/dispatchDraft';
import { DispatchError, MAX_RAW } from '../../letters/mailDispatches/dispatchRules';
import { classifySmtpOutcome } from '../../letters/mailDispatches/smtpOutcome';
import { check, reason, Result } from '../mail-dispatch-integration';
import { context, Context, current, Fixtures, letterProof, repo, rows, update } from './fixtures';
import { measure, memory, seen, sync, syncProof } from './evidence';
import { Controller, otherProcess, Probe, worker } from './probe';
import { onlyCc, routerChecks } from './faults';

type Test = (row: Result) => Promise<void>;
type Save = (row: Result) => void;

export async function run(save: Save) {
    try {
        const ctx = await context();
        if (process.send) return await worker(ctx);
        const fixtures = new Fixtures(ctx.actor, 'K5-' + randomBytes(10).toString('hex'));
        try { await scenarios(ctx, fixtures, save); }
        finally {
            try { await fixtures.cleanup(); }
            catch { save({ test: 'DB', mode: 'sprzątanie', status: 'FAIL', error: 'Sprawdź dane przebiegu', run: fixtures.tag }); }
        }
    } finally { await ToolsDb.pool.end(); }
}

async function scenarios(ctx: Context, fixtures: Fixtures, save: Save) {
    async function test(name: string, mode: string, work: Test) {
        const row: Result = { test: name, mode, run: fixtures.tag, status: 'FAIL' };
        const start = Date.now();
        try { await work(row); row.status = 'PASS'; }
        catch (e) {
            row.error = e instanceof DispatchError ? 'PS ' + e.status : reason(e);
        }
        row.ms = Date.now() - start;
        save(row);
    }
    async function single(row: Result, d: Dispatch, action?: (ctl: Controller, probe: Probe) => Promise<void>) {
        const ctl = new Controller(ctx);
        const probe = new Probe([d]);
        try {
            if (action) await action(ctl, probe);
            else row.http = await ctl.start(d);
        } finally {
            try { await ctl.drain(); }
            finally { probe.restore(row); }
        }
        return current(d.id);
    }
    async function success(row: Result, d: Dispatch, parent?: Dispatch) {
        await measure(row, ctx, d, 1, parent);
        check(row.smtp === 1 && row.append === 1 && row.http === 202, 'Wymagane 202, jeden SMTP i jeden APPEND');
        if (d.letterId) row.letter = await letterProof(d, true);
    }
    // Odczyt przed jakąkolwiek wysyłką. Weryfikuje logowanie obydwu kont i obecność danych do I8.
    const before = await seen(ctx);
    await sync(ctx, true);
    let source: Dispatch | undefined;
    await test('I1', 'SMTP + APPEND + synchronizacja obu kont', async row => {
        const draft = await fixtures.draft('I1');
        const d = await single(row, draft, async (ctl, probe) => {
            probe.onAppend = async real => {
                await sync(ctx, false, true); // blokada folderu musi zatrzymać konkurencyjny przebieg
                row.busy = true;
                return real();
            };
            row.http = await ctl.start(draft);
        });
        await success(row, d);
        source = d;
        check(row.busy && row.appendUid === row.sentUid && row.appendValidity === row.sentValidity, 'Brak zgodnego APPENDUID');
        const first = await syncProof(ctx, d);
        const second = await syncProof(ctx, d);
        Object.assign(row, { first, second });
        check(first.outUid === row.sentUid && String(first.outValidity) === row.sentValidity &&
            first.inUid === row.inboxUid && String(first.inValidity) === row.inboxValidity &&
            JSON.stringify(first) === JSON.stringify(second), 'Zmiana po synchronizacji');
    });

    await test('I2', 'dwa procesy PS, jedno zlecenie', async row => {
        const d = await fixtures.draft('I2');
        const ctl = new Controller(ctx);
        const probe = new Probe([d]);
        let local = 0;
        try {
            const child = await otherProcess(d, 'race', () => memory(row, async () => {
                local = await ctl.start(d);
                await ctl.drain();
            }));
            row.worker = child;
            row.http = [local, child.status].sort();
            row.totalSmtp = probe.smtp + child.smtp;
            row.totalAppend = probe.append + child.append;
        } finally { probe.restore(row); }
        const sent = await current(d.id);
        await measure(row, ctx, sent, 1);
        row.letter = await letterProof(sent, true);
        check(String(row.http) === '202,409' && row.totalSmtp === 1 && row.totalAppend === 1 &&
            (await repo.history(d.id)).length === 1, 'Wyścig dwóch procesów');
    });

    for (const lost of [false, true]) {
        await test(lost ? 'I3b' : 'I3', lost ? 'symulacja utraty odpowiedzi APPEND' : 'symulacja awarii APPEND i utraty PDF, restart', async row => {
            const d = await fixtures.draft(lost ? 'lost' : 'recover');
            const pending = await single(row, d, async (ctl, probe) => {
                probe.onAppend = async real => {
                    if (lost && !probe.append) await real();
                    throw new Error();
                };
                row.http = await ctl.start(d);
            });
            if (lost) {
                const [copy] = await rows('SELECT CopyAttempts FROM MailDispatches WHERE Id=?', [d.id]);
                check(copy.CopyAttempts >= 2, 'Brak ponowienia po utracie odpowiedzi');
                await new Controller(ctx).retryTwice(pending);
                await success(row, await current(d.id));
                check(row.appendUid === row.sentUid, 'Odzyskano inne UID');
                return;
            }
            check(pending.copyState === 'PENDING' && pending.state === 'SENT' && pending.messageId &&
                (await repo.raw(pending.messageId)).length === pending.rawSize, 'Brak oczekującej kopii lub raw');
            await update('UPDATE Letters SET GdFolderId=? WHERE Id=? AND Description=?', [fixtures.tag, d.letterId, fixtures.tag]);
            const child = await otherProcess(pending, 'copy');
            row.worker = child;
            const sent = await current(d.id);
            await measure(row, ctx, sent, 1);
            row.letter = await letterProof(sent, true);
            check(row.http === 202 && row.smtp === 1 && !child.smtp && row.append === 0 &&
                child.append === 1 && sent.rawSha256 === pending.rawSha256, 'Ponowienie kopii');
        });
    }

    await test('I4', 'symulacja ETIMEDOUT po prawdziwym 250', async row => {
        const d = await fixtures.draft('I4');
        const sent = await single(row, d, async (ctl, probe) => {
            let accepted = false;
            probe.onSend = async real => {
                accepted = (await real()).result === 'ACCEPTED';
                return classifySmtpOutcome({ code: 'ETIMEDOUT' }, [ctx.recipient.address], [ctx.recipient.address]);
            };
            row.http = await ctl.start(d);
            await ctl.drain();
            const unknown = await current(d.id);
            check(accepted && unknown.state === 'TO_CLARIFY' && unknown.clarifyReason === 'UNKNOWN', 'Oczekiwano UNKNOWN po 250');
            await letterProof(unknown, false);
            await ctl.confirm(unknown);
        });
        await success(row, sent);
    });

    await test('I5', 'symulacja starszego przypięcia PDF', async row => {
        const d = await fixtures.draft('I5');
        const pdf = d.attachments[0];
        check(pdf?.kind === 'DRIVE', 'Brak przypięcia');
        pdf.version = String(BigInt(pdf.version) - BigInt(1));
        await update("UPDATE MailDispatches SET Attachments=? WHERE Id=? AND State='DRAFT'", [JSON.stringify(d.attachments), d.id]);
        const after = await single(row, d);
        await measure(row, ctx, after, 0);
        row.letter = await letterProof(after, false);
        check(row.http === 409 && !row.smtp && !after.attempt && after.state === 'DRAFT', 'Zmiana PDF nie zatrzymała wysyłki');
    });

    await test('I6', 'odpowiedź na kopię I1 w Wysłanych', async row => {
        check(source?.incomingMailId, 'Potrzebna kopia I1');
        const d = await fixtures.draft('I6', 0, source);
        const sent = await single(row, d);
        await success(row, sent, source);
        row.thread = await syncProof(ctx, sent, source);
    });

    await test('I7', 'limit po złożeniu MIME', async row => {
        const d = await fixtures.draft('I7', 37);
        // API zwraca 202. Rzeczywiste 400 z checkSize trafia w tle do PRE_FAILURE.
        const rules: typeof import('../../letters/mailDispatches/dispatchRules') = require('../../letters/mailDispatches/dispatchRules');
        const checkSize = rules.checkSize;
        rules.checkSize = bytes => {
            row.rawBytes = bytes;
            try { checkSize(bytes); }
            catch (e) { if (e instanceof DispatchError) row.sizeStatus = e.status; throw e; }
        };
        let after: Dispatch;
        try { after = await single(row, d); }
        finally { rules.checkSize = checkSize; }
        await measure(row, ctx, after, 0);
        const [attempt] = await rows('SELECT Outcome FROM MailDispatchAttempts WHERE DispatchId=?', [d.id]);
        row.letter = await letterProof(after, false);
        check(row.http === 202 && Number(row.rawBytes) > MAX_RAW && row.sizeStatus === 400 &&
            after.state === 'DRAFT' && attempt?.Outcome === 'PRE_FAILURE' && !row.smtp, 'Brak odmowy po złożeniu');
    });

    await test('I9a', 'symulacja przerwy przed SMTP i wznowienia starej próby', async row => {
        const d = await fixtures.draft('I9a');
        const after = await single(row, d, async (ctl, probe) => {
            const start = ctl.store.startSmtp.bind(ctl.store);
            probe.onSend = async () => { throw new Error(); }; // nawet przy regresji bramki nie wysyłaj
            ctl.store.startSmtp = async (conn, claimed) => {
                const recovered = await ctl.expire(claimed);
                row.recovered = recovered.state;
                row.oldAttempt = claimed.attempt;
                row.newAttempt = recovered.attempt;
                const count = await start(conn, claimed);
                row.oldWrites = count;
                return count;
            };
            row.http = await ctl.start(d);
        });
        await measure(row, ctx, after, 0);
        check(row.http === 202 && row.recovered === 'DRAFT' && after.state === 'DRAFT' && row.oldWrites === 0 &&
            Number(row.newAttempt) > Number(row.oldAttempt) && !row.smtp, 'Stara próba nie została unieważniona');
    });

    await test('I9b', 'symulacja przerwy po SMTP i spóźnionego 250', async row => {
        const d = await fixtures.draft('I9b');
        const sent = await single(row, d, async (ctl, probe) => {
            probe.onSend = async real => {
                const accepted = await real();
                if (accepted.result === 'ACCEPTED') {
                    const recovered = await ctl.expire(d);
                    row.recovered = recovered.clarifyReason;
                    check(recovered.state === 'TO_CLARIFY' && recovered.clarifyReason === 'UNKNOWN', 'Oczekiwano UNKNOWN');
                    await ctl.confirm(recovered);
                    row.manual = true;
                }
                return accepted;
            };
            row.http = await ctl.start(d);
        });
        await success(row, sent);
        const [history] = await rows('SELECT Resolution, Outcome FROM MailDispatchAttempts WHERE DispatchId=?', [d.id]);
        check(row.manual && history.Resolution === 'CONFIRM_SENT' && history.Outcome === 'ACCEPTED', 'Spóźniony wynik zmienił decyzję');
    });

    await test('COMMIT', 'symulacja utraty odpowiedzi po COMMIT', async row => {
        const d = await fixtures.draft('commit');
        const sent = await single(row, d, async ctl => {
            const change = ctl.store.change.bind(ctl.store);
            ctl.store.change = async (c, current, next, fields) => {
                const n = await change(c, current, next, fields);
                if (next.state === 'SENT' && !row.lostCommit) {
                    const commit = c.commit;
                    c.commit = async () => {
                        c.commit = commit;
                        await commit.call(c);
                        row.lostCommit = true;
                        throw new Error();
                    };
                }
                return n;
            };
            row.http = await ctl.start(d);
        });
        await success(row, sent);
        check(row.lostCommit, 'Nie zasymulowano utraty odpowiedzi');
    });

    await test('DW', 'symulacja SMTP na 127.0.0.1, bez APPEND', async row => {
        const d = await fixtures.draft('cc');
        const after = await single(row, d, async (ctl, probe) => {
            probe.onSend = onlyCc;
            ctl.copyRetries = async () => undefined; // tylko lokalne MTA, nie odkładamy sztucznej kopii na serwerze
            row.http = await ctl.start(d);
        });
        await measure(row, ctx, after, 0);
        row.letter = await letterProof(after, false);
        check(row.http === 202 && after.state === 'TO_CLARIFY' && after.clarifyReason === 'PARTIAL' &&
            after.copyState === 'PENDING', 'Wymagany stan PARTIAL');
    });

    await test('ACL', 'router, symulacja sesji i błędu zapisu', async row => {
        const d = await fixtures.draft('access');
        Object.assign(row, await routerChecks(ctx, d));
        await measure(row, ctx, d, 0);
    });

    await test('RSS', 'dwie równoległe wysyłki po 25 MiB', async row => {
        const a = await fixtures.draft('bigA', 25);
        const b = await fixtures.draft('bigB', 25);
        const ctl = new Controller(ctx);
        const probe = new Probe([a, b]);
        try {
            await memory(row, async () => {
                const starts = await Promise.allSettled([ctl.start(a), ctl.start(b)]);
                await ctl.drain();
                check(starts.every(x => x.status === 'fulfilled' && x.value === 202), 'Nie przejęto obu zleceń');
            });
        } finally { probe.restore(row); }
        const copies: Result[] = [];
        row.copies = copies;
        for (const draft of [a, b]) {
            const proof: Result = { test: '25 MiB', mode: 'SMTP', status: 'FAIL' };
            copies.push(proof);
            const d = await current(draft.id);
            await measure(proof, ctx, d, 1);
            proof.letter = await letterProof(d, true);
            proof.status = 'PASS';
        }
        row.sent = row.inbox = 2;
        check(row.smtp === 2 && row.append === 2, 'Wymagane dwa SMTP i dwa APPEND');
    });

    await test('I8', 'flagi INBOX nadawcy przed i po', async row => {
        await sync(ctx, true);
        const after = await seen(ctx);
        row.checked = before.all.length;
        row.seenBefore = before.read.length;
        row.seenAfter = after.read.length;
        check(before.validity === after.validity && before.all.every(uid => after.all.includes(uid) &&
            before.read.includes(uid) === after.read.includes(uid)), 'Zmiana UIDVALIDITY, UID lub flagi Seen');
    });
}
