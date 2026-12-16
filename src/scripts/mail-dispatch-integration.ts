/**
 * Tylko dla dyspozytora. Z katalogu backendu, po ustawieniu lokalnego środowiska:
 * yarn ts-node --transpile-only src/scripts/mail-dispatch-integration.ts <katalog wyników> <Persons.Id> <folder GD> <SHA256 PDF>
 * W folderze testowym: k5.pdf (do 128 KiB), k5-25.bin i k5-37.bin (same zera, odpowiednio 25 i 37 MiB).
 * PS tylko czyta Dysk. Na obu kontach potrzebne min. 75 MiB wolnego miejsca. Wiadomości pozostają na serwerze.
 * Uruchamiać bez innych synchronizacji na tej lokalnej bazie. Bez HTTP, bez ładowania src/index.ts.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { loadEnv } from '../setup/loadEnv';

export const sender = 'ps.test.poczta@envi.com.pl';
export const target = 'ps.test.adres.nowa@envi.com.pl';
export const boxId = 9;
export const mib = 1024 ** 2;
export const [, , output, personArg, folder, pdfHash] = process.argv;
export const person = Number(personArg);

class Failure extends Error {}
export function check(value: unknown, reason: string): asserts value {
    if (!value) throw new Failure(reason);
}
export function reason(error: unknown) {
    return error instanceof Failure ? error.message : 'Błąd operacji (dane ukryte)';
}

function guard() {
    const env = process.env;
    check(env.NODE_ENV === 'development' && env.DB_NAME === 'envikons_local' &&
        ['localhost', '127.0.0.1'].includes(env.DB_HOST ?? ''), 'Wymagane development i lokalna envikons_local');
    // Nie próbujemy dowodzić bezpieczeństwa dowolnego wyrażenia przez próbkowanie adresów.
    const exact = '^ps\\.test\\.adres\\.nowa@envi\\.com\\.pl$';
    check(['^ps\\.test\\..*@envi\\.com\\.pl$', '^ps\\.test\\.[^@]+@envi\\.com\\.pl$', exact]
        .includes(env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST ?? ''), 'Niedozwolona allowlista');
    check(env.MAIL_DISPATCH_MAILBOX_IDS === String(boxId), 'Dozwolona tylko skrzynka 9');
    env.MAIL_DISPATCH_RECIPIENT_ALLOWLIST = exact;
    check(process.argv.length === 6 && Number.isSafeInteger(person) && person > 0 &&
        /^[\w-]{10,}$/.test(folder) && /^[a-f0-9]{64}$/i.test(pdfHash), 'Argumenty: katalog, osoba, folder, SHA256');
    check((env.MAILBOX_PASSWORD_SECRET?.trim().length ?? 0) >= 32 && env.REFRESH_TOKEN, 'Brak konfiguracji poczty lub Dysku');
    env.MAILBOX_IMAP_HOST = env.MAILBOX_SMTP_HOST = 'mail.envi.com.pl';
    env.MAILBOX_IMAP_PORT = '993';
    env.MAILBOX_IMAP_SECURE = 'true';
    env.DB_MULTIPLE_STATEMENTS = 'false';
    const dir = fs.realpathSync(output);
    check(fs.statSync(dir).isDirectory(), 'Katalog wyników nie istnieje');
    for (let p = dir; ; p = path.dirname(p)) {
        check(!fs.existsSync(path.join(p, '.git')), 'Katalog wyników musi być poza repozytorium');
        if (p === path.dirname(p)) break;
    }
    return dir;
}

export type Result = {
    test: string; status: 'PASS' | 'FAIL'; mode: string; error?: string;
    inbox?: number; sent?: number; sha256?: string; rssMiB?: number;
    [key: string]: unknown;
};

async function main() {
    // Własny, zamknięty zestaw pól. Nie przepuszczamy logów zależności, SQL, treści wyjątków ani konfiguracji.
    const log = console.log.bind(console);
    const table = console.table.bind(console);
    console.log = console.warn = console.error = console.info = console.debug = () => undefined;
    const rows: Result[] = [];
    let file: string | undefined;
    try {
        loadEnv();
        const dir = guard();
        if (!process.send) {
            const next = path.join(dir, 'mail-dispatch-' + randomUUID() + '.json');
            fs.writeFileSync(next, '[]', { flag: 'wx' });
            file = next;
        }
        const { run } = await import('./mailDispatchIntegration/scenarios');
        await run(row => {
            rows.push(row);
            if (file) fs.writeFileSync(file, JSON.stringify(rows, null, 2));
        });
    } catch (e) {
        rows.push({ test: 'K5', mode: 'kontrola', status: 'FAIL', error: reason(e) });
    }
    if (!process.send) {
        if (file) fs.writeFileSync(file, JSON.stringify(rows, null, 2));
        // Console.table korzysta wewnętrznie z console.log.
        console.log = log;
        table(rows, ['test', 'status', 'mode', 'inbox', 'sent', 'sha256', 'rssMiB', 'checked', 'error']);
        if (file) log(file);
    }
    return rows.some(r => r.status === 'FAIL') ? 1 : 0;
}

if (require.main === module) {
    main().then(code => process.exit(code), () => {
        process.stdout.write('K5 FAIL: błąd zapisu wyników\n');
        process.exit(1);
    });
}
