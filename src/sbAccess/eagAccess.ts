import { createHash, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { SystemRoleName } from '../types/sessionTypes';
import EagAccessRepository, { EagAccount, EagChange } from './EagAccessRepository';
import { SbAccessError } from './sbAccessPolicy';

export function changeInput(body: unknown): EagChange {
    const { mode, revision, reason } = (body ?? {}) as Partial<EagChange>;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 3 ||
        (mode !== 'grant' && mode !== 'deny' && mode !== 'inherit') ||
        typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision >= 2147483647 ||
        typeof reason !== 'string' || reason.trim().length < 3 || reason.trim().length > 500)
        throw new SbAccessError(400, 'Sprawdź tryb, wersję i powód zmiany EAG (3–500 znaków).');
    return { mode, revision, reason: reason.trim() };
}

export function eagEntry(account: EagAccount) {
    const { personId, label, mode, revision, reason, updatedAt, updatedBy } = account;
    const defaultAllowed = account.active === 1 && (
        account.role === SystemRoleName.ADMIN || account.role === SystemRoleName.ENVI_MANAGER ||
        account.role === SystemRoleName.ENVI_EMPLOYEE
    );
    const allowed = account.active === 1 && (mode === 'grant' || (mode === 'inherit' && defaultAllowed));
    return { personId, label, mode, allowed, defaultAllowed, revision, reason, updatedAt, updatedBy };
}

/** Czynne konto FIDmana, któremu nie odebrano EAG. Rolę sprawdza trasa. */
export async function eagFidmanAccount(personId: number): Promise<boolean> {
    const [account] = await EagAccessRepository.accounts(personId);
    return account?.fidman === 1 && eagEntry(account).allowed;
}

function digest(value: string) {
    return createHash('sha256').update(value, 'utf8').digest();
}

function authenticate(header?: string): 'fidman' | 'fin' | null {
    const token = /^Bearer ([!-~]{32,512})$/.exec(header ?? '')?.[1];
    if (!token) return null;
    const candidate = digest(token);
    const matches = (secret?: string) =>
        !!secret && /^[!-~]{32,512}$/.test(secret) && timingSafeEqual(candidate, digest(secret));
    const fidman = matches(process.env.EAG_FIDMAN_TOKEN);
    const fin = matches(process.env.EAG_FIN_TOKEN);
    if (fidman === fin) return null; // No match or ambiguous shared credentials.
    return fidman ? 'fidman' : 'fin';
}

// Mounted before sessions and agent authentication. Never return identity details or reasons.
export async function checkEagAccess(req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'no-store');
    const app = authenticate(req.headers.authorization);
    // Node's native fetch also sends Sec-Fetch-Mode: cors. Browser-only signals
    // and ambient credentials are still rejected, even with a valid token.
    if (!app || ['origin', 'cookie', 'sec-fetch-site', 'sec-fetch-dest', 'referer', 'x-envi-sb-device-token',
        'x-envi-agent-token', 'x-envi-sb-agent-key'].some(k => k in req.headers)) {
        res.status(401).end();
        return;
    }
    const personId = req.body?.personId;
    if (!req.is('application/json') || !Number.isSafeInteger(personId) || personId < 1 ||
        personId > 2147483647 || Object.keys(req.body).length !== 1) {
        res.status(400).end();
        return;
    }
    try {
        const [account] = await EagAccessRepository.accounts(personId);
        if (!account || account[app] !== 1) {
            res.send({ allowed: false, staff: false });
            return;
        }
        const { allowed, defaultAllowed } = eagEntry(account);
        res.send({ allowed, staff: defaultAllowed });
    } catch {
        res.status(503).end();
    }
}
