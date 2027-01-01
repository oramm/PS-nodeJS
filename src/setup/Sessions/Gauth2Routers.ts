import { fidmanWorkspace, workspaceRoleEnabled } from '../../sbAccess/fidmanWorkspace';
import { fidmanProcedure, procedureRoleEnabled } from '../../sbAccess/fidmanProcedure';
import { fidmanMeetings, meetingsRoleEnabled } from '../../sbAccess/fidmanMeetings';
import FidmanLettersRepository from '../../letters/FidmanLettersRepository';
import { eagFidmanAccount } from '../../sbAccess/eagAccess';
import { fidmanStart, nysaStartMode } from '../../sbAccess/fidmanStart';
import { nysaContractLinked } from '../../sbAccess/FidmanStartRepository';
import PersonRepository from '../../persons/PersonRepository';
import Setup from '../Setup';
import { documentPilotEnabled } from '../../sbAccess/fidmanPilotDocuments';
import { fidmanPilot, pilotContracts, proposalsEnabled } from '../../sbAccess/fidmanPilot';
import { canReadPomocTask } from '../../pomoc/service';
import express, { Request, Response } from 'express';
import ToolsGd from '../../tools/ToolsGd';
import ToolsGapi, { oAuthClient } from './ToolsGapi';
import { app } from '../..';
import '../../types/sessionTypes';
import TaskStore from './IntersessionsTasksStore';
import { AGENT_ADMINISTRATOR, agentRoutesFor } from './agentRouteTable';
import ToolsMail from '../../tools/ToolsMail';

app.post('/login', async (req: Request, res: Response, next) => {
    try {
        await ToolsGapi.loginHandler(req, res);
        console.log(`user: ${JSON.stringify(req.session.userData)} logged in`);
        res.send(req.session);
    } catch (error) {
        if (error instanceof Error)
            res.status(401).send({ errorMessage: error.message });
        console.error(error);
    }
});

app.post('/logout', (req, res) => {
    req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.send({ message: 'Logged out' });
    });
});

/**do sprawdzenia czy użytokwnik jest już wcześniej zalogoway */
app.get('/session', (req: Request, res: Response) => {
    if (req.session?.userData) {
        res.send({ userData: req.session.userData });
    } else {
        res.status(401).send({ errorMessage: 'Brak aktywnej sesji' });
    }
});

async function hasFidmanAccount(id: number) {
    return !!(await new PersonRepository().getPersonAccountV2(id))?.fidmanEnabled;
}

async function activeFidmanAccount(id: number) {
    const account = await new PersonRepository().getPersonAccountV2(id);
    return !!(account?.isActive && account.fidmanEnabled);
}

app.get('/fidmanWorkspace/:kind/:id/:section/:offset', fidmanWorkspace({
    enabled: activeFidmanAccount, eagEnabled: eagFidmanAccount, target: () => Setup.FidmanSync, send: (...args) => fetch(...args),
}));

const procedureFor = (area: 'start' | 'takeover') => fidmanProcedure({
    enabled: eagFidmanAccount, target: () => Setup.FidmanSync, send: (...args) => fetch(...args),
}, area);
const procedure = procedureFor('start');
const takeover = procedureFor('takeover');
app.get('/fidmanProcedure/:contractId/takeover', takeover);
app.get('/fidmanProcedure/:contractId/takeover/documents/list/:offset', takeover);
app.get('/fidmanProcedure/:contractId/takeover/documents/read/:fileId/:version/:offset', takeover);
app.post('/fidmanProcedure/:contractId/takeover/proposals', takeover);
app.get('/fidmanProcedure/:contractId/start', procedure);
app.get('/fidmanProcedure/:contractId/documents/list/:offset', procedure);
app.get('/fidmanProcedure/:contractId/documents/read/:fileId/:version/:offset', procedure);
app.post('/fidmanProcedure/:contractId/start/proposals', procedure);

const meetings = fidmanMeetings({ enabled: eagFidmanAccount, target: () => Setup.FidmanSync, send: (...args) => fetch(...args), cases: (id) => FidmanLettersRepository.casesForAgent(id) });
app.get('/fidmanMeetings/:contractId', meetings);
app.get('/fidmanMeetings/:contractId/:meetingId', meetings);
app.post('/fidmanMeetings/:contractId/:meetingId', meetings);

const startNysa = fidmanStart({
    enabled: hasFidmanAccount, linked: nysaContractLinked,
    target: () => Setup.FidmanSync, send: (...args) => fetch(...args),
});
app.get('/fidmanStart/207', startNysa);
app.post('/fidmanStart/207', startNysa);

const readPilot = fidmanPilot({
    enabled: hasFidmanAccount,
    target: () => Setup.FidmanSync,
    send: (...args) => fetch(...args),
});
const proposals = fidmanPilot({enabled: hasFidmanAccount, target: () => Setup.FidmanSync, send: fetch}, true);
app.get('/fidmanPilot/:contractId/proposals', proposals);
app.post('/fidmanPilot/:contractId/proposals', proposals);
app.get('/fidmanPilot/:contractId', readPilot);
app.get('/fidmanPilot/:contractId/:section', readPilot);
app.get('/fidmanPilot/:contractId/documents/list/:offset', readPilot);
app.get('/fidmanPilot/:contractId/documents/read/:fileId/:version/:offset', readPilot);

/** AGD-1: agent osoby dostaje tabelę tras z tym, co wolno właśnie jemu, zamiast zgadywać adresy. */
app.get('/agentRoutes', async (req: Request, res: Response, next) => {
    const userData = req.session?.userData;
    if (!userData?.isPersonAgent)
        return res.status(403).send({ errorMessage: 'Lista tras jest dla agenta pracownika.' });
    const psDb = userData.personAgentPsDb === 'rw' ? 'rw' : 'ro';
    try {
        const contracts = pilotContracts(userData.enviId);
        const nysa = nysaStartMode(userData.enviId);
        const account = !!(contracts || nysa) && await hasFidmanAccount(userData.enviId);
        const owner = contracts && account;
        const readWorkspace = workspaceRoleEnabled(userData.systemRoleName);
        const readProcedure = procedureRoleEnabled(userData.systemRoleName);
        const readMeetings = meetingsRoleEnabled(userData.systemRoleName);
        const active = (readWorkspace || readProcedure || readMeetings) &&
            ['ro', 'rw'].includes(userData.personAgentPsDb ?? '') && await activeFidmanAccount(userData.enviId);
        res.send({ psDb, administrator: AGENT_ADMINISTRATOR, routes: agentRoutesFor(psDb, !!owner, documentPilotEnabled(contracts, userData.enviId), proposalsEnabled(userData.enviId), !!nysa && account, readWorkspace && active, readProcedure && active, readMeetings && active) });
    } catch (error) {
        next(error);
    }
});

app.get('/sessionTaskStatus/:taskId', (req: Request, res: Response) => {
    const taskId = req.params.taskId;
    const task = TaskStore.get(taskId);
    if (!task) return res.status(404).send({ error: 'Nie znaleziono taska' });
    if (task.pomocOwnerId !== undefined) res.setHeader('Cache-Control', 'no-store');
    if (!canReadPomocTask(req, task)) {
        return res.status(403).send({ errorMessage: 'Brak dostępu do wyniku Pomocy.' });
    }
    const { timeout, pomocOwnerId, ...taskWithoutTimeout } = task;
    res.send(taskWithoutTimeout);

    // usuń po odebraniu, jeśli zakończony
    if (['done', 'error'].includes(task.status)) {
        TaskStore.remove(taskId);
    }
});

app.post('/client-error', async (req: Request, res: Response) => {
    try {
        await ToolsMail.sendClientErrorReport(req);
        res.status(200).json({ success: true });
    } catch (error) {
        console.error('Błąd podczas wysyłania raportu błędu klienta:', error);
        res.status(500).json({ error: 'Nie udało się wysłać raportu błędu' });
    }
});

//ostatnio dodane - działa poprawnie
app.post('/get-token', async (req: Request, res: Response, next) => {
    try {
        let credentials =
            req.session.credentials ||
            (await ToolsGapi.getNewCredentials(process.env.REFRESH_TOKEN!));

        req.session.credentials = credentials;
        console.log('Credentials:', req.session.credentials);
        // Sprawdź, czy token istnieje i jest aktualny
        if (
            !credentials ||
            ToolsGapi.calculateTimeToExpiry(credentials.expiry_date) <= 0
        ) {
            if (credentials && credentials.refresh_token) {
                // Ustaw refresh token w OAuth2Client
                oAuthClient.setCredentials({
                    refresh_token: credentials.refresh_token,
                });

                // Użyj getAccessToken, aby automatycznie odświeżyć token
                const tokenInfo = await oAuthClient.getAccessToken();

                if (!tokenInfo.token) {
                    return res
                        .status(401)
                        .json({ error: 'Authorization required' });
                }

                // Zaktualizuj credentials w sesji i zwróć access_token
                req.session.credentials = oAuthClient.credentials;
                credentials = oAuthClient.credentials;
            } else {
                return res
                    .status(401)
                    .json({ error: 'Authorization required' });
            }
        }

        // Zwróć access token klientowi
        res.json({ accessToken: credentials.access_token });
    } catch (error) {
        console.error('Error fetching access token:', error);
        res.status(500).send('Error fetching access token');
    }
});

/**odpalany przez google po przyznaniu dostepu przez użytkownika Google
 */
app.get('/oauthcallback', async (req: Request, res: Response, next) => {
    try {
        const credentials = await ToolsGapi.getNewCredentials(
            process.env.REFRESH_TOKEN!
        );
        ToolsGd.getFilesMetaData(oAuthClient, 'root');
        console.log('/oauthcallback %o', req.session.userData);
        //req.session.userData = await ToolsGapi.getAdminGoogleUserPayload();
        res.send(req.session);
    } catch (error) {
        next(error);
    }
});

oAuthClient.on('tokens', async (tokens) => {
    console.log('tokens event triggered: oAuthClient.credentials');

    if (tokens.refresh_token) {
        console.log('new refreshToken:' + tokens.refresh_token);
    }
    oAuthClient.setCredentials(tokens);
});
