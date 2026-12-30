import { canReadConfidential } from '../mailboxes/mailboxAccessPolicy';
import { createHash, timingSafeEqual } from 'crypto';
import express, { ErrorRequestHandler, RequestHandler } from 'express';
import SigningJobRepository from '../signing/jobs/SigningJobRepository';
import { SystemRoleName, UserData } from '../types/sessionTypes';
import FidmanLettersRepository from './FidmanLettersRepository';
import FidmanLettersValidator, { LettersQuery } from './FidmanLettersValidator';
import LettersController from './LettersController';
import MailboxController from '../mailboxes/MailboxController';
import ToolsDb from '../tools/ToolsDb';
import ToolsGd from '../tools/ToolsGd';

const digest = (value: string) => createHash('sha256').update(value).digest();
function authenticated(header?: string) {
    const token = /^Bearer ([!-~]{32,512})$/.exec(header ?? '')?.[1];
    const secret = process.env.FIDMAN_LETTERS_TOKEN;
    if (!token || !secret || !/^[!-~]{32,512}$/.test(secret)) return false;
    const expected = digest(secret);
    return timingSafeEqual(digest(token), expected)
        && !timingSafeEqual(digest(process.env.EAG_FIDMAN_TOKEN ?? ''), expected)
        && !timingSafeEqual(digest(process.env.EAG_FIN_TOKEN ?? ''), expected);
}

const authorize: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Node fetch również wysyła Sec-Fetch-Mode: cors.
    if (!authenticated(req.headers.authorization) || ['origin', 'cookie', 'sec-fetch-site', 'sec-fetch-dest',
        'referer', 'x-envi-sb-device-token', 'x-envi-agent-token', 'x-envi-sb-agent-key'].some(k => k in req.headers)) {
        res.status(401).end();
        return;
    }
    next();
};

const text = (value: unknown) => value === null || value === undefined || value === '' ? null : String(value);
// Stare wiersze mają w bazie datę 0000-00-00; JSON.stringify w liście PS też robi z niej null.
function stamp(value?: Date | string | null) {
    const date = value ? new Date(value) : undefined;
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

/** Te same dane wiersza, które pokazuje lista pism PS, zawężone do pól potrzebnych FIDmanowi. */
async function describe(ids: number[], q: LettersQuery, systemRoleName: SystemRoleName) {
    if (!ids.length) return [];
    const user = { enviId: q.personId, systemRoleName } as UserData;
    const [found, signed, sent] = await Promise.all([
        LettersController.find([{ ids }], 'CONTRACT', user),
        new SigningJobRepository().listSignaturesByLetterIds(ids),
        FidmanLettersRepository.deliveries(ids),
    ]);
    // Jak w PS: stan wysyłki widzi osoba, która ma tę skrzynkę.
    const boxes = sent.length ? await MailboxController.readableMailboxIds(user) : [];
    const deliveries = sent.filter(item => boxes.includes(item.mailboxId));
    const byId = new Map(found.map(letter => [letter.id, letter]));
    return ids.flatMap(id => {
        const letter = byId.get(id);
        if (!letter) return [];
        const event = letter._lastEvent;
        const delivery = deliveries.find(item => item.letterId === id);
        return [{
            id, number: text(letter.number), description: text(letter.description), status: text(letter.status),
            direction: (letter as { isOur?: boolean }).isOur ? 'OUT' : 'IN',
            main: letter._entitiesMain.flatMap(entity => entity.name || []),
            cc: letter._entitiesCc.flatMap(entity => entity.name || []),
            // Pismo bywa też w sprawach innych umów; tych FIDman nie dostaje.
            cases: letter._cases.filter(item => item._parent?._contract?.id === q.contractId).map(item => ({
                milestone: [item._parent?._type?.name, (item._parent?.name?.trim().length ?? 0) > 1 && item._parent?.name?.trim()]
                    .filter(Boolean).join(' - ') || null,
                number: text(item._displayNumber), type: text(item._type?.name), name: text(ToolsDb.sqlToString(item.name?.trim() ?? '')),
            })),
            created: text(letter.creationDate), registered: text(letter.registrationDate),
            due: stamp(letter.responseDueDate)?.slice(0, 10) ?? null,
            event: event?.eventType ? { type: event.eventType, at: stamp(event._lastUpdated),
                by: text([event._editor?.name, event._editor?.surname].filter(Boolean).join(' ')) } : null,
            byAgent: !!letter._isCreatedByAgent, approvedDocumentation: !!letter.addedToApprovedDocumentation,
            relatedNumber: text(letter.relatedLetterNumber), responseNumber: text(letter.responseIKNumber),
            documentUrl: text(letter._documentOpenUrl), folderUrl: text(letter._gdFolderUrl),
            signatures: signed.filter(item => item.letterId === id).map(item => ({
                name: item.signedName, url: ToolsGd.createDocumentOpenUrl(item.signedGdFileId), by: item.certSubjectCn, at: stamp(item.signedAt),
                manual: item.method === 'MANUAL_UPLOAD',
            })),
            delivery: delivery ? { state: delivery.state, at: stamp(delivery.sentAt) } : null,
        }];
    });
}

const list: RequestHandler = async (req, res) => {
    const input: unknown = req.body;
    if (!req.is('application/json') || !FidmanLettersValidator.valid(input)) {
        res.status(400).end();
        return;
    }
    try {
        const account = await FidmanLettersRepository.account(input.personId);
        if (account?.active !== 1 || account.fidman !== 1 ||
            !canReadConfidential(account.role)) {
            res.status(403).end();
            return;
        }
        const page = await FidmanLettersRepository.findIds(input, account.role);
        if (!page) res.status(404).end();
        else res.json({ letters: await describe(page.ids, input, account.role), total: page.total });
    } catch {
        res.status(503).end();
    }
};

const invalidJson: ErrorRequestHandler = (_error, _req, res, _next) => { res.status(400).end(); };
export const fidmanLetters = [authorize, express.json({ limit: '4kb' }), list, invalidJson];
