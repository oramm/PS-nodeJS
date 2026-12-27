jest.mock('../feedContext', () => ({ withContext: async (rows: unknown[]) => rows }));
jest.mock('../../../index', () => ({ app: require('express')() }));
jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));
jest.mock('../IncomingMail', () => ({}));
jest.mock('../IncomingMailsController', () => ({}));
jest.mock('../MailScansController', () => ({}));
jest.mock('../CorrespondenceController', () => ({}));
jest.mock('../../../mailboxes/MailboxController', () => ({}));
import express from 'express';
import { once } from 'events';
import { AddressInfo } from 'net';
import { app } from '../../../index';
import Tools from '../../../tools/Tools';
import ToolsDb from '../../../tools/ToolsDb';
import { SystemRoleName } from '../../../types/sessionTypes';

app.use(express.json());
app.use((req: any, _res: unknown, next: () => void) => {
    req.session = { userData: { enviId: 8, systemRoleName: SystemRoleName.CLIENT } };
    req.projectScope = { projectOurIds: ['A'] };
    req.parsedBody = Tools.parseObjectsJSON(req.body);
    next();
});
require('../IncomingMailsRouters');

test.each(['1201', 'null'])('POST JSON zachowuje tekst %s po wspólnym parserze', async searchText => {
    const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
    query.mockResolvedValue([]);
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/correspondenceFeed`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ searchText }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ rows: [] });
        expect(response.headers.get('content-encoding')).toBe('gzip');
        expect(query.mock.calls[0][0]).toContain(`Letters.Number LIKE '%${searchText}%'`);
    } finally {
        server.close();
    }
});
