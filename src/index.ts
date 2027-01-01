import { pomocJson, pomocBodyError } from './pomoc/body';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { FRONT_ORIGINS } from './setup/frontOrigins';
import session from 'express-session';
import { MongoClient } from 'mongodb';
import { createMongoSessionStore, listenAfterMongoReady } from './setup/mongoSessionStore';
import { loadEnv } from './setup/loadEnv';
loadEnv();

import './types/sessionTypes';
import { keys } from './setup/Sessions/credentials';
import multer from 'multer';
import { utf8FileNames } from './tools/uploadedNames';
import Tools from './tools/Tools';
import ToolsDb from './tools/ToolsDb';
import ToolsMail from './tools/ToolsMail';
import cron from 'node-cron';
import ToolsGapi from './setup/Sessions/ToolsGapi';
import agentTokenAuth, {
    reportAgentTokenConfig,
} from './setup/Sessions/agentTokenAuth';
import denyDestructiveForAgent from './setup/Sessions/denyDestructiveForAgent';
import { fidmanMail } from './letters/fidmanMail/router';
import { fidmanCases, fidmanLetters } from './letters/fidmanLetters';
import { fidmanMeetingAi } from './letters/fidmanMeetingAi';
import { fidmanNotes } from './topics/fidmanNotes';
import { checkEagAccess } from './sbAccess/eagAccess';
import sbAgentKeyAuth from './sbAccess/sbAgentKeyAuth';
import requireSession from './setup/Sessions/requireSession';
import requirePrivacyAcknowledgement from './setup/Sessions/requirePrivacyAcknowledgement';
import { resolveSessionSecrets } from './setup/Sessions/sessionSecret';
import projectScopedPolicy from './setup/Sessions/projectScopedPolicy';
import BugEventCaptureService from './bugEvents/BugEventCaptureService';
import BugEventRepository from './bugEvents/BugEventRepository';
import { resolveSeverity } from './bugEvents/BugPriority';
import { createHash, timingSafeEqual } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import {
    handleUncaughtException,
    handleUnhandledRejection,
} from './setup/processErrorHandlers';
import Setup from './setup/Setup';
import { drainAqmOutbox } from './contracts/aqmSync/AqmSync';
import { drainFidmanOutbox } from './contracts/fidmanSync/FidmanSync';
import { runGusSweepUntilDone } from './entities/gusBir/GusSweep';

declare global {
    namespace Express {
        interface Request {
            parsedBody: any;
            _fieldsToUpdate?: string[];
            parsedQuery: any;
        }
    }
}
const port = process.env.PORT || 3000;
const storage = multer.memoryStorage();
export const upload = multer({ storage: storage, fileFilter: utf8FileNames }); // Użyj multer.memoryStorage()

const uri = process.env.MONGO_URI || keys.mongoDb.uri;
const client = new MongoClient(uri);

export const app = express();
const bugEventCaptureService = BugEventCaptureService.getInstance();

const clientErrorPreAuthWindow = new Map<
    string,
    { windowStartMs: number; count: number }
>();
const clientErrorPostAuthWindow = new Map<
    string,
    { windowStartMs: number; count: number }
>();
const CLIENT_ERROR_WINDOW_MS = 60_000;
const CLIENT_ERROR_PREAUTH_MAX_REQUESTS_PER_WINDOW = 60;
const CLIENT_ERROR_MAX_REQUESTS_PER_WINDOW = 20;
const CLIENT_ERROR_RATE_LIMITER_MAX_KEYS = 10_000;

function resolveTrustProxySetting(): boolean | number | string {
    const raw = process.env.TRUST_PROXY;
    if (!raw || raw.trim().length === 0) {
        return process.env.NODE_ENV === 'production' ? 1 : false;
    }

    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;

    const asNumber = Number(raw);
    if (Number.isInteger(asNumber) && asNumber >= 0) {
        return asNumber;
    }

    return raw;
}

function pruneClientErrorRateLimitMap(
    windowMap: Map<string, { windowStartMs: number; count: number }>,
): void {
    const now = Date.now();
    const staleThresholdMs = CLIENT_ERROR_WINDOW_MS * 2;

    for (const [key, state] of windowMap.entries()) {
        if (now - state.windowStartMs > staleThresholdMs) {
            windowMap.delete(key);
        }
    }

    if (windowMap.size <= CLIENT_ERROR_RATE_LIMITER_MAX_KEYS) {
        return;
    }

    const entriesByOldest = Array.from(windowMap.entries()).sort(
        (a, b) => a[1].windowStartMs - b[1].windowStartMs,
    );
    const overflow = windowMap.size - CLIENT_ERROR_RATE_LIMITER_MAX_KEYS;

    for (let i = 0; i < overflow; i++) {
        windowMap.delete(entriesByOldest[i][0]);
    }
}

function sanitizeClientErrorPayload(raw: any): {
    message: string;
    stack?: string;
    path?: string;
    route?: string;
    userAgent?: string;
    userId?: string;
    statusCode?: number;
    tags?: string[];
} | null {
    if (!raw || typeof raw !== 'object') return null;

    if (typeof raw.message !== 'string') return null;
    const message = raw.message.trim().slice(0, 2000);
    if (!message) return null;

    const stack =
        typeof raw.stack === 'string'
            ? raw.stack.trim().slice(0, 12_000)
            : undefined;
    const path =
        typeof raw.path === 'string'
            ? raw.path.trim().slice(0, 500)
            : undefined;
    const route =
        typeof raw.route === 'string'
            ? raw.route.trim().slice(0, 500)
            : undefined;
    const userAgent =
        typeof raw.userAgent === 'string'
            ? raw.userAgent.trim().slice(0, 500)
            : undefined;
    const userId =
        typeof raw.userId === 'string'
            ? raw.userId.trim().slice(0, 120)
            : undefined;
    const statusCode =
        Number.isInteger(raw.statusCode) &&
        raw.statusCode >= 0 &&
        raw.statusCode <= 599
            ? Number(raw.statusCode)
            : undefined;

    const tags = Array.isArray(raw.tags)
        ? raw.tags
              .filter((tag: unknown) => typeof tag === 'string')
              .map((tag: string) => tag.trim().slice(0, 50))
              .filter((tag: string) => tag.length > 0)
              .slice(0, 10)
        : undefined;

    return {
        message,
        stack,
        path,
        route,
        userAgent,
        userId,
        statusCode,
        tags,
    };
}

function isClientErrorRateLimited(
    windowMap: Map<string, { windowStartMs: number; count: number }>,
    rateKey: string,
    maxRequestsPerWindow: number,
): boolean {
    pruneClientErrorRateLimitMap(windowMap);

    const now = Date.now();
    const state = windowMap.get(rateKey);

    if (!state || now - state.windowStartMs > CLIENT_ERROR_WINDOW_MS) {
        windowMap.set(rateKey, { windowStartMs: now, count: 1 });
        return false;
    }

    if (state.count >= maxRequestsPerWindow) {
        return true;
    }

    state.count += 1;
    windowMap.set(rateKey, state);
    return false;
}

function makeClientErrorRateKey(remoteAddress: string): string {
    return createHash('sha256')
        .update(`${remoteAddress}|/client-error`)
        .digest('hex');
}

function isMatchingClientErrorSecret(
    expectedSecret: string,
    providedSecret: string,
): boolean {
    const expectedBuffer = createHash('sha256')
        .update(expectedSecret, 'utf8')
        .digest();
    const providedBuffer = createHash('sha256')
        .update(providedSecret, 'utf8')
        .digest();

    return timingSafeEqual(expectedBuffer, providedBuffer);
}

function precheckClientErrorRequest(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    const clientIp = req.ip || 'unknown';

    const preAuthRateKey = makeClientErrorRateKey(clientIp);
    if (
        isClientErrorRateLimited(
            clientErrorPreAuthWindow,
            preAuthRateKey,
            CLIENT_ERROR_PREAUTH_MAX_REQUESTS_PER_WINDOW,
        )
    ) {
        res.status(429).send({ errorMessage: 'Too many requests' });
        return;
    }

    if (process.env.BUG_CLIENT_ERROR_ENABLED !== 'true') {
        res.status(404).send({ errorMessage: 'Not enabled' });
        return;
    }

    const allowSessionAuth =
        process.env.BUG_CLIENT_ERROR_ALLOW_SESSION !== 'false';
    const hasSessionAuth =
        allowSessionAuth &&
        Boolean(
            req.session?.userData?.userName ||
            req.session?.userData?.systemRoleName,
        );

    const expectedSecret = process.env.BUG_CLIENT_ERROR_SECRET;
    const providedSecret = String(req.headers['x-client-error-secret'] || '');
    const hasSecretAuth =
        Boolean(expectedSecret) &&
        Boolean(providedSecret) &&
        isMatchingClientErrorSecret(expectedSecret as string, providedSecret);

    if (!hasSessionAuth && !hasSecretAuth) {
        if (!expectedSecret && !allowSessionAuth) {
            console.warn(
                '[BugEvent] BUG_CLIENT_ERROR_ENABLED=true but both secret auth and session auth are unavailable.',
            );
            res.status(503).send({
                errorMessage: 'Client error ingest misconfigured',
            });
            return;
        }

        res.status(403).send({ errorMessage: 'Forbidden' });
        return;
    }

    const postAuthRateKey = makeClientErrorRateKey(clientIp);
    if (
        isClientErrorRateLimited(
            clientErrorPostAuthWindow,
            postAuthRateKey,
            CLIENT_ERROR_MAX_REQUESTS_PER_WINDOW,
        )
    ) {
        res.status(429).send({ errorMessage: 'Too many requests' });
        return;
    }

    res.locals.clientErrorIp = clientIp;
    next();
}

function parseCsvQuery(raw: unknown): string[] {
    if (typeof raw !== 'string') return [];
    return raw
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
}

async function generateDailyBugfixInbox(): Promise<void> {
    const enabled = process.env.BUGFIX_DAILY_INBOX_CRON_ENABLED === 'true';
    if (!enabled) return;

    const top = Math.max(
        1,
        Number(process.env.BUGFIX_DAILY_INBOX_TOP || '10') || 10,
    );
    const out =
        process.env.BUGFIX_DAILY_INBOX_OUT ||
        path.resolve(process.cwd(), 'tmp', 'bugfix-daily-inbox.json');

    const repository = new BugEventRepository();
    const bugs = await repository.getInboxCandidates(top);
    const payload = {
        generatedAt: new Date().toISOString(),
        count: bugs.length,
        top,
        bugs,
    };

    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(payload, null, 2), 'utf8');
    console.log(
        `[BugFixCron] Daily inbox generated: ${out} (${bugs.length} bugs)`,
    );
}

async function runBugRetention(): Promise<void> {
    if (process.env.BUGFIX_RETENTION_CRON_ENABLED !== 'true') return;

    const months = Math.max(
        1,
        Number(process.env.BUGFIX_RETENTION_MONTHS || '6') || 6,
    );
    const repository = new BugEventRepository();
    const result = await repository.archiveResolvedOlderThan(months);
    console.log(
        `[BugFixCron] Retention complete: archived=${result.archivedCount}, deleted=${result.deletedCount}, months=${months}`,
    );
}

const corsOptions = {
    origin: [...FRONT_ORIGINS],
    optionsSuccessStatus: 200, // For legacy browser support
    credentials: true,
    // Strona i serwer mają różne domeny: bez tego przeglądarka przed każdym zapytaniem pyta o zgodę osobną podróżą.
    maxAge: 7200,
};
// Server-to-server only. No CORS, cookies, PS session or agent identity.
app.use('/fidmanMail', fidmanMail);
app.use('/fidmanNotes', fidmanNotes);
app.post('/fidmanLetters/list', ...fidmanLetters);
app.post('/fidmanLetters/cases', ...fidmanCases);
app.post('/fidmanLetters/meetingAi', ...fidmanMeetingAi);
app.post('/eagAccess/check', express.json({ limit: '1kb' }), checkEagAccess,
    (_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(400).end();
    });
app.use(cors(corsOptions));

app.set('trust proxy', resolveTrustProxySetting());

// Limit Pomocy przed ogólnym parserem, aby nie przyjmować 10 MB historii.
app.use('/pomoc/ask', pomocJson, pomocBodyError);
app.use('/fidmanStart/207', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
// Do NOT automatically parse multipart/form-data here — let route-level
// multer middleware handle parsing to avoid consuming the request stream
// prematurely (which causes busboy 'Unexpected end of form' errors).
app.use((req: any, res: any, next: any) => {
    if (req.is && req.is('multipart/form-data')) {
        console.log(
            'Multipart form data detected - defer parsing to route-level multer',
        );
    }
    next();
});

process.on('SIGTERM', async () => {
    try {
        console.log('SIGTERM signal received. Closing MongoDB connection...');
        await client.close();
        console.log('MongoDB connection closed.');

        console.info('Closing MySQL connection pool.');
        await ToolsDb.pool.end();
        console.info('Successfully closed MySQL connection pool');
    } catch (err) {
        console.error('Error occurred while closing the databases:', err);
    } finally {
        process.exit(0);
    }
});

process.on('uncaughtException', (err) => {
    handleUncaughtException(
        {
            bugEventCaptureService,
            env: process.env.NODE_ENV || 'production',
            sendServerErrorReport: (error) => ToolsMail.sendServerErrorReport(error),
        },
        err,
    );
    // Można tutaj również dodać kod do łagodnego zamykania aplikacji, jeśli to konieczne
});

process.on('unhandledRejection', (reason, promise) => {
    handleUnhandledRejection(
        {
            bugEventCaptureService,
            env: process.env.NODE_ENV || 'production',
            sendServerErrorReport: (error) => ToolsMail.sendServerErrorReport(error),
        },
        reason,
        promise,
    );
    // Podobnie jak powyżej, możemy tutaj dodać kod do łagodnego zamykania aplikacji
});

// Zadania w tle (BugEvents flush, AQM drain, FIDman drain). Jeden wspolny helper
// zamiast trzech osobnych setInterval:
//  - blokada ponownego wejscia: kolejny tick jest POMIJANY, dopoki poprzedni przebieg
//    trwa. Bez tego wolny przebieg (np. drainer czekajacy na wolne polaczenie z puli)
//    nakladal sie na kolejne i mnozyl zapotrzebowanie na polaczenia dokladnie wtedy,
//    gdy bylo ich najmniej.
//  - brama srodowiskowa: na Heroku NODE_ENV=production, wiec tam zadania dzialaja bez
//    zmian. Lokalnie NODE_ENV zawsze przychodzi z pliku .env (development), wiec
//    zadania nie ruszaja w ZADNYM trybie uruchomienia, takze pod `yarn start:prod` -
//    lokalna furtka to BACKGROUND_JOBS=true. Galaz "brak NODE_ENV = produkcja"
//    dotyczy wylacznie srodowisk bez pliku .env, czyli Heroku.
//  - unref: timer nigdy nie trzyma petli zdarzen przy zyciu.
const nodeEnv = process.env.NODE_ENV || 'production';
const backgroundJobsEnabled =
    nodeEnv === 'production' || process.env.BACKGROUND_JOBS === 'true';

function startBackgroundJob(
    name: string,
    intervalMs: number,
    job: () => Promise<unknown>,
): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        console.log(`[bg:${name}] wylaczony (interwal=${intervalMs}ms)`);
        return;
    }
    if (!backgroundJobsEnabled) {
        console.log(
            `[bg:${name}] wylaczony poza produkcja (NODE_ENV=${nodeEnv}; ustaw BACKGROUND_JOBS=true, zeby wlaczyc lokalnie)`,
        );
        return;
    }

    // 0 = brak trwajacego przebiegu; inaczej znacznik czasu jego startu.
    let runningSince = 0;

    const timer = setInterval(() => {
        if (runningSince) {
            const runningForS = Math.round((Date.now() - runningSince) / 1000);
            // Przebieg trwa dluzej niz interwal. Przyczyna moze byc kolejka puli albo
            // zawieszone wywolanie HTTP w samym zadaniu - tego stad nie rozroznimy.
            console.warn(
                `[bg:${name}] poprzedni przebieg trwa ${runningForS}s - tick pominiety`,
            );
            return;
        }
        runningSince = Date.now();
        // job() jest wolane WEWNATRZ try, wiec takze synchroniczny wyjatek trafia do
        // catch, a finally zawsze zwalnia blokade. Inaczej jeden rzut zablokowalby
        // zadanie na stale.
        void (async () => {
            try {
                await job();
            } catch (err) {
                console.error(`[bg:${name}] blad przebiegu:`, err);
            } finally {
                runningSince = 0;
            }
        })();
    }, intervalMs);
    // Do not keep the event loop alive solely for the background job.
    if (typeof timer.unref === 'function') timer.unref();

    console.log(`[bg:${name}] wlaczony, interwal ${intervalMs}ms`);
}

startBackgroundJob('bugEvents-flush', 30_000, () =>
    bugEventCaptureService.flushPendingWindows(),
);

// WS10 — AQM outbox drainer (L8): re-send PENDING/FAILED contract pushes on an
// interval with attempt-based backoff. Fully swallowed by startBackgroundJob;
// a drain error can never break the server.
// Interval from env AQM_SYNC_DRAIN_INTERVAL_MS (default 60s; 0 disables).
startBackgroundJob('aqmSync-drain', Setup.AqmSync.drainIntervalMs, () =>
    drainAqmOutbox(),
);

// SYNC-P1 — FIDman outbox drainer (L8): backstop re-send of PENDING/FAILED PS→FIDman
// pushes on an interval. Separate table (FidmanSyncOutbox) from the AQM drainer.
// Interval from env FIDMAN_SYNC_DRAIN_INTERVAL_MS (default 60s; 0 disables).
startBackgroundJob('fidmanSync-drain', Setup.FidmanSync.drainIntervalMs, () =>
    drainFidmanOutbox(),
);

// Notatki robocze, których model nie uporządkował od razu po zapisie.
startBackgroundJob('notes-tidy', 60_000, async () =>
    require('./topics/NoteController').default.tidyWaiting(),
);

app.use((req, res, next) => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method))
        req.parsedBody = Tools.parseObjectsJSON(req.body);
    //paserdquery GET
    else if (['GET'].includes(req.method))
        req.parsedQuery = Tools.parseObjectsJSON(req.query);
    next();
});

const sessionStore = createMongoSessionStore(client);

app.use(
    session({
        store: sessionStore,
        name: 'connect.sid',
        secret: resolveSessionSecrets(),
        resave: false,
        saveUninitialized: false,
        rolling: true,
        cookie: {
            path: '/',
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production' ? true : false,
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
            maxAge: 30 * 24 * 60 * 60 * 1000,
        },
    }) as any,
);

// Wizyty przeniesione do FIDmana. Przed warstwami ról i agenta, żeby każdy dostał ten komunikat, a nie 403.
app.use('/site-visits', (_req: Request, res: Response) => {
    res.status(410).send({
        errorMessage: 'Wizyty na budowie są teraz w FIDmanie: https://nowy.fidman.eu/#/wizyty',
    });
});

// LIS-2 — headless agent entry. Must sit after session() and before the routes, so the
// agent reaches the same controllers as the UI. Inactive without AGENT_API_TOKEN.
app.use(agentTokenAuth);

// SBZ-1 — agent pracownika jego osobistym kluczem: sesja tej osoby ze znakiem agenta.
// Ten sam punkt co agentTokenAuth: po session(), przed denyDestructiveForAgent i trasami.
app.use(sbAgentKeyAuth);

// LIS-5 — the agent creates and edits, it never destroys. Must sit directly after the layer
// that grants the agent identity and before every route, because the identity is what this
// policy keys on. A logged-in person is not affected.
app.use(denyDestructiveForAgent);

// Every route needs a session unless it is on the explicit list inside this layer. Must sit
// before the routes below — including the ones registered inline in this file — because the
// per-route checks it backs up were missing on some of them.
app.use(requireSession);
app.use(requirePrivacyAcknowledgement);

// Role zakresowe (CONTRACT_WORKER, CLIENT) docierają tylko do tras z jawnej listy w tej
// warstwie i dostają tu policzony zakres projektów. Musi stać po requireSession (potrzebuje
// sesji) i przed wszystkimi trasami, łącznie z rejestrowanymi inline poniżej. Dla pozostałych
// ról to no-op.
app.use(projectScopedPolicy);

app.use((req, res, next) => {
    // Do not write document identifiers, proposal calls or the requesting session to application logs.
    if (/^\/fidmanWorkspace\//i.test(req.path)) return next();
    if (/^\/fidmanProcedure\//i.test(req.path)) return next();
    if (/^\/fidmanMeetings\//i.test(req.path)) return next();
    if (/^\/fidmanStart\//i.test(req.path)) return next();
    if (/^\/fidmanPilot\/[^/]+\/(?:documents\/|proposals\/?$)/i.test(req.path)) return next();
    console.log(
        `Session  middleware:: ID: ${req.sessionID} path: ${req.path} userName: ${req.session.userData?.userName} / ${req.session.userData?.systemRoleName} / ${process.env.NODE_ENV} `,
    );
    next();
});

app.post(
    '/client-error',
    precheckClientErrorRequest,
    express.json({ limit: '32kb' }),
    (req, res) => {
        const clientIp = String(
            res.locals.clientErrorIp || req.ip || 'unknown',
        );

        const payload = sanitizeClientErrorPayload(req.body);
        if (!payload) {
            return res.status(400).send({ errorMessage: 'Invalid payload' });
        }

        const error = new Error(payload.message);
        if (payload.stack) {
            error.stack = payload.stack;
        }

        bugEventCaptureService.capture({
            error,
            source: 'frontend',
            env: process.env.NODE_ENV || 'production',
            requestContext: {
                path: payload.path || req.path,
                method: 'CLIENT',
                userAgent: payload.userAgent || req.headers['user-agent'],
                statusCode: payload.statusCode || 0,
                route: payload.route,
                ip: clientIp,
            },
            userContext: {
                userId: payload.userId,
            },
            tags: payload.tags,
        });

        return res.status(202).send({ ok: true });
    },
);

app.get('/admin/bug-events', async (req, res) => {
    if (process.env.BUG_ADMIN_READ_MODEL_ENABLED !== 'true') {
        return res.status(404).send({ errorMessage: 'Not enabled' });
    }

    const roleRaw = String(
        req.session?.userData?.systemRoleName || '',
    ).toLowerCase();
    const roleTokens = roleRaw
        .split(/[\s,;|]+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0);
    const isAdmin =
        roleTokens.includes('admin') || roleTokens.includes('superadmin');
    if (!isAdmin) {
        return res.status(403).send({ errorMessage: 'Forbidden' });
    }

    const expectedSecret = process.env.BUG_ADMIN_READ_MODEL_SECRET;
    if (!expectedSecret) {
        return res
            .status(503)
            .send({ errorMessage: 'Admin read model misconfigured' });
    }

    const providedSecret = String(req.headers['x-bug-admin-secret'] || '');
    if (
        !providedSecret ||
        !isMatchingClientErrorSecret(expectedSecret, providedSecret)
    ) {
        return res.status(403).send({ errorMessage: 'Forbidden' });
    }

    const statuses = parseCsvQuery(req.query.statuses) as any[];
    const severities = parseCsvQuery(req.query.severities) as any[];
    const sources = parseCsvQuery(req.query.sources) as any[];
    const fingerprint =
        typeof req.query.fingerprint === 'string' &&
        req.query.fingerprint.trim().length > 0
            ? req.query.fingerprint.trim()
            : undefined;
    const limit = Math.max(
        1,
        Math.min(200, Number(req.query.limit || 50) || 50),
    );

    const repository = new BugEventRepository();
    const bugs = await repository.find({
        statuses: statuses.length > 0 ? (statuses as any) : undefined,
        severities: severities.length > 0 ? (severities as any) : undefined,
        sources: sources.length > 0 ? (sources as any) : undefined,
        fingerprint,
        limit,
    });

    return res.status(200).send({
        count: bugs.length,
        filters: {
            statuses,
            severities,
            sources,
            fingerprint,
            limit,
        },
        bugs,
    });
});

require('./pomoc/PomocRouters');
require('./setup/Sessions/Gauth2Routers');
require('./persons/privacy/PrivacyRouters');
require('./persons/PersonsRouters');
require('./persons/accountEvents/PersonAccountEventsRouters');
require('./persons/experiences/ExperienceRouters');

require('./persons/projectRoles/RolesRouters');
require('./persons/projectAssignments/ProjectAssignmentsRouters');
require('./persons/favoriteProjects/FavoriteProjectsRouters');
require('./persons/accessOverview/AccessOverviewRouters');
require('./persons/educations/EducationRouters');
require('./persons/skills/SkillsDictionaryRouters');
require('./persons/profileSkills/ProfileSkillRouters');
require('./persons/profileImport/PersonProfileImportRouters');
require('./persons/publicProfileSubmission/PublicProfileSubmissionRouters');
require('./entities/EntitiesRouters');
require('./invoices/InvoicesRouters');
require('./invoices/InvoiceItemsRouters');
require('./invoices/summarySheet/InvoiceSummarySheetRouters');

require('./costInvoices/CostInvoicesRouter');
require('./pettyCash/PettyCashRouter');

require('./projects/ProjectsRouters');
require('./mileage/MileageRouters');

require('./contracts/ContractsRouters');
require('./contracts/caseListSheet/CaseListSheetRouters');
require('./contracts/aqmSync/AqmSyncRouters');
require('./contracts/fidmanSync/FidmanSyncRouters');
require('./contracts/chatSpaces/ChatSpacesRouters');
require('./mailboxes/MailboxRouters');
require('./contracts/contractDocuments/ContractDocumentsRouters');
require('./meetings/MeetingsRouters');
require('./meetings/meetingArrangements/MeetingArrangementsRouters');
require('./contractMeetingNotes/ContractMeetingNotesRouters');
require('./contracts/contractTypes/ContractTypesRouters');
require('./contracts/milestones/MilestonesRouters');
require('./contracts/milestones/milestoneTypes/MilestoneTypesRouters');
require('./contracts/milestones/milestoneTemplates/MilestoneTemplatesRouters');
require('./contracts/milestones/cases/CasesRouters');
require('./contracts/milestones/cases/caseTypes/CaseTypesRouters');
require('./contracts/milestones/cases/caseTemplates/CaseTemplatesRouters');
require('./contracts/contractTemplatesTree/ContractTemplatesTreeRouters');
require('./contracts/MilestoneTypeContractTypeAssociations/MilestoneTypeContractTypeAssociationsRouters');

require('./contracts/milestones/cases/tasks/TasksRouters');
require('./contracts/milestones/cases/tasks/taskTemplates/TaskTemplatesRouters');
require('./contracts/securities/SecuritiesRouters');

require('./documentTemplates/DocumentTemplatesRouters');

require('./letters/LettersRouters');
require('./letters/letterFiles/LetterFilesRouters');
require('./letters/incomingMails/IncomingMailsRouters');
require('./letters/mailDispatches/MailDispatchRouters');
// Tematy projektów (tablica, tematy, kroki).
require('./topics/TopicRouters');
require('./topics/NoteRouters');
require('./signing/jobs/SigningJobsRouters');
require('./ai/AiRouters');

// ScrumSheet maintenance routes
require('./ScrumSheet/ScrumSheetRouters');
// Scrumboard (aplikacja webowa - następca arkusza ScrumSheet)
require('./scrumboard/ScrumboardRouters');
require('./offers/OffersRouters');
require('./offers/OfferBond/OfferBondsRouters');
require('./offers/OfferInvitationMails/OfferInvitationMailsRouters');

// Instalator firmowego Second Brain do pobrania zza bramki sesji (D-7 packa SB).
require('./sbInstaller/SbInstallerRouters');
// Zarządzanie dostępem do SB (GitHub + Dysk SB.ENVI); montuje własną bramkę na /sbAccess.
require('./sbAccess/SbAccessRouters');

// Panel administracyjny. AdminPanelRouters MUSI być pierwszy - montuje bramkę
// app.use('/admin', ...), która działa tylko na trasy zarejestrowane PO niej.
require('./Admin/AdminPanelRouters');
require('./Admin/SoftwareLicenses/SoftwareLicensesRouters');
require('./Admin/Cars/CarsRouters');
require('./Admin/AbsenceTypes/AbsenceTypesRouters');
require('./Admin/StaffMembers/StaffMembersRouters');
require('./Admin/TypesTree/TypesTreeRouters');

require('./Admin/Cities/CitiesRouters');
require('./Admin/ContractRanges/ContractRangesRouters');
require('./ai/AiModelsRouters');
require('./bankSync/BankSyncRouter');

app.use(
    async (err: unknown, req: Request, res: Response, next: NextFunction) => {
        // Również błędy parsera przed routerem. Nigdy nie raportuj ciała ani sesji z korespondencji i notatek.
        if (/^\/(?:mailDispatch(?:es)?|v2\/notes)(?:\/|$)/i.test(req.path)) {
            const status = (err as any)?.status;
            console.error('Błąd trasy z poufną treścią:', req.method, status ?? (err as any)?.code ?? (err as any)?.name);
            res.status([400,401,403,413].includes(status) ? status : 500).send({errorMessage:'Błąd obsługi zlecenia.'});
            return;
        }
        err = require('./Admin/SoftwareLicenses/SoftwareLicenseHttp').sanitizeSoftwareLicenseError(err, req);
        err = require('./sbAccess/sbSecretsHttp').sanitizeSbSecretError(err, req);
        console.error('Wystąpił błąd:', err);

        // Naruszenie unikalności to błąd użytkownika (409), nie awaria serwera.
        // ponytail: jeden generyczny komunikat z nazwą klucza, bez mapowania per encja
        const isDuplicateEntry = (err as any)?.code === 'ER_DUP_ENTRY';
        // Próba usunięcia wiersza słownika, do którego coś jeszcze się odwołuje,
        // to również błąd użytkownika (409), a nie awaria serwera.
        const isReferenced =
            (err as any)?.code === 'ER_ROW_IS_REFERENCED_2' ||
            (err as any)?.code === 'ER_ROW_IS_REFERENCED';
        // Błąd, który sam zna swój status HTTP (np. ForbiddenError z ProjectScopeGuard albo
        // walidacja wejścia), nie jest awarią serwera. Bez tego każda odmowa dostępu i każda
        // literówka użytkownika szłaby jako 500, czyli z mailem-raportem do zespołu.
        const explicitStatus = (err as any)?.status;
        const hasExplicitClientStatus =
            Number.isInteger(explicitStatus) &&
            explicitStatus >= 400 &&
            explicitStatus < 500;
        const statusCode = hasExplicitClientStatus
            ? explicitStatus
            : isDuplicateEntry || isReferenced
              ? 409
              : 500;

        const rawMessage = err instanceof Error ? err.message : 'Nieznany błąd';
        const duplicateKey = isDuplicateEntry
            ? /for key '(.+?)'/.exec(rawMessage)?.[1]
            : undefined;
        const message = isReferenced
            ? 'Nie można usunąć - rekord jest w użyciu.'
            : isDuplicateEntry
            ? `Rekord o takich danych już istnieje${duplicateKey ? ` (${duplicateKey})` : ''}`
            : rawMessage;

        const severity = resolveSeverity({
            source: 'express_error_middleware',
            env: process.env.NODE_ENV || 'production',
            message: rawMessage,
        });

        bugEventCaptureService.capture({
            error: err,
            source: 'express_error_middleware',
            env: process.env.NODE_ENV || 'production',
            requestContext: {
                path: req.path,
                method: req.method,
                statusCode,
                requestId: req.headers['x-request-id'],
            },
            userContext: {
                userName: req.session?.userData?.userName,
                systemRoleName: req.session?.userData?.systemRoleName,
            },
        });

        const shouldSendEmail =
            statusCode < 500
                ? false // błąd użytkownika - zostaje w bug events, bez maila
                : process.env.BUG_ERROR_MAIL_CRITICAL_ONLY === 'true'
                  ? severity === 'critical'
                  : true;
        if (shouldSendEmail) {
            void ToolsMail.sendServerErrorReport(err, req);
        }

        res.status(statusCode).send({ errorMessage: message });
    },
);

void listenAfterMongoReady(sessionStore, () => {
    app.listen(port, async () => {
        console.log(`server is listenning on port: ${port}`);
        ToolsDb.initialize();
        console.log('Db time zone set to +00:00');
        // LIS-2 — a misconfigured agent token must be loud, never silently inactive.
        reportAgentTokenConfig();
    });
}).catch(async error => {
    console.error('Server startup aborted: MongoDB session store is unavailable.', error);
    try {
        await client.close();
        await ToolsDb.pool.end();
    } catch (closeError) {
        console.error('Error closing database clients after startup failure:', closeError);
    } finally {
        process.exit(1);
    }
});


if (process.env.BUGFIX_DAILY_INBOX_CRON_ENABLED === 'true') {
    const expr = process.env.BUGFIX_DAILY_INBOX_CRON_EXPRESSION || '30 6 * * *';
    cron.schedule(expr, async () => {
        try {
            await generateDailyBugfixInbox();
        } catch (error) {
            console.error('[BugFixCron] Daily inbox failed:', error);
        }
    });
}

if (process.env.BUGFIX_RETENTION_CRON_ENABLED === 'true') {
    const expr = process.env.BUGFIX_RETENTION_CRON_EXPRESSION || '30 3 * * *';
    cron.schedule(expr, async () => {
        try {
            await runBugRetention();
        } catch (error) {
            console.error('[BugFixCron] Retention failed:', error);
        }
    });
}

/**
 * GUS-3 / D-GUS-3 — miesięczne porównanie całego słownika podmiotów z rejestrem GUS.
 * Domyślnie 1. dnia miesiąca o 5:30. Podmioty zmieniają nazwy i adresy rzadko, a GUS
 * aktualizuje rejestr z opóźnieniem tygodni, więc częściej nie ma po co.
 *
 * DOMYŚLNIE WYŁĄCZONY. Włączenie na produkcji to osobny checkpoint (GUS-5), po migracji
 * kolumn GUS na bazie produkcyjnej — dziś ich tam nie ma.
 *
 * PUŁAPKA P-2: na Heroku dyno usypia, więc to wyzwolenie może się w danym miesiącu
 * po prostu nie odbyć. Nic się wtedy nie psuje — kolejka „najdawniej sprawdzone
 * pierwsze" dogania sama przy następnym wywołaniu, ręcznym albo za miesiąc.
 */
if (process.env.GUS_SWEEP_CRON_ENABLED === 'true') {
    const expr = process.env.GUS_SWEEP_CRON_EXPRESSION || '30 5 1 * *';
    cron.schedule(expr, async () => {
        try {
            const summary = await runGusSweepUntilDone();
            console.log('[GusSweepCron] przebieg zakończony:', summary);
        } catch (error) {
            console.error('[GusSweepCron] przebieg nie powiódł się:', error);
        }
    });
}
