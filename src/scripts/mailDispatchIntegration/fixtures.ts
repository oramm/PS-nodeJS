import { createHash } from 'crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import Setup from '../../setup/Setup';
import ToolsDb from '../../tools/ToolsDb';
import SbAccessRepository from '../../sbAccess/SbAccessRepository';
import { AGENT_SYSTEM_EMAIL } from '../../setup/Sessions/agentSystemIdentity';
import { PROJECT_SCOPED_ROLES, roleReachesRoute } from '../../setup/Sessions/projectScopedPolicy';
import MailboxController from '../../mailboxes/MailboxController';
import { Actor } from '../../letters/mailDispatches/MailDispatchController';
import MailDispatchRepository from '../../letters/mailDispatches/MailDispatchRepository';
import { Dispatch } from '../../letters/mailDispatches/dispatchDraft';
import { envelopeOf } from '../../letters/letterMails';
import DeliveryController from '../../letters/mailDispatches/DeliveryController';
import { sha256 } from '../../letters/mailDispatches/dispatchComposer';
import { warsawDay } from '../../letters/incomingMails/matchSentLetter';
import MailboxMessageRepository from '../../letters/incomingMails/MailboxMessageRepository';
import { boxId, check, folder, mib, pdfHash, person, sender, target } from '../mail-dispatch-integration';

export const repo = new MailDispatchRepository();
export async function rows(sql: string, args: unknown[] = []) {
    return (await ToolsDb.pool.query<RowDataPacket[]>(sql, args))[0];
}
export async function update(sql: string, args: unknown[]) {
    const [result] = await ToolsDb.pool.query<ResultSetHeader>(sql, args);
    check(result.affectedRows === 1, 'Nieoczekiwana liczba zmienionych rekordów');
    return result.insertId;
}

export async function context() {
    check((await rows('SELECT DATABASE() db'))[0].db === 'envikons_local', 'Błędna baza po połączeniu');
    const [box] = await repo.boxes([boxId]);
    check(box?.id === boxId && box.address === sender && box.code === 'ps-test-poczta' &&
        box.projectId === 112 && !box.contractId && (await rows(
            "SELECT Id FROM Projects WHERE Id=112 AND OurId='MIE.GWS.06.PLAD'")).length === 1, 'Niezgodna skrzynka 9 lub projekt');
    const recipients = (await new MailboxMessageRepository().syncableMailboxes()).filter(m => m.address === target);
    check(recipients.length === 1 && recipients[0].id !== boxId, 'Potrzebna jedna aktywna skrzynka adresata z wersją hasła i projektem');
    const account = await new SbAccessRepository().getPersonAccount(person);
    const role = account?.systemRoleName as Actor['user']['systemRoleName'];
    check(account?.isActive && account.systemEmail && account.systemEmail.toLowerCase() !== AGENT_SYSTEM_EMAIL &&
        role && !PROJECT_SCOPED_ROLES.includes(role) &&
        roleReachesRoute(role, 'POST', '/mailDispatches/1/send'), 'Potrzebne aktywne konto wewnętrzne');
    const user = { enviId: person, systemRoleName: role, systemEmail: account.systemEmail } as Actor['user'];
    check((await MailboxController.readableMailboxIds(user)).includes(boxId), 'Osoba nie ma dostępu do skrzynki');
    return { actor: { user }, box, recipient: recipients[0] };
}
export type Context = Awaited<ReturnType<typeof context>>;

export async function current(id: number) {
    const [d] = await repo.find({ id });
    check(d?.mailboxId === boxId && d.fromAddress === sender && d.to.length === 1 &&
        d.to[0].address === target && !d.cc.length && d.subject.startsWith('K5-'), 'Niedozwolone zlecenie testowe');
    return d;
}

export class Fixtures {
    private letters: number[] = [];
    private dispatches: number[] = [];
    constructor(readonly actor: Actor, readonly tag: string) {}

    private async letter(ours: boolean, related = '') {
        const number = this.tag + '-' + this.letters.length;
        const id = await update(
            'INSERT INTO Letters (IsOur,Number,ProjectId,Description,Status,CreationDate,RegistrationDate,EditorId,GdFolderId,' +
            'RelatedLetterNumber,LetterFilesCount,ResponseDueDate,ResponseIKNumber) ' +
            "VALUES (?,?,112,?,?,CURDATE()-INTERVAL 1 DAY,CURDATE()-INTERVAL 1 DAY,?,?,?,0,'1000-01-01','')",
            [Number(ours), number, this.tag, ours ? Setup.OurLetterStatus.APPROVED : 'Zarejestrowany', person, ours ? folder : null, related]);
        this.letters.push(id);
        return { id, number };
    }

    async draft(test: string, size: 0 | 25 | 37 = 0, parent?: Dispatch) {
        const store = new MailDispatchRepository();
        // Zapamiętaj ID już po INSERT, zanim get() ponownie odczyta metadane Dysku.
        const insert = store.insertDraft.bind(store);
        store.insertDraft = async (...args) => {
            const id = await insert(...args);
            this.dispatches.push(id);
            return id;
        };
        const ctl = new DeliveryController(store);
        const incoming = parent ? null : await this.letter(false);
        const letter = incoming ? await this.letter(true, incoming.number) : null;
        const d = await ctl.createDraft(this.actor, letter ? { letterId: letter.id, mailboxId: boxId } :
            { sourceMailId: parent!.incomingMailId, mailboxId: boxId, kind: 'REPLY' });
        check(this.dispatches.includes(d.id), 'Szkic spoza bieżącej próby');
        const selection = [];
        if (letter) {
            check(d.repliesToLetterId === incoming!.id, 'Brak jednoznacznego pisma źródłowego');
            const catalog = await ctl.files(this.actor, d.id);
            for (const name of size ? ['k5.pdf', 'k5-' + size + '.bin'] : ['k5.pdf']) {
                const matches = catalog.files.filter(p => p.kind === 'DRIVE' && p.name === name);
                const pin = matches[0];
                check(matches.length === 1 && pin.kind === 'DRIVE', 'Brak lub duplikat pliku testowego');
                if (name === 'k5.pdf') {
                    check(pin.size > 0 && pin.size <= 128 * 1024 && pin.mimeType === 'application/pdf', 'Nieprawidłowy PDF');
                } else {
                    check(pin.size === size * mib && pin.md5Checksum === zeroMd5(size), 'Plik binarny musi zawierać same zera');
                }
                selection.push({ key: pin.key, version: pin.version, refresh: true });
            }
        }
        const saved = await ctl.save(this.actor, d.id, {
            version: d.version, to: target, cc: '', subject: this.tag + '-' + test, bodyText: 'Test PS K5',
            ...(parent ? {} : { selection }),
        });
        if (letter) {
            const pdf = await ctl.preview(this.actor, d.id, '0', saved.version);
            check(pdf.inline && sha256(pdf.content) === pdfHash.toLowerCase(), 'Niezgodny SHA-256 lub typ PDF');
        }
        return current(saved.id);
    }

    async cleanup() {
        // Tylko własne szkice, próby, pisma i ich nowe wiadomości. Kaskada usuwa lokalne położenia.
        // Zachowujemy stan synchronizacji i cudze wiersze. Na serwerze IMAP niczego nie usuwamy.
        await ToolsDb.transaction(async (c: PoolConnection) => {
            const ids = this.dispatches;
            const mails: number[] = [];
            if (ids.length) {
                const [owned] = await c.query<RowDataPacket[]>(`SELECT im.Id FROM IncomingMails im
                    JOIN MailDispatches d ON d.Subject=im.Subject
                    JOIN MailboxMessages mm ON mm.IncomingMailId=im.Id
                    JOIN Mailboxes b ON b.Id=mm.MailboxId
                    WHERE d.Id IN (?) AND d.MailboxId=? AND d.Subject LIKE ? AND im.CaseId IS NULL
                    AND (im.MessageId=d.MessageId OR im.MessageId LIKE '<%@ps.collision>')
                    AND b.Address IN (?,?) FOR UPDATE`, [ids, boxId, this.tag + '-%', sender, target]);
                mails.push(...owned.map(r => r.Id));
                await c.query('DELETE r FROM MailDispatchRaw r JOIN MailDispatchAttempts a ON a.MessageId=r.MessageId WHERE a.DispatchId IN (?)', [ids]);
                await c.query('DELETE FROM MailDispatchAttempts WHERE DispatchId IN (?) AND ReusedMessageId IS NOT NULL', [ids]);
                await c.query('DELETE FROM MailDispatchAttempts WHERE DispatchId IN (?)', [ids]);
                await c.query('DELETE FROM MailDispatches WHERE Id IN (?) AND MailboxId=? AND CreatedBy=?', [ids, boxId, person]);
            }
            if (this.letters.length) {
                await c.query('DELETE FROM LetterEvents WHERE LetterId IN (?)', [this.letters]);
                await c.query('DELETE FROM Letters WHERE Id IN (?) AND ProjectId=112 AND Description=?', [this.letters, this.tag]);
            }
            if (mails.length) await c.query('DELETE FROM IncomingMails WHERE Id IN (?)', [mails]);
        });
    }
}
function zeroMd5(size: number) {
    const block = Buffer.alloc(mib);
    const hash = createHash('md5');
    for (let i = 0; i < size; i++) hash.update(block);
    return hash.digest('hex');
}

export async function letterProof(d: Dispatch, sent: boolean) {
    const [r] = await rows(
        "SELECT l.Status outgoing, i.Status incoming, i.ResponseIKNumber answer, l.Number number, " + envelopeOf('l.Id') + " mail, " +
        "DATE_FORMAT(l.RegistrationDate,'%Y-%m-%d') day, (SELECT COUNT(*) FROM LetterEvents WHERE LetterId=l.Id AND EventType=?) events " +
        "FROM Letters l JOIN Letters i ON i.Id=? WHERE l.Id=?", [Setup.LetterEventType.SENT, d.repliesToLetterId, d.letterId]);
    check(r && Number(r.events) === Number(sent), 'Liczba zdarzeń SENT');
    if (sent) {
        check(d.sentAt && r.day === warsawDay(d.sentAt) && r.outgoing === Setup.OurLetterStatus.SENT &&
            r.incoming === Setup.IncomingLetterStatus.REPLIED && r.answer === r.number && r.mail === d.incomingMailId, 'Status, data lub powiązanie pism');
    } else {
        check(r.outgoing === Setup.OurLetterStatus.APPROVED && r.incoming !== Setup.IncomingLetterStatus.REPLIED && !r.answer, 'Nieuprawnione zamknięcie pisma');
    }
    return { outgoing: r.outgoing, incoming: r.incoming, day: r.day, events: Number(r.events) };
}
