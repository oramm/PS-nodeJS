import { createHash } from 'crypto';
import { AiUnavailable, complete, modelFor, transcribe } from '../ai/aiTasks';
import NoteRepository, { Note, Place } from './NoteRepository';
import { tidyText } from './noteTidy';
import type { Actor } from './TopicController';
import { TopicError } from './topicTypes';
import { body, id, requestId } from './TopicValidator';

const MAX_TEXT = 10_000;
const MAX_PHOTOS = 4;
const MAX_PHOTO = 1_500_000;
const PAGE = 50;
// shortcut: ekran doczytuje starsze, prosząc o dłuższą listę; przejść na strony z `before`, gdy projekt zbliży się do tylu notatek.
const MAX_PAGE = 2000;
const fail = (message: string) => new TopicError(400, message);
const noPlace = () => new TopicError(404, 'Nie ma takiego projektu, umowy albo tematu.');

function placeOf(b: Record<string, unknown>): Place {
    const given = (['project', 'contractId', 'topicId'] as const).filter((key) => b[key] !== undefined && b[key] !== null && b[key] !== '');
    if (given.length !== 1) throw fail('Wskaż jedno miejsce notatki: project, contractId albo topicId.');
    if (given[0] !== 'project') return { [given[0]]: id(b[given[0]], given[0]) };
    if (typeof b.project !== 'string' || b.project.length > 20) throw fail('Nieprawidłowe pole project.');
    return { projectOurId: b.project };
}

function textOf(value: unknown): string {
    if (typeof value !== 'string') throw fail('Brak tekstu notatki.');
    const text = value.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
    if (text.length > MAX_TEXT) throw fail(`Notatka może mieć najwyżej ${MAX_TEXT} znaków.`);
    return text;
}

function photosOf(value: unknown): Buffer[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_PHOTOS) throw fail(`Do notatki można dodać najwyżej ${MAX_PHOTOS} zdjęcia.`);
    return value.map((item) => {
        const data = Buffer.from(typeof item === 'string' ? item : '', 'base64');
        // Ekran zmniejsza zdjęcia i zapisuje je jako JPEG; niczego innego nie oddajemy potem przeglądarce jako obraz.
        if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) throw fail('Zdjęcie musi być plikiem JPEG (base64).');
        if (data.length > MAX_PHOTO) throw fail('Zdjęcie jest za duże.');
        return data;
    });
}

async function tidy(note: { id: number; personId: number; version: number; body: string }) {
    try {
        await NoteRepository.finishTidy(note.id, note.version, await tidyText(note.body, (system, text) => complete('TIDY', note.personId, system, text)));
    } catch (error) {
        // Wyłączone porządkowanie zamyka sprawę od razu; awarię usługi ponawia zadanie w tle.
        if (error instanceof AiUnavailable) return void (await NoteRepository.finishTidy(note.id, note.version, null).catch(() => undefined));
        // Treść notatki nie może trafić do logu, a błędy bazy i dostawców potrafią ją nieść.
        console.error('[notatki] Nie uporządkowano notatki:', (error as any)?.status ?? (error as any)?.code ?? (error as Error)?.name);
    }
}

export default class NoteController {
    static async list(query: Record<string, unknown>) {
        const limit = query.limit === undefined ? PAGE : Math.min(id(query.limit, 'limit'), MAX_PAGE);
        if (![undefined, 'project', 'topics'].includes(query.only as string | undefined)) throw fail('Pole only przyjmuje project albo topics.');
        const [page, speech] = await Promise.all([
            NoteRepository.list(placeOf(query), limit, query.before === undefined ? undefined : id(query.before, 'before'), query.only === undefined ? undefined : query.only === 'topics'),
            // Mikrofon znika, zanim ktoś nagra kilka minut, których nie ma kto zamienić na tekst.
            modelFor('SPEECH').then(() => true, (error) => { if (error instanceof AiUnavailable) return false; throw error; }),
        ]);
        return { ...page, speech };
    }

    /** `fromInspector`: tylko z przejścia FIDmana (fidmanNotes.ts); trasa ekranu PS nie może tego ustawić. */
    static async create(actor: Actor, input: unknown, fromInspector = false): Promise<Note> {
        const b = body(input, ['project', 'contractId', 'topicId', 'body', 'photos', 'requestId']);
        const place = placeOf(b), text = textOf(b.body), photos = photosOf(b.photos), request = requestId(b.requestId);
        if (!text && !photos.length) throw fail('Wpisz notatkę albo dodaj zdjęcie.');
        const requestHash = request && createHash('sha256').update(JSON.stringify([place, text, b.photos ?? []])).digest('hex');
        const earlier = async () => {
            const known = request && (await NoteRepository.byRequest(actor.personId, request));
            if (known && known.requestHash !== requestHash) throw new TopicError(409, 'Poprzednia próba zapisała już notatkę z inną treścią.');
            return known ? NoteRepository.find(known.id) : undefined;
        };
        const done = await earlier();
        if (done) return done;
        const columns = await NoteRepository.columnsOf(place);
        if (!columns) throw noPlace();
        let noteId: number;
        try {
            noteId = await NoteRepository.insert(columns, { ...actor, fromInspector, body: text, requestId: request, requestHash }, photos);
        } catch (error) {
            const twin = (error as any)?.code === 'ER_DUP_ENTRY' && (await earlier());
            if (twin) return twin;
            throw error;
        }
        const note = (await NoteRepository.find(noteId))!;
        if (text) void tidy(note);
        return note;
    }

    static async update(actor: Actor, noteId: number, input: unknown): Promise<Note> {
        const b = body(input, ['project', 'contractId', 'topicId', 'body', 'version']);
        const place = placeOf(b), text = textOf(b.body), version = id(b.version, 'version');
        const note = await this.own(actor, noteId);
        if (!text && !note.photoIds.length) throw fail('Notatka nie może być pusta. Możesz ją usunąć.');
        const columns = await NoteRepository.columnsOf(place);
        if (!columns) throw noPlace();
        if (!(await NoteRepository.update(noteId, version, text, columns)))
            throw new TopicError(409, 'Notatka zmieniła się w międzyczasie. Sprawdź jej aktualną treść.', { current: await NoteRepository.find(noteId) });
        return (await NoteRepository.find(noteId))!;
    }

    static async remove(actor: Actor, noteId: number) {
        await this.own(actor, noteId);
        await NoteRepository.remove(noteId);
        return { id: noteId };
    }

    static async photo(noteId: number, photoId: number): Promise<Buffer> {
        const data = await NoteRepository.photo(noteId, photoId);
        if (!data) throw new TopicError(404, 'Nie ma takiego zdjęcia.');
        return data;
    }

    static async transcribe(actor: Actor, type: string | undefined, audio: unknown): Promise<{ text: string }> {
        // iPhone nagrywa MP4, pozostałe przeglądarki WebM albo Ogg; usługa rozpoznaje format po rozszerzeniu.
        const extension = /^audio\/(webm|ogg|mp4|mpeg|wav)\b/i.exec(type ?? '')?.[1].toLowerCase();
        if (!extension || !Buffer.isBuffer(audio) || !audio.length) throw fail('Nagranie jest puste albo ma nieobsługiwany format.');
        try {
            return { text: await transcribe(audio, extension, actor.personId) };
        } catch (error) {
            console.error('[notatki] Nie zamieniono nagrania:', (error as any)?.status ?? (error as Error)?.name);
            throw new TopicError(503, error instanceof AiUnavailable ? error.message : 'Nie udało się zamienić nagrania na tekst. Spróbuj ponownie.');
        }
    }

    static async tidyWaiting() {
        for (const note of await NoteRepository.waitingTidy()) await tidy(note);
    }

    /** Poprawia i usuwa tylko autor, także przez swojego agenta. */
    private static async own(actor: Actor, noteId: number): Promise<Note> {
        const note = await NoteRepository.find(noteId);
        if (!note) throw new TopicError(404, 'Nie ma już tej notatki.');
        if (note.personId !== actor.personId) throw new TopicError(403, 'Notatkę może zmienić albo usunąć tylko jej autor.');
        return note;
    }
}
