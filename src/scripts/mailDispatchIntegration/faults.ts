import express from 'express';
import net from 'net';
import nodemailer from 'nodemailer';
import { inspect } from 'util';
import denyDestructiveForAgent from '../../setup/Sessions/denyDestructiveForAgent';
import { AGENT_SYSTEM_EMAIL } from '../../setup/Sessions/agentSystemIdentity';
import { Dispatch } from '../../letters/mailDispatches/dispatchDraft';
import MailDispatchRepository from '../../letters/mailDispatches/MailDispatchRepository';
import { classifySmtpOutcome } from '../../letters/mailDispatches/smtpOutcome';
import { check, sender, target } from '../mail-dispatch-integration';
import { Context } from './fixtures';

/** Tylko lokalna makieta MTA. Dwie role w osobnych sesjach z tym samym, jedynym dopuszczonym RCPT.
 * Pierwszy RCPT (Do) dostaje 550, drugi (DW) 250. Do modelu trafiają etykiety ról, nigdy drugi adres. */
export async function onlyCc() {
    let count = 0;
    const server = net.createServer(socket => {
        socket.on('error', () => socket.destroy());
        socket.setTimeout(10000, () => socket.destroy());
        socket.write('220 localhost\r\n');
        let buffer = '';
        let data = false;
        socket.on('data', chunk => {
            buffer += chunk.toString();
            while (buffer.includes('\r\n')) {
                const end = buffer.indexOf('\r\n');
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                if (data && line !== '.') continue;
                if (line === '.') data = false;
                if (line === 'DATA') data = true;
                if (line.startsWith('QUIT')) return socket.end('221 bye\r\n');
                if (line.startsWith('RCPT TO:') && line !== 'RCPT TO:<' + target + '>') return socket.destroy();
                const reject = line.startsWith('RCPT TO:') && ++count === 1;
                socket.write(data ? '354 data\r\n' : reject ? '550 rejected\r\n' : '250 OK\r\n');
            }
        });
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const transport = nodemailer.createTransport({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port,
        secure: false, ignoreTLS: true, connectionTimeout: 5000, socketTimeout: 10000 });
    try {
        const send = () => transport.sendMail({ envelope: { from: sender, to: [target] }, raw: 'Subject: K5\r\n\r\nK5\r\n' });
        const code = await send().then(() => 0, e => e.responseCode);
        const info = await send();
        check(count === 2 && code === 550 && info.accepted.map(String).includes(target), 'Nie odtworzono odmowy Do');
        return classifySmtpOutcome({ response: info.response, accepted: ['DW'], rejected: ['Do'] }, ['Do'], ['Do', 'DW']);
    } finally { transport.close(); server.close(); }
}

export async function routerChecks(ctx: Context, d: Dispatch) {
    // Router rejestruje się na eksporcie index.ts. Podstawiamy tylko pustą aplikację, bez startu serwera PS.
    const app = express();
    app.use(denyDestructiveForAgent);
    const index = require.resolve('../../index');
    check(!require.cache[index], 'Nieoczekiwany start aplikacji PS');
    require.cache[index] = { exports: { app }, loaded: true } as NodeModule;
    try { require('../../letters/mailDispatches/MailDispatchRouters'); }
    finally { delete require.cache[index]; }

    const marker = 'K5-PRIVATE-CANARY';
    const url = '/mailDispatches/' + d.id;
    function request(userData: object, method: string, suffix = '') {
        return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
            const req = { method, url: url + suffix, headers: {}, session: { userData },
                body: { bodyText: marker, to: target, version: d.version } };
            const res = { setHeader() {}, statusCode: 200, send(body: unknown) { resolve({ status: this.statusCode, body }); } };
            (app as any).handle(req, res, () => reject(new Error()));
        });
    }
    const statuses: number[] = [];
    for (const agent of [{ systemEmail: AGENT_SYSTEM_EMAIL }, { isPersonAgent: true, personAgentPsDb: 'rw' }]) {
        for (const action of ['/send', '/resolve']) {
            const { status } = await request(agent, 'POST', action);
            statuses.push(status);
            check(status === 403, 'Agent przeszedł bramkę routera');
        }
    }
    const outsider = await request({ enviId: -1 }, 'GET');
    check(outsider.status === 404, 'Dostęp osoby spoza skrzynki');
    const original = MailDispatchRepository.prototype.updateDraft;
    const before = { log: console.log, warn: console.warn, error: console.error };
    let leaked = false;
    let failed = false;
    const detect = (...args: unknown[]) => {
        const text = inspect(args, { depth: null, maxStringLength: null });
        if (text.includes(marker) || text.includes(target)) leaked = true;
    };
    console.log = console.warn = console.error = detect;
    try {
        MailDispatchRepository.prototype.updateDraft = async () => { failed = true; throw new Error(marker + target); };
        const response = await request(ctx.actor.user, 'PUT');
        detect(response);
        check(failed && response.status === 500 && !leaked, 'Raport 500 lub wyciek danych');
        return { agents: statuses, outsider: outsider.status, failure: response.status, leaked };
    } finally {
        MailDispatchRepository.prototype.updateDraft = original;
        Object.assign(console, before);
    }
}
