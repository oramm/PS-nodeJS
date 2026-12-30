import { privateMail } from '../../mailboxes/mailPrivacy';
import addressparser from 'nodemailer/lib/addressparser';
import { complete } from '../../ai/aiTasks';
import EntitiesController from '../../entities/EntitiesController';
import PersonsController from '../../persons/PersonsController';
import NamedLockRepository from '../../repositories/NamedLockRepository';
import ToolsDb from '../../tools/ToolsDb';
import { ADDRESS } from '../mailDispatches/dispatchRules';
import { companyDomain, companyKey, isOffice, isRobot, Known, missing, ownText, pickEntity, readSignature, Signature, SIGNATURE_PROMPT } from './contactRules';

const query = async (sql: string, params: unknown[] = []) => (await ToolsDb.getQueryCallbackAsync(sql, undefined, params as any[])) as any[];
const DAYS = 90;
const PER_RUN = 50;
/** Podmiot z rejestru dla osób bez firmy: Persons.EntityId jest wymagane. */
export const NO_COMPANY = 'brak';
type Person = Known & { surname: string; position: string; cellphone: string; phone: string; email: string; entityId: number; entity: string };
type Outcome = { personId?: number; entityId?: number; personAdded?: boolean; result: string };

const PERSON = `SELECT p.Id id, p.Name name, p.Surname surname, p.Position position, p.Cellphone cellphone, p.Phone phone, p.Email email, p.EntityId entityId, e.Name entity
    FROM Persons p JOIN Entities e ON e.Id=p.EntityId`;
const has = (field: string, address: string) => (field ?? '').toLowerCase().split(/[\s,;<>()]+/).includes(address);
/** Także osoby, którym człowiek dopisał ten adres jako kolejny. */
const people = async (address: string): Promise<Person[]> => [
    ...(await query(`${PERSON} WHERE LOCATE(?, LOWER(p.Email))`, [address]) as Person[]).filter(p => has(p.email, address)),
    ...await query(`${PERSON} JOIN ContactAddresses a ON a.PersonId=p.Id WHERE a.Address=?`, [address]),
];
const isComplete = (p: Person) => !!p.position?.trim() && !!(p.cellphone?.trim() || p.phone?.trim()) && p.entity !== NO_COMPANY;

/** Znany nadawca: domena jest w PS, ktoś od nas do niego pisał albo mail zarejestrowano jako pismo. */
async function isKnown(address: string, mailId: number) {
    const domain = companyDomain(address);
    const [row] = await query(`SELECT EXISTS(SELECT 1 FROM IncomingMails WHERE NOT ${privateMail('IncomingMails')} AND \`From\` LIKE '%@envi.com.pl%' AND LOCATE(?, LOWER(CONCAT_WS(' ', \`To\`, Cc)))) wrote,
        EXISTS(SELECT 1 FROM IncomingMails WHERE NOT ${privateMail('IncomingMails')} AND Id=? AND AgentRegisteredAt IS NOT NULL) letter,
        ? <> '' AND (EXISTS(SELECT 1 FROM Persons WHERE LOCATE(?, LOWER(Email))) OR EXISTS(SELECT 1 FROM Entities WHERE LOCATE(?, LOWER(Email)))) domain`,
    [address, mailId, domain, '@' + domain, '@' + domain]);
    return !!Number(row.wrote) || !!Number(row.letter) || !!Number(row.domain);
}

export async function findEntity(address: string, { nip, company }: Pick<Signature, 'nip' | 'company'>) {
    const domain = companyDomain(address);
    const at = '@' + domain;
    const [byPersons, all] = await Promise.all([
        domain ? query(`SELECT DISTINCT e.Id id, e.Name name FROM Persons p JOIN Entities e ON e.Id=p.EntityId WHERE LOCATE(?, LOWER(p.Email)) AND e.Name<>?`, [at, NO_COMPANY]) : [],
        query('SELECT Id id, Name name, TaxNumber nip, LOWER(Email) email, LOWER(Www) www FROM Entities'),
    ]);
    const key = companyKey(company);
    const byNip = nip ? all.filter(e => (e.nip ?? '').replace(/\D/g, '') === nip) : [];
    const byName = key ? all.filter(e => companyKey(ToolsDb.sqlToString(e.name)) === key) : [];
    const found = pickEntity({ byPersons, byNip, byName, byDomain: domain ? all.filter(e => e.email?.includes(at) || new RegExp(`(^|[/.])${domain.replace(/\./g, '\\.')}(/|$)`).test(e.www ?? '')) : [] });
    // Dane firmy dopisujemy tylko, gdy stopka na pewno mówi o tym podmiocie (gmina i jej urząd mają wspólną domenę).
    return { found, sure: !!found && [...byNip, ...byName].some(e => e.id === found.id), ambiguous: !found && (byNip.length > 1 || byPersons.length > 0 || byName.length > 1) };
}

const LABELS: Record<string, string> = { position: 'stanowisko', cellphone: 'telefon komórkowy', phone: 'telefon', email: 'e-mail', entityId: 'firma', taxNumber: 'NIP', address: 'adres', www: 'strona' };
const labels = (fields: object) => Object.keys(fields).map(key => LABELS[key] ?? key).join(', ');

async function apply(address: string, date: Date, sign: Signature, known?: Person): Promise<Outcome> {
    const done: string[] = [];
    const { found, sure, ambiguous } = await findEntity(address, sign);
    let entityId = known && known.entity !== NO_COMPANY ? known.entityId : found?.id;
    const details = { taxNumber: sign.nip, address: sign.address, www: sign.www, email: isOffice(address) ? address : '' };
    if (entityId && sure && entityId === found!.id) {
        const [current] = await EntitiesController.find([{ id: entityId }]);
        const add = missing(current, details);
        if (Object.keys(add).length) {
            await EntitiesController.edit({ ...current, ...add, id: entityId } as any);
            done.push(`uzupełniono podmiot „${current.name}”: ${labels(add)}`);
        }
    } else if (!entityId && !ambiguous && sign.company && (sign.nip || companyDomain(address))) {
        const entity = await EntitiesController.add({ name: sign.company, ...Object.fromEntries(Object.entries(details).filter(([, value]) => value)) });
        entityId = entity.id;
        done.push(`dodano podmiot „${sign.company}”`);
    }

    let person = known;
    if (!person && sign.surname) {
        const same = entityId ? await query(`${PERSON} WHERE p.EntityId=? AND p.Surname=? AND p.Name=?`, [entityId, sign.surname, sign.name]) as Person[] : [];
        if (same.some(p => p.email?.trim())) return { entityId, personId: same[0].id, result: [...done, 'osoba jest w kontaktach z innym adresem e-mail'].join('; ') };
        person = same[0];
    }
    if (person) {
        const add: any = missing(person, { position: sign.position, cellphone: sign.cellphone, phone: sign.phone, email: address });
        if (person.entity === NO_COMPANY && entityId) add.entityId = entityId;
        // Pod wspólnym adresem podpisują się różne osoby.
        const other = sign.surname && person.surname.toLowerCase() !== sign.surname.toLowerCase();
        if (!other && Object.keys(add).length) {
            const { entityId: entity, ...fields } = add;
            await PersonsController.editFromDto({ ...person, ...fields, _entity: { id: entity ?? person.entityId } }, Object.keys(add));
            done.push(`uzupełniono osobę: ${labels(add)}`);
        }
        return { personId: person.id, entityId, result: done.join('; ') || 'kontakt już jest' };
    }
    if (!sign.surname) return { entityId, result: done.join('; ') || 'stopka nie podaje imienia i nazwiska' };
    if (address.length > 50) return { entityId, result: [...done, 'adres e-mail za długi dla pola osoby'].join('; ') };
    const home = entityId ?? (await query('SELECT Id id FROM Entities WHERE Name=? LIMIT 1', [NO_COMPANY]))[0]?.id;
    if (!home) return { result: 'nie wiadomo, z jakiej firmy jest osoba' };
    const added = await PersonsController.addFromDto({
        name: sign.name, surname: sign.surname, position: sign.position, cellphone: sign.cellphone, phone: sign.phone, email: address,
        comment: `Dodane automatycznie z maila z ${date.toLocaleDateString('pl-PL', { timeZone: 'Europe/Warsaw' })}`, _entity: { id: home },
    } as any);
    return { personId: added.id, entityId: home, personAdded: true, result: [...done, entityId ? 'dodano osobę' : ambiguous ? 'dodano osobę bez firmy, bo pasuje kilka podmiotów' : 'dodano osobę bez firmy'].join('; ') };
}

/** Uzupełnia książkę kontaktów z przyjętych maili. Każdy mail raz; wynik zostaje w MailContactChecks. */
export async function contactsFromMails(deadline: number) {
    const lock = await new NamedLockRepository().tryLock('ps-mail-contacts');
    if (!lock) return;
    try {
        const mails = await query(`SELECT im.Id id, im.\`From\` sender, im.Date date FROM IncomingMails im LEFT JOIN MailContactChecks c ON c.IncomingMailId=im.Id
            WHERE NOT ${privateMail('im')} AND c.IncomingMailId IS NULL AND im.IsHidden=0 AND im.Date>=UTC_TIMESTAMP() - INTERVAL ${DAYS} DAY
              AND im.\`From\` NOT LIKE '%@envi.com.pl%' AND COALESCE(im.SyncStatus,'COMPLETE')='COMPLETE' ORDER BY im.Id DESC LIMIT 2000`);
        const known = new Map<string, boolean>();
        let left = PER_RUN;
        for (const mail of mails) {
            if (!left || Date.now() >= deadline) break;
            const address = (addressparser(mail.sender, { flatten: true })[0]?.address ?? '').toLowerCase();
            if (!ADDRESS.test(address) || isRobot(address)) continue;
            if (!known.has(address)) known.set(address, await isKnown(address, mail.id));
            if (!known.get(address)) continue;
            left--;
            const outcome = await checkMail(mail, address);
            if (!outcome) break;
            await query('INSERT INTO MailContactChecks (IncomingMailId, Address, PersonId, EntityId, PersonAdded, Result) VALUES (?)',
                [[mail.id, address, outcome.personId ?? null, outcome.entityId ?? null, !!outcome.personAdded, outcome.result.slice(0, 500)]]);
            console.log(`[KONTAKTY] mail ${mail.id}: ${outcome.personAdded ? 'dodano osobę' : 'sprawdzony'}`);
        }
    } finally { await lock.release(); }
}

async function checkMail(mail: { id: number; sender: string; date: Date }, address: string): Promise<Outcome | undefined> {
    const [person] = await people(address);
    if (person && isComplete(person)) return { personId: person.id, entityId: person.entityId, result: 'kontakt już jest' };
    // Kontakt skasowany przez człowieka nie wraca z następnym mailem.
    if (!person && (await query('SELECT 1 FROM MailContactChecks WHERE Address=? AND PersonAdded=1 LIMIT 1', [address])).length)
        return { result: 'kontakt usunięty wcześniej przez człowieka' };
    const [row] = await query(`SELECT Body body FROM IncomingMails WHERE NOT ${privateMail('IncomingMails')} AND Id=?`, [mail.id]);
    if (!row) return undefined;
    const { body } = row;
    const source = `Nadawca: ${ToolsDb.sqlToString(mail.sender)}\n\n${ownText(ToolsDb.sqlToString(body))}`;
    let answer: string;
    // Bez modelu mail czeka na następny przebieg.
    try { answer = await complete('CONTACTS', null, SIGNATURE_PROMPT, source); } catch (error) {
        console.error('[KONTAKTY] Model niedostępny:', error instanceof Error ? error.message.slice(0, 200) : 'błąd');
        return undefined;
    }
    try { return await apply(address, mail.date, readSignature(answer, source), person); } catch (error) {
        console.error(`[KONTAKTY] mail ${mail.id}: zapis nieudany:`, (error as any)?.code ?? (error as any)?.name);
        return { result: 'zapis nieudany' };
    }
}
