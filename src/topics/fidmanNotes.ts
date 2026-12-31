import express, { ErrorRequestHandler } from 'express';
import { isContractInspector } from '../contracts/fidmanSync/FidmanSync';
import { fidmanAuth } from '../letters/fidmanAuth';
import FidmanMailRepository from '../letters/fidmanMail/FidmanMailRepository';
import NoteController from './NoteController';
import NoteRepository, { Note } from './NoteRepository';
import { TopicError } from './topicTypes';
import { body, id, requestId } from './TopicValidator';

const PAGE = 20;
const IDENTITY = ['personId', 'contractId', 'fidmanContractId'];
/** Inspektor dostaje tylko własny tekst i datę: bez zespołu, tematów i zdjęć z PS. */
const own = ({ id, body, createdAt }: Note) => ({ id, body, createdAt });

/** Osoba, konto, znacznik FIDmana i rola na tej umowie sprawdzane przy każdym zapisie i odczycie. */
async function inspector(b: Record<string, unknown>) {
    const [personId, contractId, fidmanContractId] = IDENTITY.map((key) => id(b[key], key));
    const [account, target] = await Promise.all([
        FidmanMailRepository.account(personId),
        FidmanMailRepository.target({ personId, contractId, fidmanContractId }),
    ]);
    if (!account || !target || !(await isContractInspector(contractId, personId))) throw new TopicError(403, 'FORBIDDEN');
    return { personId, contractId };
}

const operations: Record<string, (input: unknown) => Promise<unknown>> = {
    add: async (input) => {
        const b = body(input, [...IDENTITY, 'body', 'requestId']);
        // Bez numeru próby ponowione wysłanie mogłoby zapisać drugą notatkę.
        if (!requestId(b.requestId)) throw new TopicError(400, 'INVALID');
        const { personId, contractId } = await inspector(b);
        return own(await NoteController.create({ personId, isByAgent: false }, { contractId, body: b.body, requestId: b.requestId }, true));
    },
    list: async (input) => {
        const b = body(input, [...IDENTITY, 'before']);
        const { personId, contractId } = await inspector(b);
        const notes = await NoteRepository.sentByInspector(personId, contractId, PAGE + 1, b.before === undefined ? undefined : id(b.before, 'before'));
        return { notes: notes.slice(0, PAGE).map(own), more: notes.length > PAGE };
    },
};
const CODES: Record<number, string> = { 400: 'INVALID', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT' };

/** Przejście tylko dla serwera FIDmana. Treść notatki nie trafia do logu ani do odpowiedzi z błędem. */
export const fidmanNotes = express.Router({ strict: true, caseSensitive: true });
fidmanNotes.use(fidmanAuth('FIDMAN_NOTES_TOKEN'));
for (const [name, run] of Object.entries(operations))
    fidmanNotes.post('/' + name, express.json({ limit: '64kb', inflate: false }), async (req, res) => {
        try {
            res.json(await run(req.body));
        } catch (error) {
            const code = error instanceof TopicError ? CODES[error.status] : undefined;
            if (!code) console.error('[notatki inspektora]', (error as any)?.code ?? (error as Error)?.name);
            res.status(code ? (error as TopicError).status : 503).json({ error: code ?? 'UNAVAILABLE' });
        }
    });
fidmanNotes.use((_req, res) => {
    res.status(404).end();
});
const invalid: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : 400).json({ error: 'INVALID' });
};
fidmanNotes.use(invalid);
