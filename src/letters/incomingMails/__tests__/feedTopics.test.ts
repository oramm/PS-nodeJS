jest.mock('../../../tools/ToolsDb', () => ({ getQueryCallbackAsync: jest.fn(), sqlToString: (v: unknown) => v }));
import type { Candidate, Links } from '../feedPage';
import { assignTopics, TopicLink } from '../feedTopics';

const date = '2026-07-01T12:00:00.000Z';
const base = { inScope: 1, textMatch: 1 };
const letter = (id: number, links: Links = {}, data = {}, mailId: number | null = null): Candidate => ({ ...base, kind: 'letter', id, mailId, links: { project: 1, contract: 2, ...links },
    data: { number: 'P-' + id, description: 'Opis', isOur: 0, status: null, registrationDate: '2026-07-01', creationDate: '2026-07-01', ...data } } as Candidate);
const mail = (id: number, thread: string, links: Links = {}, role = 'ABOUT'): Candidate => ({ ...base, kind: 'mail', id, date, thread, attention: 0, active: 1, links,
    data: { subject: 's', from: 'a', snippet: '', mailboxId: 5, direction: 'IN', letters: links.regarding ? [{ id: links.regarding, number: '', role }] : [] } } as Candidate);
const dispatch = (id: number, links: Links, copyId: number | null = null): Candidate => ({ ...base, kind: 'dispatch', id, date, copyId, numberMatch: 0, links,
    data: { letterId: null, subject: 's', state: 'SENT', copyState: 'OK', createdBy: 8, author: 'A', mailboxId: 5 } } as Candidate);
const link = (topicId: number, to: Partial<TopicLink>): TopicLink => ({ topicId, title: 'T' + topicId, contractId: 2, closed: false, letterId: null, mailId: null, caseId: null, ...to });
const reasons = (rows: Candidate[], links: TopicLink[]) =>
    Object.fromEntries([...assignTopics(rows, links)].map(([key, topics]) => [key, topics.map((t) => t.id + ':' + t.by).join(' ')]));

test('pismo przypisane wprost pociąga maile, wysyłki i naszą odpowiedź; reszta bez sprawy', () => {
    expect(reasons([
        letter(1), letter(2, { related: 'P-1' }, { isOur: 1 }), letter(3),
        mail(7, 'a', { regarding: 1 }), mail(8, 'b'), dispatch(4, { letter: 2 }),
    ], [link(3, { letterId: 1 })])).toEqual({ 'letter:1': '3:DIRECT', 'letter:2': '3:REPLY', 'mail:7': '3:LETTER', 'dispatch:4': '3:LETTER' });
});
test('przypisany mail pociąga swój wątek i odpowiedź wysłaną z PS razem z kopią', () => {
    expect(reasons([mail(7, 'a'), mail(8, 'a'), mail(9, 'b'), mail(10, 'c'), dispatch(4, { source: 7 }, 9)], [link(3, { mailId: 7 })]))
        .toEqual({ 'mail:7': '3:DIRECT', 'mail:8': '3:THREAD', 'mail:9': '3:THREAD', 'dispatch:4': '3:THREAD' });
});
test('przypisany mail, z którego powstało pismo, przypisuje pismo', () => {
    expect(reasons([letter(1, { mails: '7,8' }, {}, 7), mail(7, 'a')], [link(3, { mailId: 7 })])).toMatchObject({ 'letter:1': '3:DIRECT' });
    // Drugi mail tego samego pisma też wystarczy.
    expect(reasons([letter(1, { mails: '7,8' }, {}, 7), mail(8, 'b')], [link(3, { mailId: 8 })])).toMatchObject({ 'letter:1': '3:DIRECT' });
});
test('rozmowa o piśmie z tematu wchodzi do tematu z powodem „ta sama rozmowa”', () => {
    expect(reasons([letter(1), mail(7, 'a', { regarding: 1 }, 'CARRIES'), mail(8, 'a', { regarding: 1 }, 'THREAD')], [link(3, { letterId: 1 })]))
        .toEqual({ 'letter:1': '3:DIRECT', 'mail:7': '3:LETTER', 'mail:8': '3:THREAD' });
});
test('odpowiedź na pismo jest mocniejszym powodem niż wspólna sprawa rejestrowa', () => {
    expect(reasons([letter(1, { cases: '70' }), letter(2, { cases: '70', related: 'P-1' }, { isOur: 1 })], [link(3, { letterId: 1 }), link(3, { caseId: 70 })]))
        .toEqual({ 'letter:1': '3:DIRECT', 'letter:2': '3:REPLY' });
});
test('wspólna sprawa rejestrowa i dwie sprawy naraz; mocniejszy powód wygrywa', () => {
    expect(reasons([letter(1, { cases: '70,71' }), mail(7, 'a', { cases: 71 })], [link(3, { letterId: 1 }), link(3, { caseId: 70 }), link(4, { caseId: 71 })]))
        .toEqual({ 'letter:1': '3:DIRECT 4:CASE', 'mail:7': '4:CASE' });
});
