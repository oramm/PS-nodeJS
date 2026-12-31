import Setup from '../setup/Setup';
import { readDocumentBody } from '../sbAccess/fidmanPilotDocuments';
import TopicRepository from './TopicRepository';
import { TopicError } from './topicTypes';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const day = (value: unknown) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

/** Ustalenia z wydanych notatek FIDmana dla spraw tematu. Czytane na żywo: PS ich nie przechowuje. */
export async function topicMeetings(topicId: number) {
    const topic = await TopicRepository.topicRecord(topicId);
    if (!topic) throw new TopicError(404, 'Nie ma takiego tematu.');
    const { baseUrl, token } = Setup.FidmanSync;
    if (!topic.caseIds.length || !baseUrl || !token) return { available: false, arrangements: [] };
    const contractOf = new Map((await TopicRepository.topicCases(topicId)).map((c: { id: number; contractId: number }) => [c.id, c.contractId]));
    let body: Record<string, unknown>;
    try {
        const reply = await fetch(baseUrl.replace(/\/$/, '') + '/api/ps-sync/meetings/cases', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ caseIds: topic.caseIds.slice(0, 500) }),
        });
        if (reply.status !== 200) {
            void reply.body?.cancel().catch(() => undefined);
            // Starszy FIDman nie ma spotkań: sekcji po prostu nie ma.
            if (reply.status === 404) return { available: false, arrangements: [] };
            throw new Error('status ' + reply.status);
        }
        body = await readDocumentBody(reply, 2_097_152);
    } catch (error) {
        console.warn('[tematy] ustalenia ze spotkań', (error as Error)?.message);
        throw new TopicError(503, 'Nie udało się wczytać ustaleń ze spotkań z FIDmana.');
    }
    // Numer sprawy wpisany przy innej umowie nie może wnieść jej ustaleń do tego tematu.
    const rows = (Array.isArray(body.arrangements) ? (body.arrangements as Record<string, unknown>[]) : [])
        .filter((r) => typeof r.psContractId === 'number' && contractOf.get(Number(r.caseId)) === r.psContractId);
    return {
        available: true,
        arrangements: rows.map((r) => ({
            id: text(r.id), number: text(r.number), meetingNumber: Number(r.meetingNumber), meetingAt: text(r.meetingAt), kind: text(r.kind), text: text(r.text),
            side: text(r.side) || null, person: text(r.person), due: day(r.due), doneOn: day(r.doneOn), closes: r.closes === true, withdrawn: r.withdrawn === true,
            url: /^https?:\/\//.test(text(r.url)) ? text(r.url) : null,
        })),
    };
}
