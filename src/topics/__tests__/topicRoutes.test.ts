jest.mock('../../index', () => ({ app: require('express')() }));
jest.mock('../../tools/ToolsDb', () => ({ transaction: (run: any) => run({}), sqlToString: (v: unknown) => v, getQueryCallbackAsync: jest.fn() }));
jest.mock('../TopicRepository');
jest.mock('../PlanningRepository');
jest.mock('../../mailboxes/MailboxController', () => ({ readableMailboxIds: async () => [5] }));
jest.mock('../../persons/projectAssignments/ProjectAssignmentRepository');
import express from 'express';
import { once } from 'events';
import { AddressInfo } from 'net';
import { app } from '../../index';
import projectScopedPolicy from '../../setup/Sessions/projectScopedPolicy';
import { SystemRoleName } from '../../types/sessionTypes';
import PlanningRepository from '../PlanningRepository';
import { dedupKey } from '../TopicController';
import TopicRepository from '../TopicRepository';

let session: any;
app.use(express.json(), (req: any, _res: unknown, next: () => void) => { req.session = session; next(); }, projectScopedPolicy);
require('../TopicRouters');
app.use((error: any, _req: unknown, res: any, _next: unknown) => res.status(500).send({ errorMessage: error.message }));

const repo = jest.mocked(TopicRepository);
const events = new Map<string, any>();
const record: any = { id: 3, contractId: 1, version: 2, closedAt: null, relations: [] };

async function call(method: string, path: string, body?: unknown) {
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
            method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, body: (await response.json()) as any };
    } finally {
        server.close();
    }
}

beforeEach(() => {
    session = { userData: { enviId: 8, systemRoleName: SystemRoleName.ENVI_EMPLOYEE, isPersonAgent: true } };
    events.clear();
    repo.findEvent.mockImplementation(async (person, requestId) => events.get(`${person}|${requestId}`));
    repo.addEvent.mockImplementation(async (_conn, e) => void events.set(`${e.personId}|${e.requestId}`, e));
    repo.contractProject.mockResolvedValue('P');
    repo.lockTopic.mockResolvedValue(record);
    repo.topicRecord.mockResolvedValue(record);
    repo.lockTopicState.mockResolvedValue({ contractId: 1, closedAt: null });
    repo.isEnviPerson.mockResolvedValue(true);
    repo.insertStep.mockResolvedValue(11);
    repo.stepRecord.mockResolvedValue({ id: 11, topicId: 3, version: 1 } as any);
});

const step = { contractId: 1, topicId: 3, action: 'Odpisać gminie.', personId: 5, requestId: 'req-00000001' };

test.each([SystemRoleName.CONTRACT_WORKER, SystemRoleName.CLIENT, SystemRoleName.ENVI_COOPERATOR, SystemRoleName.EXTERNAL_USER])(
    'rola zewnętrzna %s dostaje 403 na każdej trasie', async (role) => {
        session.userData.systemRoleName = role;
        for (const [method, path] of [['GET', '/v2/topics/board?projects=P'], ['GET', '/v2/topics/1'], ['POST', '/v2/topics'],
            ['PUT', '/v2/topics/1'], ['PUT', '/v2/topics/1/items'], ['POST', '/v2/topics/1/close'], ['POST', '/v2/topics/1/reopen'], ['POST', '/v2/topic-steps'], ['PUT', '/v2/topic-steps/1'], ['GET', '/v2/planning'], ['PUT', '/v2/planning']])
            expect((await call(method, path, method === 'GET' ? undefined : {})).status).toBe(403);
        expect(repo.loadBoard).not.toHaveBeenCalled();
    });

test('planowanie zapisuje tylko umowy w trakcie, a powód tylko przy odłożeniu', async () => {
    const planning = jest.mocked(PlanningRepository);
    planning.load.mockResolvedValue({ day: '2026-12-21', people: [], projects: [{ ourId: 'P', name: 'P', alias: null, contracts: [{ id: 1 }, { id: 2 }] as any }] });
    const put = async (body: object) => (await call('PUT', '/v2/planning', body)).status;
    expect(await put({ contractIds: [1, 9], state: 'discussed' })).toBe(409);
    expect(await put({ contractIds: [], state: 'discussed' })).toBe(400);
    expect(await put({ contractIds: [1], state: 'inny' })).toBe(400);
    expect(planning.save).not.toHaveBeenCalled();
    expect(await put({ contractIds: [1, 2, 2], state: 'later', note: ' brak decyzji ' })).toBe(200);
    expect(await put({ contractIds: [1], state: 'discussed', note: 'x' })).toBe(200);
    expect(planning.save.mock.calls).toEqual([[[1, 2], 'later', 'brak decyzji', 8], [[1], 'discussed', null, 8]]);
});

test('przypisanie jednego pisma lub maila: tylko z projektu umowy i czytelnej skrzynki, bez numeru wersji', async () => {
    const put = async (body: object) => (await call('PUT', '/v2/topics/3/items', body)).status;
    expect(await put({ kind: 'dispatch', id: 7, assigned: true })).toBe(400);
    expect(await put({ kind: 'mail', id: 7 })).toBe(400);
    repo.mailInProject.mockResolvedValue(false);
    expect(await put({ kind: 'mail', id: 7, assigned: true })).toBe(400);
    expect(repo.setItem).not.toHaveBeenCalled();
    repo.mailInProject.mockResolvedValue(true);
    expect(await put({ kind: 'mail', id: 7, assigned: true, requestId: 'req-00000007' })).toBe(200);
    expect(repo.mailInProject).toHaveBeenLastCalledWith(7, 'P', [5], expect.anything());
    expect(repo.setItem).toHaveBeenCalledWith(3, { kind: 'mail', id: 7, assigned: true }, expect.anything());
    expect(repo.bumpTopics).toHaveBeenCalledWith([3], expect.anything());
    expect(events.get('8|req-00000007')).toMatchObject({ kind: 'TOPIC_UPDATED', topicId: 3 });
    // Odpiąć wolno także to, czego w projekcie już nie ma, ale nie maila ze skrzynki, której osoba nie czyta.
    repo.mailInProject.mockResolvedValue(false);
    repo.mailReadable.mockResolvedValue(false);
    expect(await put({ kind: 'mail', id: 7, assigned: false })).toBe(403);
    repo.mailReadable.mockResolvedValue(true);
    expect(await put({ kind: 'mail', id: 7, assigned: false })).toBe(200);
    // Pismo zabiera ze sobą swój mail, więc nie może być drogą obok tej kontroli.
    repo.setItem.mockClear();
    repo.mailsOfLetter.mockResolvedValue([5, 7]);
    repo.mailReadable.mockResolvedValue(false);
    expect(await put({ kind: 'letter', id: 9, assigned: false })).toBe(403);
    expect(repo.setItem).not.toHaveBeenCalled();
    repo.mailsOfLetter.mockResolvedValue([]);
    expect(await put({ kind: 'letter', id: 9, assigned: false })).toBe(200);
});

test('projects=all czyta tablicę wszystkich projektów firmy', async () => {
    const projects = ['P', 'R'].map((ourId) => ({ ourId, name: ourId, alias: null }));
    repo.allProjects.mockResolvedValue(['P', 'R']);
    repo.loadBoard.mockResolvedValue({ projects, contracts: [], topics: [], topicCases: [], topicLetters: [], relations: [], steps: [], letters: [], tasks: [], topicNotes: [] });
    expect(await call('GET', '/v2/topics/board?projects=all')).toMatchObject({ status: 200, body: { projects } });
    expect(repo.loadBoard).toHaveBeenCalledWith(['P', 'R']);
});

test('stara wersja = 409 z aktualnym rekordem', async () => {
    const response = await call('PUT', '/v2/topics/3', { version: 1, title: 'Nowy' });
    expect(response).toMatchObject({ status: 409, body: { current: record } });
    expect(repo.updateTopic).not.toHaveBeenCalled();
});

test('powtórzony requestId oddaje pierwotny wynik bez drugiego zapisu; inna treść = 409', async () => {
    const first = await call('POST', '/v2/topic-steps', step);
    const second = await call('POST', '/v2/topic-steps', step);
    expect(first.status).toBe(200);
    expect(second).toEqual(first);
    expect(repo.insertStep).toHaveBeenCalledTimes(1);
    expect((await call('POST', '/v2/topic-steps', { ...step, action: 'Inaczej' })).status).toBe(409);
    expect(events.get('8|req-00000001')).toMatchObject({ personId: 8, isByAgent: true, kind: 'STEP_CREATED' });
});

test('przegrany wyścig z tym samym requestId oddaje wynik zwycięzcy', async () => {
    const winner = { id: 99 };
    await call('POST', '/v2/topic-steps', step);
    const stored = events.get('8|req-00000001');
    events.clear();
    repo.insertStep.mockImplementationOnce(async () => {
        // Równoległe żądanie zatwierdziło się pierwsze.
        events.set('8|req-00000001', { ...stored, after: winner });
        throw Object.assign(new Error('Duplicate entry for key uq_topic_events_request'), { code: 'ER_DUP_ENTRY' });
    });
    expect(await call('POST', '/v2/topic-steps', step)).toEqual({ status: 200, body: winner });
});

test('ten sam krok z pisma = 409 z istniejącym; skrót pomija wielkość liter, spacje i kropkę', async () => {
    const existing = { id: 4 } as any;
    repo.lettersInProject.mockResolvedValue(1);
    repo.stepByDedupKey.mockResolvedValue(existing);
    repo.insertStep.mockRejectedValue(Object.assign(new Error("Duplicate entry 'x' for key 'uq_topic_steps_dedup'"), { code: 'ER_DUP_ENTRY' }));
    const response = await call('POST', '/v2/topic-steps', { ...step, sourceLetterId: 70 });
    expect(response).toMatchObject({ status: 409, body: { step: existing } });
    await call('POST', '/v2/topic-steps', { ...step, sourceLetterId: 70, action: '  odpisać   GMINIE ', requestId: 'req-00000002' });
    const [a, b] = repo.insertStep.mock.calls.map(([data]) => data.dedupKey);
    expect(a).toEqual(expect.any(String));
    expect(b).toBe(a);
    expect(repo.stepByDedupKey).toHaveBeenLastCalledWith(a);
});

test('ustalenie ze spotkania ma jeden otwarty krok w temacie; zwykły tekst źródła nie blokuje', () => {
    const source = { status: 'OPEN', topicId: 3, contractId: 1, sourceText: 'Spotkanie nr 12 z 16.06.2027, ustalenie 12.01' } as const;
    const key = dedupKey({ ...source, action: 'Karty' });
    expect(key).toEqual(expect.any(String));
    expect(dedupKey({ ...source, action: 'Karty pomp' })).toBe(key);
    expect(dedupKey({ ...source, sourceText: 'Spotkanie nr 12 z 16.06.2027, ustalenie 12.02' })).not.toBe(key);
    expect(dedupKey({ ...source, topicId: 4 })).not.toBe(key);
    expect(dedupKey({ ...source, status: 'DONE' })).toBeNull();
    expect(dedupKey({ ...source, sourceText: 'telefon' })).toBeNull();
});

test('zamknięcie z otwartym krokiem = 400 z listą; bez kroków zamyka', async () => {
    repo.openSteps.mockResolvedValueOnce([{ id: 4 } as any]).mockResolvedValue([]);
    const body = { version: 2, basis: 'decyzja z 18.12' };
    expect(await call('POST', '/v2/topics/3/close', body)).toMatchObject({ status: 400, body: { openSteps: [{ id: 4 }] } });
    expect(repo.setClosed).not.toHaveBeenCalled();
    expect((await call('POST', '/v2/topics/3/close', body)).status).toBe(200);
    expect(repo.setClosed).toHaveBeenCalledWith(3, body.basis, {});
    expect((await call('POST', '/v2/topics/3/close', { version: 2 })).status).toBe(400);
});

test('zamknięty temat nie przyjmuje kroków, a umowa kroku musi się zgadzać', async () => {
    repo.lockTopicState.mockResolvedValueOnce({ contractId: 1, closedAt: new Date() }).mockResolvedValue({ contractId: 2, closedAt: null });
    expect((await call('POST', '/v2/topic-steps', step)).status).toBe(400);
    expect((await call('POST', '/v2/topic-steps', step)).status).toBe(400);
    expect(repo.insertStep).not.toHaveBeenCalled();
});

test('walidacja: dwóch wykonawców, zła data, obce pole, temat spoza projektu', async () => {
    for (const bad of [{ partyName: 'Gmina' }, { dueDate: '2026-02-30' }, { personIdFromBody: 1 }, { personId: null }])
        expect((await call('POST', '/v2/topic-steps', { ...step, ...bad })).status).toBe(400);
    repo.casesInProject.mockResolvedValue(0);
    expect((await call('POST', '/v2/topics', { contractId: 1, title: 'T', caseIds: [5] })).status).toBe(400);
    expect(repo.insertStep).not.toHaveBeenCalled();
    expect(repo.insertTopic).not.toHaveBeenCalled();
});

test('wykonanie i cofnięcie wykonania kroku', async () => {
    const open = { id: 11, contractId: 1, topicId: null, action: 'A', personId: 5, entityId: null, partyName: null, status: 'OPEN', version: 1, doneAt: null } as any;
    repo.lockStep.mockResolvedValueOnce(open).mockResolvedValueOnce({ ...open, status: 'DONE', version: 2, doneAt: '2026-12-20' });
    await call('PUT', '/v2/topic-steps/11', { version: 1, status: 'DONE', outcome: 'ustalone' });
    await call('PUT', '/v2/topic-steps/11', { version: 2, status: 'OPEN' });
    const [done, reopened] = repo.updateStep.mock.calls.map(([, data]) => data);
    expect(done).toMatchObject({ status: 'DONE', doneAt: expect.stringMatching(/^\d{4}-/), outcome: 'ustalone' });
    expect(reopened).toMatchObject({ status: 'OPEN', doneAt: null, outcome: null, evidence: null });
    expect(events.size).toBe(1);
});
