import { MailReader, privateMail, visible } from '../../mailboxes/mailPrivacy';
import addressparser from 'nodemailer/lib/addressparser';
import ToolsDb from '../../tools/ToolsDb';
import { ADDRESS } from './dispatchRules';

/** Adres do podpowiedzi: `note` to stanowisko i podmiot, `boxes` mówi, ile razy adres wystąpił w której skrzynce. */
export type BookEntry = { address: string; name: string; note: string; boxes: Record<number, number> };
export type BookSources = {
    persons: { name: string; surname: string; email: string; position?: string | null; entity: string | null }[];
    entities: { name: string; email: string }[];
    mails: { mailboxId: number; from: string | null; to: string | null; cc: string | null }[];
};

/** shortcut: tylko ostatnie wiadomości; przy dużo większej poczcie zapisywać adresy przy pobieraniu maili. */
const MAILS = 5000;
const text = (value: unknown) => String(ToolsDb.sqlToString(value as string) ?? '').replace(/\s+/g, ' ').trim();

export function mergeAddresses({ persons, entities, mails }: BookSources): BookEntry[] {
    const book = new Map<string, BookEntry>();
    const add = (address: string, name = '', note = '') => {
        const key = address.toLowerCase();
        const entry = book.get(key) ?? { address: key, name: '', note: '', boxes: {} };
        entry.name ||= name;
        entry.note ||= note;
        book.set(key, entry);
        return entry;
    };
    // W polu e-mail rejestru bywa kilka adresów albo dopisek.
    const each = (field: string) => (field.match(/[^\s,;<>()"]+@[^\s,;<>()"]+/g) ?? []).map(a => a.replace(/\.+$/, '')).filter(a => ADDRESS.test(a));
    for (const p of persons) for (const address of each(p.email)) add(address, text(`${p.name} ${p.surname}`), [p.position, p.entity].map(text).filter(Boolean).join(' · '));
    for (const e of entities) for (const address of each(e.email)) add(address, text(e.name));
    for (const m of mails) for (const { name, address } of [m.from, m.to, m.cc].flatMap(field => addressparser(field ?? '', { flatten: true }))) {
        if (!address || !ADDRESS.test(address) || /no-?reply/i.test(address)) continue;
        const label = text(name).replace(/^'+|'+$/g, '');
        const { boxes } = add(address, label.includes('@') ? '' : label);
        boxes[m.mailboxId] = (boxes[m.mailboxId] ?? 0) + 1;
    }
    return [...book.values()];
}

export async function mailboxContacts(mailboxIds: number[], user?: MailReader, activeOnly = false) {
    return await ToolsDb.getQueryCallbackAsync(`SELECT mm.MailboxId mailboxId, im.\`From\` \`from\`, mm.ToText \`to\`, mm.CcText cc FROM MailboxMessages mm JOIN IncomingMails im ON im.Id=mm.IncomingMailId
            WHERE ${visible(user, privateMail('im'))} AND mm.MailboxId IN (?) ${activeOnly ? 'AND mm.DeletedAt IS NULL' : ''} AND im.IsHidden=0 ORDER BY mm.Id DESC LIMIT ${MAILS}`, undefined, [mailboxIds]) as BookSources['mails'];
}

/** Osoby i podmioty z PS oraz ci, z którymi pisano w skrzynkach dostępnych osobie. */
export async function addressBook(mailboxIds: number[], user?: MailReader): Promise<BookEntry[]> {
    const query = (sql: string, params: unknown[] = []) => ToolsDb.getQueryCallbackAsync(sql, undefined, params) as Promise<any[]>;
    const [persons, extra, entities, mails] = await Promise.all([
        query(`SELECT p.Name name, p.Surname surname, p.Email email, p.Position position, e.Name entity FROM Persons p LEFT JOIN Entities e ON e.Id=p.EntityId WHERE p.Email LIKE '%@%' ORDER BY p.Id DESC`),
        query(`SELECT p.Name name, p.Surname surname, a.Address email, p.Position position, e.Name entity FROM ContactAddresses a JOIN Persons p ON p.Id=a.PersonId LEFT JOIN Entities e ON e.Id=p.EntityId`),
        query(`SELECT Name name, Email email FROM Entities WHERE Email LIKE '%@%' ORDER BY Id DESC`),
        mailboxContacts(mailboxIds, user),
    ]);
    return mergeAddresses({ persons: [...persons, ...extra], entities, mails });
}
