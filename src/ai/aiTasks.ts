import OpenAI, { toFile } from 'openai';
import { createAnthropicClient } from '../pomoc/service';
import ToolsDb from '../tools/ToolsDb';

/** Ceny w USD z cenników dostawców (2026-12-27): `minute` za minutę nagrania, `input` i `output` za milion tokenów. */
type Model = { id: string; label: string; provider: 'openai' | 'anthropic' } & ({ minute: number } | {
    input: number; output: number;
    /** Myślenia nie da się wyłączyć (API odrzuca `disabled`); zużywa ono limit odpowiedzi. */
    thinks?: true;
});
export type AiTask = 'SPEECH' | 'TIDY' | 'CONTACTS' | 'MEETING_STYLE' | 'MEETING_CASES';

const HAIKU: Model = { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'anthropic', input: 0.1, output: 0.5 };
const LUNA: Model = { id: 'gpt-6-luna', label: 'OpenAI GPT-6 Luna', provider: 'openai', input: 0.1, output: 0.5 };
const SONNET: Model = { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', provider: 'anthropic', input: 2, output: 10, thinks: true };
const OPUS: Model = { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', provider: 'anthropic', input: 4, output: 20, thinks: true };
const TEXT_MODELS = [HAIKU, LUNA];

/** Pierwszy model czynności działa, dopóki nikt nie wybierze innego. Claude przez API nie przyjmuje nagrań. */
export const AI_TASKS: Record<AiTask, { name: string; models: Model[] }> = {
    SPEECH: { name: 'Głos na tekst', models: [{ id: 'gpt-transcribe', label: 'OpenAI (gpt-transcribe)', provider: 'openai', minute: 0.0045 }] },
    TIDY: { name: 'Porządkowanie notatek', models: TEXT_MODELS },
    CONTACTS: { name: 'Kontakty ze stopek maili', models: TEXT_MODELS },
    MEETING_STYLE: { name: 'Stylistyka notatek ze spotkań (FIDman)', models: [HAIKU, LUNA, SONNET, OPUS] },
    // Pomiar 2027-01-01 na 60 prawdziwych pismach i 155 sprawach: Haiku często nie wskazywał sprawy, a Luna zgadywała.
    MEETING_CASES: { name: 'Przypisanie punktów spotkań do spraw (FIDman)', models: [SONNET, OPUS, HAIKU, LUNA] },
};
export const OFF = 'off';
/** Wspólny limit czynności z tej listy oprócz spotkań; Pomoc ma własny. Po jego wyczerpaniu notatki działają dalej, tylko bez modelu. */
// shortcut: równoczesne wywołania mogą przekroczyć limit o swój koszt (po kilka centów); rezerwować koszt z góry, gdy dojdą drogie czynności.
export const MONTHLY_LIMIT_USD = 10;
/** Spotkania używają droższych modeli, więc mają osobny limit i nie zabiorą firmie dyktowania ani notatek. */
export const MEETING_LIMIT_USD = 10;
const forMeetings = (task: string) => task.startsWith('MEETING_');

/** Czynność jest wyłączona, bez klucza albo po limicie: to stan do pokazania osobie, nie awaria. */
export class AiUnavailable extends Error {}

/** Bez środków na koncie dostawcy ponawianie nic nie da, a osoba ma wiedzieć, do kogo z tym iść. */
function outOfCredit(error: unknown): never {
    if ((error as { type?: string })?.type === 'insufficient_quota') throw new AiUnavailable('Na koncie OpenAI skończyły się środki. Powiedz o tym administratorowi.');
    throw error;
}

const keyOf = (provider: Model['provider']) =>
    (provider === 'openai' ? process.env.OPENAI_API_KEY : process.env.POMOC_ANTHROPIC_API_KEY)?.trim();
const q = async (sql: string, params: unknown[] = []) => (await ToolsDb.getQueryCallbackAsync(sql, undefined, params as any[])) as any;
const MONTH = "CreatedAt >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01')";

export async function modelFor(task: AiTask): Promise<Model> {
    const [[setting], [spent]] = await Promise.all([
        q('SELECT Model AS model FROM AiTaskSettings WHERE Task = ?', [task]),
        q(`SELECT COALESCE(SUM(CostUsd), 0) AS usd FROM AiUsage WHERE ${MONTH} AND Task ${forMeetings(task) ? '' : 'NOT '}LIKE 'MEETING%'`),
    ]);
    const { name, models } = AI_TASKS[task];
    // Model wycofany z listy nie może po cichu przejść na innego dostawcę.
    const model = setting ? models.find((item) => item.id === setting.model) : models[0];
    if (!model) throw new AiUnavailable(`Czynność „${name}” jest wyłączona.`);
    if (!keyOf(model.provider)) throw new AiUnavailable(`Czynność „${name}” nie jest jeszcze skonfigurowana na serwerze.`);
    if (Number(spent.usd) >= (forMeetings(task) ? MEETING_LIMIT_USD : MONTHLY_LIMIT_USD))
        throw new AiUnavailable(`Miesięczny limit kosztów modeli AI${forMeetings(task) ? ' dla spotkań' : ''} jest wyczerpany.`);
    return model;
}

async function charge(task: AiTask, model: Model, personId: number | null, costUsd: number) {
    // Wynik już jest i jest zapłacony; brak wpisu kosztu nie może go odebrać osobie.
    await q('INSERT INTO AiUsage (Task, Model, PersonId, CostUsd) VALUES (?)', [[task, model.id, personId, costUsd]])
        .catch((error) => console.error('[ai] Nie zapisano kosztu:', error?.code ?? error?.name));
}

/** Nagranie żyje tylko w pamięci tego żądania. Czas poniżej limitu 30 s, po którym Heroku samo zrywa odpowiedź. */
export async function transcribe(audio: Buffer, extension: string, personId: number): Promise<string> {
    const model = await modelFor('SPEECH');
    const client = new OpenAI({ apiKey: keyOf(model.provider), maxRetries: 0, timeout: 27_000 });
    const result = await client.audio.transcriptions.create({ model: model.id, file: await toFile(audio, `nagranie.${extension}`), language: 'pl' }).catch(outOfCredit);
    const usage = (result as { usage?: { type?: string; seconds?: number } }).usage;
    // Bez czasu w odpowiedzi liczymy go z rozmiaru: ekran nagrywa ok. 4 kB na sekundę.
    await charge('SPEECH', model, personId, ((usage?.seconds ?? audio.length / 4000) / 60) * ('minute' in model ? model.minute : 0));
    return result.text.trim();
}

export async function complete(task: AiTask, personId: number | null, system: string, text: string): Promise<string> {
    const model = await modelFor(task);
    // Dobór sprawy wymaga namysłu, więc tu myślenie zostaje włączone w każdym modelu.
    const thinks = task === 'MEETING_CASES' || ('thinks' in model && model.thinks);
    const max = Math.min((thinks ? 8000 : 1000) + text.length, 32_000);
    // Na spotkania czeka FIDman, najwyżej 29 s: późniejszy wynik byłby zapłacony i stracony.
    const timeout = forMeetings(task) ? 27_000 : 60_000;
    let answer: string | undefined, input = 0, output = 0, finished: boolean;
    if (model.provider === 'anthropic') {
        const result: any = await createAnthropicClient(keyOf('anthropic')!, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeout) })).messages.create({
            model: model.id, max_tokens: max, ...(!thinks && { thinking: { type: 'disabled' } }), output_config: { effort: 'low' },
            system, messages: [{ role: 'user', content: text }],
        } as any);
        answer = result.content?.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('');
        ({ input_tokens: input = 0, output_tokens: output = 0 } = result.usage ?? {});
        finished = result.stop_reason === 'end_turn';
    } else {
        const client = new OpenAI({ apiKey: keyOf('openai'), maxRetries: 0, timeout });
        const result = await client.chat.completions.create({
            model: model.id, max_completion_tokens: max, reasoning_effort: (thinks ? 'low' : 'none') as any, store: false,
            messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
        }).catch(outOfCredit);
        answer = result.choices[0]?.message.content ?? undefined;
        ({ prompt_tokens: input = 0, completion_tokens: output = 0 } = result.usage ?? {});
        finished = result.choices[0]?.finish_reason === 'stop';
    }
    if ('input' in model) await charge(task, model, personId, (input * model.input + output * model.output) / 1_000_000);
    if (!finished || !answer) throw new AiUnavailable('Model nie dokończył odpowiedzi.');
    return answer.trim();
}

export async function aiOverview() {
    const [settings, usage] = await Promise.all([
        q(`SELECT s.Task AS task, s.Model AS model, CONCAT(p.Name, ' ', p.Surname) AS changedBy, DATE_FORMAT(s.ChangedAt, '%Y-%m-%dT%H:%i:%sZ') AS changedAt
           FROM AiTaskSettings s LEFT JOIN Persons p ON p.Id = s.ChangedBy`),
        q(`SELECT Task AS task, COUNT(*) AS uses, SUM(CostUsd) AS usd FROM AiUsage WHERE ${MONTH} GROUP BY Task`),
    ]);
    const spent = (meetings: boolean) => usage.reduce((sum: number, row: any) => sum + (forMeetings(row.task) === meetings ? Number(row.usd) : 0), 0);
    return {
        limitUsd: MONTHLY_LIMIT_USD, spentUsd: spent(false),
        meetingLimitUsd: MEETING_LIMIT_USD, meetingSpentUsd: spent(true),
        tasks: (Object.keys(AI_TASKS) as AiTask[]).map((task) => {
            const { name, models } = AI_TASKS[task];
            const setting = settings.find((row: any) => row.task === task);
            const used = usage.find((row: any) => row.task === task);
            return {
                task, name, model: setting?.model ?? models[0].id, changedBy: setting?.changedBy ?? null, changedAt: setting?.changedAt ?? null,
                uses: used?.uses ?? 0, usd: Number(used?.usd ?? 0),
                models: models.map(({ id, label, provider }) => ({ id, label, ready: !!keyOf(provider) })),
            };
        }),
    };
}

export async function chooseModel(task: string, model: unknown, personId: number): Promise<boolean> {
    const known = Object.prototype.hasOwnProperty.call(AI_TASKS, task) && AI_TASKS[task as AiTask];
    if (!known || (model !== OFF && !known.models.some((item) => item.id === model))) return false;
    await q(
        `INSERT INTO AiTaskSettings (Task, Model, ChangedBy) VALUES (?)
         ON DUPLICATE KEY UPDATE Model = VALUES(Model), ChangedBy = VALUES(ChangedBy), ChangedAt = CURRENT_TIMESTAMP`,
        [[task, model, personId]]
    );
    return true;
}
