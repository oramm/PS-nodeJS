import express from 'express';
import { AddressInfo } from 'net';
import { fidmanMail } from '../router';
import Controller from '../FidmanMailController';

jest.mock('../FidmanMailController', () => ({ __esModule: true, default: { execute: jest.fn() } }));
jest.mock('../../incomingMails/CorrespondenceController', () => ({ CorrespondenceError: class extends Error {} }));

test('zajęte transfery nie blokują odczytu, nadmiar dostaje 503 bez wywołania kontrolera', async () => {
    const old = process.env.FIDMAN_MAIL_TOKEN;
    const token = (process.env.FIDMAN_MAIL_TOKEN = 'x'.repeat(48));
    const app = express();
    app.use('/fidmanMail', fidmanMail);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((ok) => server.once('listening', ok));
    let release!: () => void;
    const blocked = new Promise<void>((ok) => (release = ok));
    let started = 0;
    (Controller.execute as jest.Mock).mockImplementation(async (op: string) => {
        if (op !== 'state') {
            started++;
            await blocked;
        }
        return {};
    });
    const call = (op: string, extra = {}) => fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/fidmanMail/' + op, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ personId: 1, contractId: 2, fidmanContractId: 3, ...extra }),
    });
    const tasks = [call('refresh'), call('attachment', { messageId: 1, part: '2' })];
    try {
        for (let i = 0; i < 100 && started < 2; i++) await new Promise((ok) => setTimeout(ok, 10));
        expect(started).toBe(2);
        expect((await call('state')).status).toBe(200);
        const upload = call('draft/upload', { draftId: 1, version: 1, uploadId: 'a', contentType: 'text/plain', filename: 'a', base64: 'YQ==' });
        tasks.push(upload);
        const timer = setTimeout(release, 5000);
        const result = await upload;
        clearTimeout(timer);
        expect(result.status).toBe(503);
        expect(await result.json()).toEqual({ error: 'UNAVAILABLE' });
        expect(started).toBe(2);
        release();
        await Promise.all(tasks);
        expect((await call('refresh')).status).toBe(200);
    } finally {
        release();
        await Promise.allSettled(tasks);
        server.close();
        if (old === undefined) delete process.env.FIDMAN_MAIL_TOKEN;
        else process.env.FIDMAN_MAIL_TOKEN = old;
    }
}, 10000);
