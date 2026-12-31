import addressparser from 'nodemailer/lib/addressparser';
import { UserData } from '../../types/sessionTypes';
import PersonsController from '../../persons/PersonsController';
import ToolsDb from '../../tools/ToolsDb';
import MailboxController from '../../mailboxes/MailboxController';
import { CorrespondenceError } from '../incomingMails/CorrespondenceController';
import CorrespondenceRepository from '../incomingMails/CorrespondenceRepository';
import { ADDRESS } from '../mailDispatches/dispatchRules';
import { companyDomain, isRobot } from './contactRules';
import { findEntity, NO_COMPANY } from './MailContacts';
import { Contact, firstNames, guessName, similarContacts } from './suggestionRules';

const query = async (sql: string, params: unknown[] = []) => (await ToolsDb.getQueryCallbackAsync(sql, undefined, params as any[])) as any[];
const text = (value: unknown) => String(ToolsDb.sqlToString(value as string) ?? '');
const found = (field: string) => text(field).toLowerCase().match(/[^\s,;<>()"]+@[^\s,;<>()"]+/g) ?? [];

/** Adresy z maila, których nie ma w kontaktach i których nikt nie pominął, z propozycją danych do formularza. */
export async function suggestContacts(user: UserData, mailId: number) {
    const readable = await MailboxController.readableMailboxIds(user);
    if (!await new CorrespondenceRepository().visibleMessage(mailId, readable, 'history', user)) throw new CorrespondenceError('Nie znaleziono wiadomości.', 404);
    const [mail] = await query(`SELECT im.\`From\` sender, im.\`To\` recipients, im.Cc cc, im.Body body, c.IncomingMailId checked
        FROM IncomingMails im LEFT JOIN MailContactChecks c ON c.IncomingMailId=im.Id WHERE im.Id=?`, [mailId]);
    // Nadawcę PS dodaje sam; podpowiadamy go dopiero, gdy to sprawdzenie nic nie dało.
    const people = [mail.checked ? mail.sender : '', mail.recipients, mail.cc].flatMap(field => addressparser(text(field), { flatten: true }));
    const labels = new Map<string, string>();
    for (const { name, address } of people) {
        const key = (address ?? '').toLowerCase();
        if (ADDRESS.test(key) && key.length <= 255 && !key.endsWith('@envi.com.pl') && !isRobot(key)) labels.set(key, labels.get(key) || text(name));
    }
    if (!labels.size) return { noCompanyId: null, items: [] };

    const [persons, entities, decided] = await Promise.all([
        query('SELECT p.Id id, p.Name name, p.Surname surname, p.Email email, e.Name entity FROM Persons p LEFT JOIN Entities e ON e.Id=p.EntityId'),
        query('SELECT Id id, Name name, Email email FROM Entities'),
        query('SELECT Address address FROM ContactAddresses WHERE Address IN (?)', [[...labels.keys()]]),
    ]);
    const known = new Set([...persons, ...entities].flatMap(row => found(row.email)).concat(decided.map(row => row.address.toLowerCase())));
    const unknown = [...labels].filter(([address]) => !known.has(address));
    if (!unknown.length) return { noCompanyId: null, items: [] };

    const contacts: Contact[] = persons.map(p => ({ id: p.id, name: text(p.name), surname: text(p.surname), entity: p.entity === NO_COMPANY ? '' : text(p.entity) }));
    const names = firstNames(contacts);
    const companies = new Map<string, ReturnType<typeof findEntity>>();
    const items = await Promise.all(unknown.map(async ([address, label]) => {
        const domain = companyDomain(address);
        if (domain && !companies.has(domain)) companies.set(domain, findEntity(address, { nip: '', company: '' }));
        const entity = domain ? (await companies.get(domain))!.found : undefined;
        const guess = guessName(label, address, names, text(mail.body));
        return { address, ...guess, entity: entity ? { id: entity.id, name: text(entity.name) } : null, similar: similarContacts(address, guess, contacts) };
    }));
    return { noCompanyId: entities.find(e => e.name === NO_COMPANY)?.id ?? null, items };
}

/** `personId` = to kolejny adres tej osoby, `null` = nie podpowiadaj nikomu, `undo` = cofnij pominięcie. */
export async function decideContact(user: UserData, body: any) {
    const address = typeof body?.address === 'string' ? body.address.trim().toLowerCase() : '';
    if (!ADDRESS.test(address) || address.length > 255) throw new CorrespondenceError('Podaj poprawny adres e-mail.', 400);
    if (body.undo === true) {
        await query('DELETE FROM ContactAddresses WHERE Address=? AND PersonId IS NULL', [address]);
        return { address };
    }
    const { personId } = body;
    if (personId === null) {
        await query('INSERT IGNORE INTO ContactAddresses (Address, PersonId, CreatedBy) VALUES (?, NULL, ?)', [address, user.enviId]);
        return { address, personId };
    }
    if (!Number.isInteger(personId) || personId <= 0) throw new CorrespondenceError('Wskaż osobę z kontaktów.', 400);
    const [person] = await query('SELECT Id id, Name name, Surname surname, Email email, EntityId entityId FROM Persons WHERE Id=?', [personId]);
    if (!person) throw new CorrespondenceError('Nie ma już tej osoby w kontaktach.', 404);
    // Osoba bez adresu dostaje go w zwykłym polu; kolejny adres nie zmienia tego, co w nim jest.
    if (!person.email?.trim() && address.length <= 50) await PersonsController.editFromDto({ ...person, email: address, _entity: { id: person.entityId } }, ['email']);
    else await query('INSERT INTO ContactAddresses (Address, PersonId, CreatedBy) VALUES (?) ON DUPLICATE KEY UPDATE PersonId=VALUES(PersonId), CreatedBy=VALUES(CreatedBy)', [[address, personId, user.enviId]]);
    return { address, personId };
}
