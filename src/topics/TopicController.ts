import { createHash } from 'crypto';
import ToolsDb from '../tools/ToolsDb';
import { Board, buildBoard, letterOwners, ProjectLetter, replyStates, warsawDay } from './boardRules';
import TopicRepository, { Conn, TopicEvent } from './TopicRepository';
import { Relation, Step, TopicError, TopicRecord } from './topicTypes';
import TopicValidator, { planningReview, TopicData } from './TopicValidator';
import PlanningRepository, { Planning } from './PlanningRepository';
import ScrumboardEvents from '../scrumboard/ScrumboardEvents';

export type Actor = { personId: number; isByAgent: boolean };

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = (s: string | null) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.;,!]+$/, '').trim();

const MEETING_SOURCE = /^Spotkanie nr \d+ z .+, ustalenie [\d.]+$/;

/** Klucz powtórki: tylko otwarty krok, który powstał z pisma albo z ustalenia ze spotkania. */
export function dedupKey(s: Partial<Step>): string | null {
    if (s.status !== 'OPEN') return null;
    // Jedno ustalenie to jeden otwarty krok tematu, także gdy dwie osoby klikną naraz albo poprawią treść.
    if (!s.sourceLetterId) return s.topicId && MEETING_SOURCE.test(s.sourceText ?? '') ? sha(['spotkanie', s.topicId, s.sourceText]) : null;
    return sha([s.contractId, s.topicId ?? null, s.sourceLetterId, s.personId ?? null, s.entityId ?? null, normalized(s.partyName ?? null), normalized(s.action ?? null)]);
}

const relationKey = (r: Relation) => `${r.topicId}|${r.kind}|${r.direction}`;
const conflict = (current: unknown) =>
    new TopicError(409, 'Ktoś zmienił ten rekord. Odśwież i spróbuj ponownie.', { current });

export default class TopicController {
    static async board(query: unknown): Promise<Board> {
        const { ourIds: asked, allClosed } = TopicValidator.projects(query);
        const ourIds = asked === 'ALL' ? await TopicRepository.allProjects() : asked;
        const data = await TopicRepository.loadBoard(ourIds);
        const missing = ourIds.filter((id) => !data.projects.some((p) => p.ourId.toLowerCase() === id.toLowerCase()));
        if (missing.length) throw new TopicError(404, `Nie ma projektu: ${missing.join(', ')}.`);
        return buildBoard(data, warsawDay(), allClosed);
    }

    /** Oznacza umowy na bieżącym planowaniu i oddaje cały jego stan. Otwarty Scrumboard dostaje zmianę od razu. */
    static async review(actor: Actor, input: unknown): Promise<Planning> {
        const { contractIds, state, note } = planningReview(input);
        const now = new Set((await PlanningRepository.load()).projects.flatMap((p) => p.contracts.map((c) => c.id)));
        if (contractIds.some((id) => !now.has(id))) throw new TopicError(409, 'Umowy nie ma już na planowaniu. Odśwież.');
        await PlanningRepository.save(contractIds, state, note, actor.personId);
        for (const contractId of contractIds)
            ScrumboardEvents.broadcast('contract-discussed-changed', { contractId, discussed: state === 'discussed', byPersonId: actor.personId });
        return PlanningRepository.load();
    }

    static async details(topicId: number) {
        const topic = await TopicRepository.topicRecord(topicId);
        if (!topic) throw new TopicError(404, 'Nie ma takiego tematu.');
        const projectOurId = (await TopicRepository.contractProject(topic.contractId))!;
        const [data, cases, steps, history] = await Promise.all([
            TopicRepository.loadBoard([projectOurId]),
            TopicRepository.topicCases(topicId),
            TopicRepository.topicSteps(topicId),
            TopicRepository.topicHistory(topicId),
        ]);
        const today = warsawDay();
        const states = replyStates(data.letters, today);
        // Temat zamknięty pokazuje swoje pisma; otwarte konkurują o nie tylko między sobą.
        const candidates = new Set(data.topics.filter((t) => !t.closedAt || t.id === topicId).map((t) => t.id));
        const own = data.letters.filter((p) => letterOwners(p, candidates, data.topicLetters, data.topicCases).includes(topicId));
        const answered = new Map<number, number>();
        const shown = new Map<number, ProjectLetter>(own.map((p) => [p.id, p]));
        for (const p of own)
            for (const reply of states.get(p.id)!.replies) {
                shown.set(reply.id, reply);
                answered.set(reply.id, p.id);
            }
        return {
            topic: { ...topic, leadName: data.topics.find((t) => t.id === topicId)?.leadName ?? null },
            contract: data.contracts.find((c) => c.id === topic.contractId)!,
            steps,
            letters: Array.from(shown.values())
                .sort((a, b) => (b.registrationDate ?? '').localeCompare(a.registrationDate ?? '') || b.id - a.id)
                .map((p) => ({
                    id: p.id,
                    isOur: p.isOur,
                    number: p.number,
                    description: p.description,
                    status: p.status,
                    registrationDate: p.registrationDate,
                    creationDate: p.creationDate,
                    responseDueDate: p.responseDueDate,
                    sentAt: p.sentAt,
                    responseIKNumber: p.responseIKNumber || null,
                    needsReply: states.get(p.id)!.needsReply,
                    replyToLetterId: answered.get(p.id) ?? null,
                    documentUrl: p.documentUrl,
                    folderUrl: p.folderUrl,
                })),
            cases,
            relations: topic.relations.map((r) => ({
                ...r,
                title: data.relations
                    .map((row) => (row.fromTopicId === r.topicId ? row.fromTitle : row.toTopicId === r.topicId ? row.toTitle : null))
                    .find(Boolean) ?? '',
            })),
            history,
        };
    }

    static createTopic(actor: Actor, body: unknown): Promise<TopicRecord> {
        const input = TopicValidator.createTopic(body);
        return this.write(actor, input.requestId, ['createTopic', input], async (conn) => {
            const project = await this.projectOf(input.contractId, conn);
            await this.checkTopic(input.data, project, null, conn);
            const id = await TopicRepository.insertTopic(input.contractId, input.data, conn);
            await this.saveLinks(id, input.data, [], conn);
            const after = (await TopicRepository.topicRecord(id, conn))!;
            return { kind: 'TOPIC_CREATED', contractId: input.contractId, topicId: id, stepId: null, before: null, after };
        });
    }

    static updateTopic(actor: Actor, topicId: number, body: unknown): Promise<TopicRecord> {
        const input = TopicValidator.updateTopic(body);
        return this.write(actor, input.requestId, ['updateTopic', topicId, input], async (conn) => {
            const before = await this.lockedTopic(topicId, input.version, conn);
            const project = await this.projectOf(before.contractId, conn);
            await this.checkTopic(input.data, project, topicId, conn);
            const touch = Object.keys(input.data).some((key) => key !== 'checkedAt');
            await TopicRepository.updateTopic(topicId, input.data, touch, conn);
            await this.saveLinks(topicId, input.data, before.relations, conn);
            const after = (await TopicRepository.topicRecord(topicId, conn))!;
            return { kind: 'TOPIC_UPDATED', contractId: before.contractId, topicId, stepId: null, before, after };
        });
    }

    /** Bez wersji tematu: dopisanie jednej pozycji nie nadpisuje cudzej zmiany. */
    static setItem(actor: Actor, topicId: number, body: unknown, mailboxIds: () => Promise<number[]>): Promise<TopicRecord> {
        const input = TopicValidator.item(body);
        const { item } = input;
        return this.write(actor, input.requestId, ['setItem', topicId, item], async (conn) => {
            const before = await TopicRepository.lockTopic(topicId, conn);
            if (!before) throw new TopicError(404, 'Nie ma takiego tematu.');
            if (!item.assigned) {
                // Odpięcie pisma zdejmuje też jego maila, więc obowiązuje ta sama kontrola skrzynki.
                const mailId = item.kind === 'mail' ? item.id : await TopicRepository.mailOfLetter(topicId, item.id, conn);
                if (mailId && !(await TopicRepository.mailReadable(mailId, await mailboxIds(), conn)))
                    throw new TopicError(403, item.kind === 'mail' ? 'Nie masz dostępu do skrzynki tego maila.' : 'To pismo trafiło do tematu razem z mailem ze skrzynki, do której nie masz dostępu.');
            } else {
                const project = await this.projectOf(before.contractId, conn);
                if (item.kind === 'letter') await this.checkTopic({ letterIds: [item.id] }, project, topicId, conn);
                else if (!(await TopicRepository.mailInProject(item.id, project, await mailboxIds(), conn)))
                    throw new TopicError(400, 'Mail musi należeć do projektu umowy.');
            }
            await TopicRepository.setItem(topicId, item, conn);
            await TopicRepository.bumpTopics([topicId], conn);
            const after = (await TopicRepository.topicRecord(topicId, conn))!;
            return { kind: 'TOPIC_UPDATED', contractId: before.contractId, topicId, stepId: null, before, after };
        });
    }

    static closeTopic(actor: Actor, topicId: number, body: unknown): Promise<TopicRecord> {
        const input = TopicValidator.closeTopic(body);
        return this.write(actor, input.requestId, ['closeTopic', topicId, input], async (conn) => {
            const before = await this.lockedTopic(topicId, input.version, conn);
            if (before.closedAt) throw new TopicError(400, 'Temat jest już zamknięty.');
            const openSteps = await TopicRepository.openSteps(topicId, conn);
            if (openSteps.length)
                throw new TopicError(400, `Najpierw wykonaj albo unieważnij otwarte kroki (${openSteps.length}).`, { openSteps });
            await TopicRepository.setClosed(topicId, input.basis, conn);
            const after = (await TopicRepository.topicRecord(topicId, conn))!;
            return { kind: 'TOPIC_CLOSED', contractId: before.contractId, topicId, stepId: null, before, after };
        });
    }

    static reopenTopic(actor: Actor, topicId: number, body: unknown): Promise<TopicRecord> {
        const input = TopicValidator.reopenTopic(body);
        return this.write(actor, input.requestId, ['reopenTopic', topicId, input], async (conn) => {
            const before = await this.lockedTopic(topicId, input.version, conn);
            if (!before.closedAt) throw new TopicError(400, 'Temat nie jest zamknięty.');
            await TopicRepository.setClosed(topicId, null, conn);
            const after = (await TopicRepository.topicRecord(topicId, conn))!;
            return { kind: 'TOPIC_REOPENED', contractId: before.contractId, topicId, stepId: null, before, after };
        });
    }

    static createStep(actor: Actor, body: unknown): Promise<Step> {
        const input = TopicValidator.createStep(body);
        const step: Partial<Step> = { topicId: null, personId: null, entityId: null, partyName: null, ...input.data, contractId: input.contractId, status: 'OPEN' };
        return this.unique(step, () =>
            this.write(actor, input.requestId, ['createStep', input], async (conn) => {
                await this.checkStep(step, null, conn);
                const id = await TopicRepository.insertStep({ ...step, dedupKey: dedupKey(step) }, conn);
                const after = (await TopicRepository.stepRecord(id, conn))!;
                return { kind: 'STEP_CREATED', contractId: input.contractId, topicId: after.topicId, stepId: id, before: null, after };
            })
        );
    }

    static updateStep(actor: Actor, stepId: number, body: unknown): Promise<Step> {
        const input = TopicValidator.updateStep(body);
        let next: Partial<Step> = {};
        return this.unique(() => next, () =>
            this.write(actor, input.requestId, ['updateStep', stepId, input], async (conn) => {
                const before = await TopicRepository.lockStep(stepId, conn);
                if (!before) throw new TopicError(404, 'Nie ma takiego kroku.');
                if (before.version !== input.version) throw conflict(before);
                const data = { ...input.data };
                // Nowy wykonawca zastępuje poprzedniego.
                if (data.personId || data.entityId || data.partyName)
                    Object.assign(data, { personId: data.personId ?? null, entityId: data.entityId ?? null, partyName: data.partyName ?? null });
                const status = data.status ?? before.status;
                data.doneAt = status === 'DONE' ? data.doneAt ?? before.doneAt ?? warsawDay() : null;
                if (status === 'OPEN' && before.status !== 'OPEN') {
                    data.outcome ??= null;
                    data.evidence ??= null;
                }
                next = { ...before, ...data };
                await this.checkStep(next, before, conn);
                await TopicRepository.updateStep(stepId, { ...data, dedupKey: dedupKey(next) }, conn);
                const after = (await TopicRepository.stepRecord(stepId, conn))!;
                const kind = status === before.status ? 'STEP_UPDATED' : { OPEN: 'STEP_REOPENED', DONE: 'STEP_DONE', VOID: 'STEP_VOIDED' }[status];
                return { kind, contractId: before.contractId, topicId: after.topicId, stepId, before, after };
            })
        );
    }

    private static async projectOf(contractId: number, conn: Conn) {
        const project = await TopicRepository.contractProject(contractId, conn);
        if (!project) throw new TopicError(400, 'Nie ma takiej umowy.');
        return project;
    }

    private static async lockedTopic(topicId: number, version: number, conn: Conn) {
        const topic = await TopicRepository.lockTopic(topicId, conn);
        if (!topic) throw new TopicError(404, 'Nie ma takiego tematu.');
        if (topic.version !== version) throw conflict(topic);
        return topic;
    }

    private static async checkTopic(data: TopicData, project: string, topicId: number | null, conn: Conn) {
        if (data.leadPersonId && !(await TopicRepository.isEnviPerson(data.leadPersonId, conn)))
            throw new TopicError(400, 'Prowadzący musi być osobą z ENVI.');
        if (data.caseIds && (await TopicRepository.casesInProject(data.caseIds, project, conn)) !== data.caseIds.length)
            throw new TopicError(400, 'Sprawy PS muszą należeć do projektu umowy.');
        if (data.letterIds && (await TopicRepository.lettersInProject(data.letterIds, project, conn)) !== data.letterIds.length)
            throw new TopicError(400, 'Pisma muszą należeć do projektu umowy.');
        if (data.relations) {
            const others = Array.from(new Set(data.relations.map((r) => r.topicId)));
            if (topicId && others.includes(topicId)) throw new TopicError(400, 'Temat nie może mieć relacji do siebie.');
            if ((await TopicRepository.existingTopics(others, conn)) !== others.length)
                throw new TopicError(400, 'Relacja wskazuje temat, którego nie ma.');
        }
    }

    private static async saveLinks(topicId: number, data: TopicData, before: Relation[], conn: Conn) {
        if (data.caseIds) await TopicRepository.replaceLinks('Topics_Cases', topicId, data.caseIds, conn);
        if (data.letterIds) await TopicRepository.replaceLinks('Topics_Letters', topicId, data.letterIds, conn);
        if (!data.relations) return;
        const old = new Set(before.map(relationKey));
        const now = new Set(data.relations.map(relationKey));
        const changed = [...before.filter((r) => !now.has(relationKey(r))), ...data.relations.filter((r) => !old.has(relationKey(r)))];
        await TopicRepository.replaceRelations(topicId, data.relations, conn);
        await TopicRepository.bumpTopics(Array.from(new Set(changed.map((r) => r.topicId))), conn);
    }

    private static async checkStep(step: Partial<Step>, before: Step | null, conn: Conn) {
        const project = await this.projectOf(step.contractId!, conn);
        if ([step.personId, step.entityId, step.partyName].filter(Boolean).length !== 1)
            throw new TopicError(400, 'Wskaż dokładnie jedno: osobę ENVI, stronę z bazy albo nazwę strony.');
        const moved = !before || step.topicId !== before.topicId;
        const reopened = before !== null && before.status !== 'OPEN' && step.status === 'OPEN';
        if (step.topicId) {
            const topic = await TopicRepository.lockTopicState(step.topicId, conn);
            if (!topic) throw new TopicError(400, 'Nie ma takiego tematu.');
            if (topic.contractId !== step.contractId) throw new TopicError(400, 'Krok musi mieć tę samą umowę co temat.');
            if (topic.closedAt && (moved || reopened)) throw new TopicError(400, 'Zamknięty temat nie przyjmuje kroków.');
        }
        // Sprawdzamy tylko to, co się zmienia: stary krok nie blokuje się, gdy np. osoba odeszła.
        if (step.personId && step.personId !== before?.personId && !(await TopicRepository.isEnviPerson(step.personId, conn)))
            throw new TopicError(400, 'Krok po naszej stronie wskazuje osobę z ENVI.');
        if (step.entityId && step.entityId !== before?.entityId && !(await TopicRepository.entityExists(step.entityId, conn)))
            throw new TopicError(400, 'Nie ma takiej strony w bazie.');
        if (step.sourceLetterId && step.sourceLetterId !== before?.sourceLetterId &&
            (await TopicRepository.lettersInProject([step.sourceLetterId], project, conn)) !== 1)
            throw new TopicError(400, 'Pismo źródłowe musi należeć do projektu umowy.');
    }

    /** Drugi otwarty krok z tego samego pisma albo ustalenia: baza odmawia (DedupKey), my oddajemy istniejący. */
    private static async unique(step: Partial<Step> | (() => Partial<Step>), run: () => Promise<Step>) {
        try {
            return await run();
        } catch (error: any) {
            if (error?.code !== 'ER_DUP_ENTRY' || !String(error.message).includes('uq_topic_steps_dedup')) throw error;
            const key = dedupKey(typeof step === 'function' ? step() : step)!;
            throw new TopicError(409, 'Taki krok już jest otwarty.', { step: await TopicRepository.stepByDedupKey(key) });
        }
    }

    /**
     * Zmiana i wpis historii w jednej transakcji. Ponowienie z tym samym requestId oddaje pierwotny wynik,
     * także gdy przegrało równoległy wyścig (unikalność, wersja) - dlatego pytamy o zdarzenie również po błędzie.
     */
    private static async write<T>(
        actor: Actor,
        requestId: string | null,
        operation: unknown,
        work: (conn: Conn) => Promise<TopicEvent & { after: T }>
    ): Promise<T> {
        const requestHash = requestId ? sha(operation) : null;
        const replay = async () => {
            if (!requestId) return undefined;
            const event = await TopicRepository.findEvent(actor.personId, requestId);
            if (event && event.requestHash !== requestHash) throw new TopicError(409, 'Ten requestId był już użyty z inną treścią.');
            return event;
        };
        const done = await replay();
        if (done) return done.after;
        const run = () =>
            ToolsDb.transaction<T>(async (conn) => {
                const event = await work(conn);
                await TopicRepository.addEvent(conn, { ...event, ...actor, requestId, requestHash });
                return event.after;
            });
        try {
            // Zakleszczenie cofa całą transakcję, więc jedno powtórzenie jest bezpieczne.
            return await run().catch((error) => {
                if (error?.code !== 'ER_LOCK_DEADLOCK') throw error;
                return run();
            });
        } catch (error) {
            const winner = await replay();
            if (winner) return winner.after;
            throw error;
        }
    }
}
