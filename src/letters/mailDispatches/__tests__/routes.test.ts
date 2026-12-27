import ToolsDb from '../../../tools/ToolsDb';
import LetterDispatchRepository from '../../LetterDispatchRepository';
import NamedLockRepository from '../../../repositories/NamedLockRepository';
import MailboxController from '../../../mailboxes/MailboxController';
import CorrespondenceController from '../../incomingMails/CorrespondenceController';
import LettersController from '../../LettersController';
import { app } from '../../../index';
import Controller from '../MailDispatchController';
import denyDestructiveForAgent from '../../../setup/Sessions/denyDestructiveForAgent';
import agentTokenAuth from '../../../setup/Sessions/agentTokenAuth';
import SystemRoleService from '../../../setup/Sessions/SystemRoleService';
import sbAgentKeyAuth from '../../../sbAccess/sbAgentKeyAuth';
import SbAccessRepository from '../../../sbAccess/SbAccessRepository';
import { findAgentRoute } from '../../../setup/Sessions/agentRouteTable';

jest.mock('../../../index', () => ({ app: require('express')() }));
jest.mock('../../../tools/ToolsDb');
jest.mock('../../../tools/ToolsMail');
jest.mock('../../../documentTemplates/test');
jest.mock('../SmtpDispatchGateway');
jest.mock('../ImapSentAppender');
beforeEach(() => {
    process.env.AGENT_API_TOKEN = 'owner-test'.repeat(5);
    jest.spyOn(SystemRoleService, 'getSystemRole').mockResolvedValue({ personId: 5, name: 'ENVI_EMPLOYEE', id: 3 } as any);
    jest.spyOn(SbAccessRepository.prototype, 'getAgentByKeyHash').mockResolvedValue({
        personId: 6, systemRoleName: 'ENVI_EMPLOYEE', systemEmail: 'user@test.pl', psDb: 'rw',
    } as any);
});
beforeAll(() => {
    app.use(agentTokenAuth);
    app.use(sbAgentKeyAuth);
    app.use(denyDestructiveForAgent);
    require('../MailDispatchRouters');
    require('../../incomingMails/IncomingMailsRouters');
    require('../../LettersRouters');
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).send({ errorMessage: err.message }));
});
afterAll(() => { delete process.env.AGENT_API_TOKEN; jest.restoreAllMocks(); });
function request(path: string, userData?: object, headers = {}, method = 'POST', parsedBody = {}) {
    return new Promise<{ status: number; body: any }>(resolve => {
        const req = { ip: '127.0.0.1', method, parsedBody, url: path, headers, session: { userData, cookie: {} }, body: { bodyText: 'TAJNE', to: 'tajne@test.pl' } };
        const res = { setHeader: jest.fn(), statusCode: 200, send(body: unknown) { resolve({ status: this.statusCode, body }); } };
        (app as any).handle(req, res);
    });
}
test.each(['send', 'resolve', 'restore'])('prawdziwy router odmawia %s obu agentom', async action => {
    const path = '/mailDispatches/1/' + action;
    expect(findAgentRoute('POST', path)?.access).toBe('zamkniete');
    for (const headers of [{ 'x-envi-agent-token': process.env.AGENT_API_TOKEN }, { 'x-envi-sb-agent-key': 'a'.repeat(43) }])
        expect((await request(path, undefined, headers)).status).toBe(403);
});
test.each([['GET', '/mailDispatchBoxes'], ['GET', '/mailDispatchAddresses'], ['DELETE', '/mailDispatches/1']])('oba klucze bez dostępu do %s %s', async (method, path) => {
    expect(findAgentRoute(method, path)?.access).toBe('zamkniete');
    for (const headers of [{ 'x-envi-agent-token': process.env.AGENT_API_TOKEN }, { 'x-envi-sb-agent-key': 'a'.repeat(43) }])
        expect((await request(path, undefined, headers, method)).status).toBe(403);
});
test('500 bez treści, sesji i adresatów', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(Controller.shared, 'createDraft').mockRejectedValue(new Error('TAJNE tajne@test.pl'));
    try {
        const response = await request('/mailDispatch', { systemEmail: 'tajne@test.pl' });
        expect(response.status).toBe(500);
        expect(JSON.stringify([response, spy.mock.calls])).not.toMatch(/tajne/i);
    } finally { jest.restoreAllMocks(); }
});

test.each(['SENDING', 'TO_CLARIFY'])('oba tokeny dostają 409 na edycji i confirmSent podczas %s', async state => {
    jest.spyOn(MailboxController, 'readableMailboxIds').mockResolvedValue([1]);
    jest.spyOn(LettersController, 'createProperLetter').mockReturnValue({ id: 7 } as any);
    jest.spyOn(CorrespondenceController, 'assertLetterMailLinkAllowed').mockResolvedValue(undefined);
    jest.spyOn(NamedLockRepository.prototype, 'tryLock').mockResolvedValue({ conn: {} as any, release: jest.fn() });
    // Pismo widoczne dla obu osób. Dopiero stan zlecenia blokuje potwierdzenie.
    (ToolsDb.getQueryCallbackAsync as jest.Mock).mockImplementation(async (sql: string) =>
        sql.startsWith('SELECT l.Id FROM Letters l WHERE') ? [{ Id: 7 }] : []);
    const check = jest.spyOn(LetterDispatchRepository, 'dispatchState').mockResolvedValue(state);
    try {
        for (const headers of [{ 'x-envi-agent-token': process.env.AGENT_API_TOKEN }, { 'x-envi-sb-agent-key': 'a'.repeat(43) }]) {
            expect(await request('/letter/7', undefined, headers, 'PUT', { id: 7, status: 'Wysłany' })).toMatchObject({ status: 409 });
            const confirm = await request('/correspondenceMessages/1/confirmSent', undefined, headers, 'POST', { letterId: 7, locationId: 1 });
            expect(confirm).toMatchObject({ status: 409 });
        }
        expect(check).toHaveBeenCalledTimes(4);
    } finally { jest.restoreAllMocks(); }
});
