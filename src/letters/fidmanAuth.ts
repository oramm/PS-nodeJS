import { createHash, timingSafeEqual } from 'crypto';
import type { RequestHandler } from 'express';

const digest = (value: string) => createHash('sha256').update(value).digest();
function authenticated(key: 'FIDMAN_LETTERS_TOKEN' | 'FIDMAN_MAIL_TOKEN', header?: string) {
    const token = /^Bearer ([!-~]{32,512})$/.exec(header ?? '')?.[1];
    const secret = process.env[key];
    if (!token || !secret || !/^[!-~]{32,512}$/.test(secret)) return false;
    const expected = digest(secret);
    return (
        timingSafeEqual(digest(token), expected) &&
        !timingSafeEqual(digest(process.env.EAG_FIDMAN_TOKEN ?? ''), expected) &&
        (key !== 'FIDMAN_MAIL_TOKEN' || !timingSafeEqual(digest(process.env.FIDMAN_LETTERS_TOKEN ?? ''), expected)) &&
        !timingSafeEqual(digest(process.env.EAG_FIN_TOKEN ?? ''), expected)
    );
}

export const fidmanAuth =
    (key: 'FIDMAN_LETTERS_TOKEN' | 'FIDMAN_MAIL_TOKEN'): RequestHandler =>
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
