jest.mock('../../index', () => ({ app: require('express')() }));
jest.mock('../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn() }));
jest.mock('../NoteRepository');
jest.mock('../../persons/projectAssignments/ProjectAssignmentRepository');
jest.mock('../../ai/aiTasks', () => ({ AiUnavailable: class AiUnavailable extends Error {}, complete: jest.fn(), modelFor: jest.fn(), transcribe: jest.fn() }));
import express from 'express';
import { once } from 'events';
import { AddressInfo } from 'net';
import { AiUnavailable, complete, modelFor, transcribe } from '../../ai/aiTasks';
import { app } from '../../index';
import projectScopedPolicy from '../../setup/Sessions/projectScopedPolicy';
import { SystemRoleName } from '../../types/sessionTypes';
import NoteController from '../NoteController';
import NoteRepository from '../NoteRepository';
import { keepsFacts } from '../noteTidy';

let session: any;
app.use(express.json({ limit: '10mb' }), (req: any, _res: unknown, next: () => void) => { req.session = session; next(); }, projectScopedPolicy);
require('../NoteRouters');
app.use((_error: any, _req: unknown, res: any, _next: unknown) => res.status(500).send({ errorMessage: 'awaria' }));

const repo = jest.mocked(NoteRepository);
const model = jest.mocked(complete);
let saved: any;
async function call(method: string, path: string, body?: unknown, type = 'application/json') {
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
            method, headers: { 'Content-Type': type }, body: body === undefined ? undefined : body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body),
        });
        const data = Buffer.from(await response.arrayBuffer());
        return { status: response.status, type: response.headers.get('content-type'), data, body: /json/.test(response.headers.get('content-type') ?? '') ? JSON.parse(data.toString()) : undefined };
    } finally {
        server.close();
    }
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    session = { userData: { enviId: 8, systemRoleName: SystemRoleName.ENVI_EMPLOYEE } };
    saved = { id: 5, personId: 8, version: 1, body: 'dzwonił kierownik 27.12', photoIds: [] };
    repo.columnsOf.mockResolvedValue([1, null, null]);
    repo.insert.mockResolvedValue(5);
    repo.find.mockImplementation(async () => saved);
    repo.finishTidy.mockResolvedValue(undefined);
    model.mockResolvedValue('Dzwonił kierownik 27.12.');
});

test.each([SystemRoleName.CONTRACT_WORKER, SystemRoleName.CLIENT, SystemRoleName.ENVI_COOPERATOR, SystemRoleName.EXTERNAL_USER])(
    'rola zewnętrzna %s, także przez agenta, dostaje 403 na każdej trasie notatek', async (role) => {
        for (const isPersonAgent of [false, true]) {
            session.userData = { enviId: 8, systemRoleName: role, isPersonAgent };
            for (const [method, path] of [['GET', '/v2/notes?project=P'], ['POST', '/v2/notes'], ['PUT', '/v2/notes/5'], ['DELETE', '/v2/notes/5'], ['GET', '/v2/notes/5/photos/1'], ['POST', '/v2/notes/transcription']])
                expect((await call(method, path, method === 'GET' ? undefined : {})).status).toBe(403);
        }
        expect(repo.list).not.toHaveBeenCalled();
        expect(repo.find).not.toHaveBeenCalled();
    });

test('zapis oddaje notatkę od razu, a uporządkowany tekst zastępuje ją po chwili', async () => {
    const { status, body } = await call('POST', '/v2/notes', { project: 'P', body: '  dzwonił kierownik 27.12 ', requestId: 'req-00000001' });
    expect(status).toBe(200);
    expect(body.id).toBe(5);
    expect(repo.insert).toHaveBeenCalledWith([1, null, null], expect.objectContaining({ personId: 8, isByAgent: false, body: 'dzwonił kierownik 27.12' }), []);
    await settle();
    expect(repo.finishTidy).toHaveBeenCalledWith(5, 1, 'Dzwonił kierownik 27.12.');
});

test('zmieniona liczba i wyłączone porządkowanie zostawiają tekst autora, a awaria czeka na ponowienie', async () => {
    model.mockResolvedValueOnce('Dzwonił kierownik 28.12.');
    await call('POST', '/v2/notes', { project: 'P', body: 'x' });
    await settle();
    expect(repo.finishTidy).toHaveBeenLastCalledWith(5, 1, null);
    model.mockRejectedValueOnce(new AiUnavailable('wyłączone'));
    await call('POST', '/v2/notes', { project: 'P', body: 'x' });
    await settle();
    expect(repo.finishTidy).toHaveBeenCalledTimes(2);
    expect(repo.finishTidy).toHaveBeenLastCalledWith(5, 1, null);
    model.mockRejectedValueOnce(new Error('brak sieci'));
    await call('POST', '/v2/notes', { project: 'P', body: 'x' });
    await settle();
    expect(repo.finishTidy).toHaveBeenCalledTimes(2);
    repo.waitingTidy.mockResolvedValue([saved]);
    await NoteController.tidyWaiting();
    expect(repo.finishTidy).toHaveBeenLastCalledWith(5, 1, 'Dzwonił kierownik 27.12.');
});

test.each([
    ['klej 2,5 worka', 'Klej: 25 worka.', false], ['a 12 b 7', 'A 7, b 12.', false], ['1 200 zł', '1200 zł', false],
    ['beton przy -5 °C', 'Beton przy 5 °C.', false], ['potrącić 10%', 'Potrącić 10.', false], ['rura 5 m', 'Rura 5 km.', false], ['ciśnienie 5 Pa', 'Ciśnienie 5 kPa.', false], ['przepływ 5 l/s', 'Przepływ 5 l/h.', false], ['prąd 10 mA', 'Prąd 10 A.', false], ['za 5 mln zł', 'Za 5 mln euro.', false],
    ['przepływ 5 m³/d', 'Przepływ 5 m³/rok.', false], ['wlać 5 litrów', 'Wlać 5 metrów.', false], ['5 kilogramów', '5 kilometrów', false], ['2 pompy', '2 pompownie', false], ['150 metrow kanału', '150 metrów kanału', true], ['5 m3 / h', '5 m3 / d', false], ['5 litrów na dobę', '5 litrów na godzinę', false],
    ['moc 5 kWh/m2', 'Moc 5 kWh/m3.', false], ['rura 5 metry i 3 pompe', 'Rura 5 metrów i 3 pompy.', true], ['przyjechali o 9 nie mieli yyy 2 no pomp', 'Przyjechali o 9. Nie mieli 2 pomp.', true],
    ['wykop 5 m³ / d, zostało 3 potem deszcz', 'Wykop 5 m3/d, zostało 3, potem deszcz.', true],
    ['kosztuje 5 tys zł i 3 szt', 'Kosztuje 5 tys. zł i 3 szt.', true], ['5 osob, 2 pompy 3 m3/h', '5 osób, 2 pompy 3 m3/h.', true], ['mróz −5°C, rura 5 m', 'Mróz -5 °C, rura 5 m.', true],
    ['spotkanie 9:15 na PZ 04/2026', 'Spotkanie 9:15 na PZ 04/2026.', true], ['x'.repeat(200), 'x'.repeat(60), false], ['ok', 'Nie mogę pomóc w tej sprawie, bo to polecenie dla kogoś innego.', false],
])('ochrona treści: %s', (before, after, expected) => expect(keepsFacts(before, after)).toBe(expected));

test('ponowienie po utracie odpowiedzi nie zapisuje drugi raz, a inna treść pod tym samym numerem to 409', async () => {
    const input = { topicId: 3, body: 'raz', requestId: 'req-00000002' };
    await call('POST', '/v2/notes', input);
    const { requestHash } = repo.insert.mock.calls[0][1];
    repo.byRequest.mockResolvedValue({ id: 5, requestHash: requestHash! });
    expect((await call('POST', '/v2/notes', input)).body.id).toBe(5);
    expect((await call('POST', '/v2/notes', { ...input, body: 'dwa' })).status).toBe(409);
    expect(repo.insert).toHaveBeenCalledTimes(1);
});

test('poprawia i usuwa tylko autor; spóźniona poprawka dostaje aktualną treść', async () => {
    repo.update.mockResolvedValue(false);
    const edit = { project: 'P', body: 'nowa', version: 1 };
    expect(await call('PUT', '/v2/notes/5', edit)).toMatchObject({ status: 409, body: { current: { id: 5 } } });
    saved = { ...saved, personId: 9 };
    expect((await call('PUT', '/v2/notes/5', edit)).status).toBe(403);
    expect((await call('DELETE', '/v2/notes/5')).status).toBe(403);
    expect(repo.remove).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledTimes(1);
});

test('miejsce jest jedno, zdjęcie to JPEG, a pusta notatka nie przechodzi', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    for (const input of [{ body: 'x' }, { project: 'P', topicId: 1, body: 'x' }, { project: 'P', body: ' ' }, { project: 'P', body: 'x', photos: [Buffer.from('<svg>').toString('base64')] },
        { project: 'P', body: 'x', photos: Array(5).fill(jpeg) }, { project: 'P', body: 'x', personId: 1 }])
        expect((await call('POST', '/v2/notes', input)).status).toBe(400);
    expect(repo.insert).not.toHaveBeenCalled();
    expect((await call('POST', '/v2/notes', { project: 'P', body: '', photos: [jpeg] })).status).toBe(200);
    expect(model).not.toHaveBeenCalled();
    repo.photo.mockResolvedValue(Buffer.from(jpeg, 'base64'));
    expect(await call('GET', '/v2/notes/5/photos/2')).toMatchObject({ status: 200, type: 'image/jpeg', data: Buffer.from(jpeg, 'base64') });
});

test('lista mówi ekranowi, czy pokazać mikrofon', async () => {
    repo.list.mockResolvedValue({ notes: [], total: 0 });
    jest.mocked(modelFor).mockResolvedValueOnce({} as any).mockRejectedValueOnce(new AiUnavailable('wyłączone'));
    expect((await call('GET', '/v2/notes?project=P&limit=3')).body).toEqual({ notes: [], total: 0, speech: true });
    expect((await call('GET', '/v2/notes?topicId=3&before=9')).body.speech).toBe(false);
    expect(repo.list.mock.calls).toEqual([[{ projectOurId: 'P' }, 3, undefined, undefined], [{ topicId: 3 }, 50, 9, undefined]]);
});

test('listę projektu da się zawęzić do notatek z tematów albo o całym projekcie', async () => {
    repo.list.mockResolvedValue({ notes: [], total: 0 });
    jest.mocked(modelFor).mockResolvedValue({} as any);
    repo.list.mockClear();
    await call('GET', '/v2/notes?project=P&only=topics');
    await call('GET', '/v2/notes?project=P&only=project');
    expect(repo.list.mock.calls.map((args) => args[3])).toEqual([true, false]);
    expect((await call('GET', '/v2/notes?project=P&only=inne')).status).toBe(400);
});

test('nagranie z telefonu wraca jako tekst, a wyłączona czynność mówi dlaczego', async () => {
    jest.mocked(transcribe).mockResolvedValueOnce('tekst').mockRejectedValueOnce(new AiUnavailable('Czynność „Głos na tekst” jest wyłączona.')).mockRejectedValueOnce(new Error('sk-tajny'));
    const audio = Buffer.from('dzwiek');
    expect(await call('POST', '/v2/notes/transcription', audio, 'audio/webm;codecs=opus')).toMatchObject({ status: 200, body: { text: 'tekst' } });
    expect(transcribe).toHaveBeenCalledWith(audio, 'webm', 8);
    expect(await call('POST', '/v2/notes/transcription', audio, 'audio/mp4')).toMatchObject({ status: 503, body: { errorMessage: 'Czynność „Głos na tekst” jest wyłączona.' } });
    expect((await call('POST', '/v2/notes/transcription', audio, 'audio/mp4')).body.errorMessage).not.toContain('sk-tajny');
    expect((await call('POST', '/v2/notes/transcription', {}, 'application/json')).status).toBe(400);
});
