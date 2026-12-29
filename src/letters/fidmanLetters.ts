import { createHash, timingSafeEqual } from 'crypto';
import express, { ErrorRequestHandler, RequestHandler } from 'express';
import { SystemRoleName } from '../types/sessionTypes';
import FidmanLettersRepository from './FidmanLettersRepository';
import FidmanLettersValidator from './FidmanLettersValidator';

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

const list: RequestHandler = async (req, res) => {
    const input: unknown = req.body;
    if (!req.is('application/json') || !FidmanLettersValidator.valid(input)) {
        res.status(400).end();
        return;
    }
    try {
        const account = await FidmanLettersRepository.account(input.personId);
        if (account?.active !== 1 || account.fidman !== 1 ||
            ![SystemRoleName.ADMIN, SystemRoleName.ENVI_MANAGER, SystemRoleName.ENVI_EMPLOYEE].includes(account.role)) {
            res.status(403).end();
            return;
        }
        const result = await FidmanLettersRepository.find(input, account.role);
        if (!result) res.status(404).end();
        else res.json(result);
    } catch {
        res.status(503).end();
    }
};

const invalidJson: ErrorRequestHandler = (_error, _req, res, _next) => { res.status(400).end(); };
export const fidmanLetters = [authorize, express.json({ limit: '4kb' }), list, invalidJson];
