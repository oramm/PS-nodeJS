import { canReadConfidential } from '../mailboxes/mailboxAccessPolicy';
import { constants, createHash, createPublicKey, JsonWebKey, publicEncrypt, randomBytes } from 'crypto';
import { SbAccessError } from './sbAccessPolicy';
import { SbAccessLevels, SbPublicKeyJwk } from './sbAccessTypes';

/**
 * Reguły szyfrowanych haseł SB (plan SBD, SBD-2). Czyste funkcje, bez I/O.
 *
 * Model: admin szyfruje hasło w przeglądarce kluczem publicznym komputera pracownika
 * (RSA-OAEP, SHA-256, 2048 bit), PS zapisuje tylko szyfrogram, odszyfrowuje wyłącznie
 * instalator SB na komputerze pracownika (klucz prywatny pod DPAPI, SBD-3).
 */

/** Hasło bazy PS: jedno wspólne konto agentów (decyzja właściciela 2026-10-19); poziom odczyt/zapis to etykieta. */
export const SB_SECRET_PS_DB = 'baza-ps';
export const SB_SECRET_AGENT_MAIL = 'poczta-sb-agent';
const MAIL_PREFIX = 'poczta-';

export const mailboxSecretName = (code: string) => MAIL_PREFIX + code;

/** Skrzynka ze spisu w zakresie potrzebnym regule haseł. */
export interface MailboxSecretInfo {
    code: string;
    projectId: number | null;
    contractId: number | null;
    passwordVersion?: number | null;
}

/**
 * JEDYNE miejsce reguły "jakie hasła wynikają z uprawnień": skrzynka z hasłem od PS (SKO-2) i każda skrzynka bez projektu
 * i kontraktu - własne hasło `poczta-<kod>`; pozostałe skrzynki projektów i kontraktów - konto techniczne; jedno hasło na bazę PS,
 * gdy poziom bazy jest inny niż brak. `mailboxes` = wynik personMailboxes, `registry` = spis skrzynek.
 * Hasła spoza tej listy nie da się udostępnić, a przy zmianie poziomów wypadają z bazy.
 */
export function expectedSecretNames(levels: SbAccessLevels, role: string | null | undefined, mailboxes: { code: string }[] = [], registry: MailboxSecretInfo[] = []): string[] {
    if (!canReadConfidential(role)) return [];
    const byCode = new Map(registry.map((mailbox) => [mailbox.code, mailbox]));
    const viaAgent = (code: string) => {
        const mailbox = byCode.get(code);
        return !!mailbox && mailbox.passwordVersion == null && (mailbox.projectId != null || mailbox.contractId != null);
    };
    const codes = [...new Set([...levels.mail, ...mailboxes.map((mailbox) => mailbox.code)])];
    return [
        ...codes.filter((code) => !viaAgent(code)).map(mailboxSecretName),
        ...(codes.some(viaAgent) ? [SB_SECRET_AGENT_MAIL] : []),
        ...(levels.psDb !== 'none' ? [SB_SECRET_PS_DB] : []),
    ];
}

/** Szyfrowanie tak jak w przeglądarce admina (RSA-OAEP SHA-256, base64): wynik przechodzi parseCiphertext. */
export function encryptForComputer(jwk: SbPublicKeyJwk, plaintext: string): string {
    return publicEncrypt(
        { key: createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' }), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(plaintext, 'utf8'),
    ).toString('base64');
}

/** Nazwa po ludzku do historii i na ekran. */
export function describeSecretName(name: string): string {
    if (name === SB_SECRET_PS_DB) return 'baza PS';
    if (name === SB_SECRET_AGENT_MAIL) return 'konto techniczne poczty (agent)';
    return name.startsWith(MAIL_PREFIX) ? `poczta ${name.slice(MAIL_PREFIX.length)}` : name;
}

const RSA_MODULUS_BYTES = 256; // 2048 bit
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** Pola klucza prywatnego RSA w JWK - ich obecność oznacza pomyłkę instalatora; odrzucamy. */
const PRIVATE_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'];

/**
 * Walidacja klucza publicznego: kty RSA, e AQAB, moduł dokładnie 2048 bit.
 * Zwraca tylko pola kanoniczne - nic więcej nie trafia do bazy.
 */
export function parsePublicKeyJwk(raw: unknown): SbPublicKeyJwk {
    const jwk = raw as any;
    const invalid = () =>
        new SbAccessError(400, 'Nieprawidłowy klucz publiczny (wymagany RSA 2048, wykładnik AQAB).');
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) throw invalid();
    if (PRIVATE_FIELDS.some((field) => field in jwk))
        throw new SbAccessError(400, 'Przesłano klucz prywatny - wysyła się wyłącznie klucz publiczny.');
    if (jwk.kty !== 'RSA' || jwk.e !== 'AQAB') throw invalid();
    if (typeof jwk.n !== 'string' || !BASE64URL.test(jwk.n)) throw invalid();
    const modulus = Buffer.from(jwk.n, 'base64url');
    if (modulus.length !== RSA_MODULUS_BYTES || (modulus[0] & 0x80) === 0) throw invalid();
    if (modulus.toString('base64url') !== jwk.n) throw invalid();
    return { kty: 'RSA', n: jwk.n, e: 'AQAB' };
}

/**
 * Odcisk klucza wg RFC 7638: SHA-256 nad kanonicznym JSON {"e","kty","n"} (klucze w kolejności
 * alfabetycznej, bez spacji). Zwracany jako hex małymi literami (64 znaki). Ta sama definicja
 * obowiązuje w instalatorze (SBD-3).
 */
export function keyThumbprint(jwk: SbPublicKeyJwk): string {
    const canonical = `{"e":"${jwk.e}","kty":"${jwk.kty}","n":"${jwk.n}"}`;
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Odcisk na ekran: pierwsze 8 znaków hex w dwóch grupach, np. "a3f9 1c07". */
export function displayFingerprint(thumbprint: string): string {
    return `${thumbprint.slice(0, 4)} ${thumbprint.slice(4, 8)}`;
}

/** Szyfrogram RSA-OAEP dla klucza 2048 bit: base64 (standardowe, z dopełnieniem) dokładnie 256 bajtów. */
export function parseCiphertext(raw: unknown): string {
    const invalid = new SbAccessError(400, 'Nieprawidłowy szyfrogram (oczekiwano base64, 256 bajtów).');
    if (typeof raw !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw invalid;
    const bytes = Buffer.from(raw, 'base64');
    if (bytes.length !== RSA_MODULUS_BYTES || bytes.toString('base64') !== raw) throw invalid;
    return raw;
}

export function parseSecretName(raw: unknown): string {
    if (typeof raw !== 'string' || !/^[a-z0-9-]{1,60}$/.test(raw))
        throw new SbAccessError(400, 'Nieprawidłowa nazwa hasła.');
    return raw;
}

/**
 * Token urządzenia: poświadczenie instalatora SB, który nie ma sesji przeglądarki.
 * 32 bajty losowe (base64url, 43 znaki); w bazie tylko skrót SHA-256 hex.
 */
export const SB_DEVICE_TOKEN_HEADER = 'x-envi-sb-device-token';
const DEVICE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newDeviceToken(): string {
    return randomBytes(32).toString('base64url');
}

/**
 * Osobisty klucz agenta (SBZ-1): instalator losuje go jak token urządzenia (32 bajty base64url),
 * agent podaje go w tym nagłówku, a do PS trafia tylko skrót (PUT /sbAccess/me/agentKey).
 * Skrót klucza liczy ta sama funkcja co skrót tokenu (deviceTokenHash): format jest ten sam.
 */
export const SB_AGENT_KEY_HEADER = 'x-envi-sb-agent-key';

/** Skrót klucza agenta z treści żądania: 64 znaki hex, małe litery. */
export function parseAgentKeyHash(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
        throw new SbAccessError(400, 'Skrót klucza agenta musi mieć 64 znaki szesnastkowe (SHA-256).');
    return value;
}

/** Skrót tokenu do bazy; null dla wartości, która nie może być tokenem (bez zapytania do bazy). */
export function deviceTokenHash(token: unknown): string | null {
    if (typeof token !== 'string' || !DEVICE_TOKEN_PATTERN.test(token)) return null;
    return createHash('sha256').update(token, 'utf8').digest('hex');
}
