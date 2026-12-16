import { beforeAll, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../index', () => ({ app: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn(), use: jest.fn() } }));
jest.mock('../../tools/ToolsDb', () => ({ __esModule: true, default: { transaction: jest.fn(), executeSQL: jest.fn(), getQueryCallbackAsync: jest.fn(), pool: { getConnection: jest.fn() } } }));
jest.mock('../directAdminGateway', () => {
    const names = ['create', 'accountQuota', 'deleteAccount', 'redirectTo', 'changePassword', 'accountExists', 'forwarderExists', 'forwarderTargets', 'setAgentCopy', 'removeAgentCopy'];
    return { ...jest.requireActual<any>('../directAdminGateway'), __esModule: true, default: Object.fromEntries(names.map(name => [name, jest.fn()])) };
});

import { app } from '../../index';
import ToolsDb from '../../tools/ToolsDb';
import DirectAdminGateway from '../directAdminGateway';
import MailboxController from '../MailboxController';

describe('R4 pkt 1: trasa "Usuń stare konto" jest wyłączona', () => {
    let handler: (req: any, res: any, next: any) => Promise<void>;
    beforeAll(() => {
        require('../MailboxRouters');
        handler = (app.post as jest.Mock<any>).mock.calls.find(([path]) => path === '/mailboxes/:id/address/cleanup')![1] as any;
    });

    it('odmawia 409 po polsku, nie odpowiada sukcesem i nie dotyka panelu poczty ani bazy', async () => {
        jest.spyOn(MailboxController, 'assertAccess').mockResolvedValue(undefined as any);
        const next = jest.fn(), send = jest.fn();
        await handler({ params: { id: '4' }, parsedBody: { changeId: 3 }, session: { userData: { enviId: 1 } } }, { send }, next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 409, message: expect.stringContaining('wyłączone') }));
        expect(send).not.toHaveBeenCalled();
        for (const fn of Object.values(DirectAdminGateway)) expect(fn).not.toHaveBeenCalled();
        expect(ToolsDb.executeSQL).not.toHaveBeenCalled();
        expect(ToolsDb.transaction).not.toHaveBeenCalled();
        expect(ToolsDb.getQueryCallbackAsync).not.toHaveBeenCalled();
    });
});
