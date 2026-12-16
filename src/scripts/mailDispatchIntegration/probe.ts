import { fork } from 'child_process';
import { ImapFlow } from 'imapflow';
import { Dispatch } from '../../letters/mailDispatches/dispatchDraft';
import { DispatchError } from '../../letters/mailDispatches/dispatchRules';
import { sha256 } from '../../letters/mailDispatches/dispatchComposer';
import DeliveryController from '../../letters/mailDispatches/DeliveryController';
import MailDispatchRepository from '../../letters/mailDispatches/MailDispatchRepository';
import SmtpDispatchGateway, { finalEnvelope } from '../../letters/mailDispatches/SmtpDispatchGateway';
import { Outcome } from '../../letters/mailDispatches/smtpOutcome';
import { boxId, check, Result, sender, target } from '../mail-dispatch-integration';
import { Context, current, update } from './fixtures';
import { memory } from './evidence';

type Send = typeof SmtpDispatchGateway.send;
type Append = ImapFlow['append'];

/** Każda próba ma własne liczniki. Modyfikacje dotyczą tylko procesu testowego i są cofane po zakończeniu pracy w tle. */
export class Probe {
    smtp = 0;
    append = 0;
    appendUid?: number;
    appendValidity?: string;
    onSend?: (real: () => Promise<Outcome>) => Promise<Outcome>;
    onAppend?: (real: () => ReturnType<Append>) => ReturnType<Append>;
    private originalSend = SmtpDispatchGateway.send;
    private originalAppend = ImapFlow.prototype.append;
    private denied = false;

    constructor(private readonly drafts: Dispatch[]) {
        const probe = this;
        const guarded: Send = async (box, message, raw) => {
            const envelope = finalEnvelope(message);
            const d = message as Dispatch;
            const own = probe.drafts.find(x => x.id === d.id);
            if (!own || d.subject !== own.subject || box.id !== boxId || box.address !== sender ||
                envelope.from !== sender || envelope.to.length !== 1 || envelope.to[0] !== target ||
                d.cc.length || d.to[0].address !== target || sha256(raw) !== d.rawSha256) {
                probe.denied = true;
                throw new Error();
            }
            probe.smtp++;
            const real = () => {
                check(!/-(I5|I7|I9a|cc|access)$/.test(d.subject), 'Scenariusz bez wysyłki');
                return probe.originalSend(box, message, raw);
            };
            return probe.onSend ? probe.onSend(real) : real();
        };
        SmtpDispatchGateway.send = guarded;
        ImapFlow.prototype.append = async function (...args) {
            const real = async () => {
                probe.append++;
                const response = await probe.originalAppend.apply(this, args);
                if (response) {
                    probe.appendUid = response.uid;
                    probe.appendValidity = String(response.uidValidity);
                }
                return response;
            };
            return probe.onAppend ? probe.onAppend(real) : real();
        };
    }

    restore(row: Result) {
        SmtpDispatchGateway.send = this.originalSend;
        ImapFlow.prototype.append = this.originalAppend;
        Object.assign(row, { smtp: this.smtp, append: this.append, appendUid: this.appendUid, appendValidity: this.appendValidity });
        check(!this.denied, 'Blokada końcowej koperty SMTP');
    }
}

export class Controller extends DeliveryController {
    private jobs: Promise<void>[] = [];
    constructor(readonly ctx: Context, readonly store = new MailDispatchRepository()) {
        super(store);
    }
    override deliver(...args: Parameters<DeliveryController['deliver']>) {
        const job = super.deliver(...args);
        this.jobs.push(job);
        return job;
    }
    override copyRetries(...args: Parameters<DeliveryController['copyRetries']>) {
        const job = super.copyRetries(...args);
        this.jobs.push(job);
        return job;
    }
    async drain() {
        // send i resolve uruchamiają zadania przez setImmediate.
        await new Promise<void>(resolve => setImmediate(resolve));
        while (this.jobs.length) {
            const results = await Promise.allSettled(this.jobs.splice(0));
            check(results.every(r => r.status === 'fulfilled'), 'Błąd zadania w tle');
        }
    }
    async start(d: Dispatch) {
        try {
            const result = await this.send(this.ctx.actor, d.id, { version: d.version });
            check(result.state === 'SENDING', 'Brak przejęcia');
            return 202;
        } catch (e) {
            if (e instanceof DispatchError) return e.status;
            throw e;
        }
    }
    async confirm(d: Dispatch) {
        await this.resolve(this.ctx.actor, d.id, { version: d.version, action: 'CONFIRM_SENT',
            basis: 'K5: rzeczywisty wynik 250 przed symulacją utraty odpowiedzi', sentAt: new Date().toISOString() });
    }
    async expire(d: Dispatch) {
        await update(`UPDATE MailDispatches SET ClaimedAt=ClaimedAt-INTERVAL 16 MINUTE,
            SmtpStartedAt=SmtpStartedAt-INTERVAL 16 MINUTE WHERE Id=? AND State='SENDING'`, [d.id]);
        return this.details(this.ctx.actor, d.id);
    }
    async retryTwice(d: Dispatch) {
        // Nie ponawiamy żadnego obcego zlecenia, nawet na skrzynce 9.
        const pending = this.store.pending.bind(this.store);
        this.store.pending = async ids => (await pending(ids)).filter(r => r.id === d.id);
        for (let i = 0; i < 2; i++) await this.retryCopies([boxId], Date.now() + 90000);
    }
}

type Job = { id: number; subject: string; version: number; action: 'race' | 'copy' };
type Report = { status: number; smtp: number; append: number; rssMiB: number };
const receive = () => new Promise<Job>(resolve => process.once('message', resolve));
const send = (data: object | string) => new Promise<void>((resolve, reject) =>
    process.send!(data, (e: Error | null) => e ? reject(e) : resolve()));

export async function worker(ctx: Context) {
    const input = receive();
    await send('ready');
    const job = await input;
    const d = await current(job.id);
    check(d.subject === job.subject && d.version === job.version, 'Nieaktualne zadanie procesu');
    const ctl = new Controller(ctx);
    const probe = new Probe([d]);
    const row: Result = { test: 'worker', mode: job.action, status: 'FAIL' };
    let status = 0;
    try {
        if (job.action === 'race') {
            const go = receive();
            await send('loaded');
            await go;
            await memory(row, async () => {
                status = await ctl.start(d);
                await ctl.drain();
            });
        } else {
            check(job.action === 'copy' && d.copyState === 'PENDING', 'Brak oczekującej kopii');
            await ctl.retryTwice(d);
        }
    } finally { probe.restore(row); }
    await send({ status, smtp: probe.smtp, append: probe.append, rssMiB: row.rssMiB ?? 0 });
}

/** Drugi proces ładuje własne kontrolery i pulę. Start obu send dopiero po odczytaniu tej samej wersji. */
export async function otherProcess(d: Dispatch, action: Job['action'], race?: () => Promise<void>) {
    const child = fork(process.argv[1], process.argv.slice(2), {
        execArgv: process.argv[1].endsWith('.ts') ? ['-r', 'ts-node/register/transpile-only'] : [], silent: true,
    });
    child.stdout?.resume();
    child.stderr?.resume();
    let result: Report | undefined;
    let local: Promise<void> | undefined;
    const timer = setTimeout(() => child.kill(), 300000);
    try {
        const code = await new Promise<number | null>((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', resolve);
            child.on('message', msg => {
                if (msg === 'ready') child.send({ id: d.id, version: d.version, subject: d.subject, action });
                else if (msg === 'loaded' && race) {
                    child.send('go');
                    local = race();
                    void local.catch(() => undefined);
                } else result = msg as Report;
            });
        });
        await local;
        check(code === 0 && result && (!race || local), 'Drugi proces nie zakończył próby');
        return result;
    } finally { clearTimeout(timer); }
}
