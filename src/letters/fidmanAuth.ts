import { createHash, timingSafeEqual } from 'crypto';
import type { RequestHandler } from 'express';

const digest = (value: string) => createHash('sha256').update(value).digest();
// Każdy klucz musi się różnić od wcześniejszych, więc przejęcie jednego nie otwiera pozostałych.
const KEYS = ['FIDMAN_LETTERS_TOKEN', 'FIDMAN_MAIL_TOKEN', 'FIDMAN_NOTES_TOKEN'] as const;
type Key = (typeof KEYS)[number];
function authenticated(key: Key, header?: string) {
    const token = /^Bearer ([!-~]{32,512})$/.exec(header ?? '')?.[1];
    const secret = process.env[key];
    if (!token || !secret || !/^[!-~]{32,512}$/.test(secret)) return false;
    const expected = digest(secret);
    return (
        timingSafeEqual(digest(token), expected) &&
        !timingSafeEqual(digest(process.env.EAG_FIDMAN_TOKEN ?? ''), expected) &&
        KEYS.slice(0, KEYS.indexOf(key)).every((other) => !timingSafeEqual(digest(process.env[other] ?? ''), expected)) &&
        !timingSafeEqual(digest(process.env.EAG_FIN_TOKEN ?? ''), expected)
    );
}

export const fidmanAuth =
    (key: Key): RequestHandler =>
    (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        // Node fetch również wysyła Sec-Fetch-Mode: cors.
        if (
            !authenticated(key, req.headers.authorization) ||
            [
                'origin',
                'cookie',
                'sec-fetch-site',
                'sec-fetch-dest',
                'referer',
                'x-envi-sb-device-token',
                'x-envi-agent-token',
                'x-envi-sb-agent-key',
            ].some((k) => k in req.headers)
        ) {
            res.status(401).end();
            return;
        }
        next();
    };
