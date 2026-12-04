import { Worker } from 'worker_threads';
import { comparePdfPages } from './PdfPageRenderer';
import { SigningError } from './SigningError';

const MAX_OUTPUT = 20 * 1024 * 1024;
const QPDF_WORKER = String.raw`
    const { parentPort, workerData } = require('worker_threads');
    const { readFileSync } = require('fs');
    const { join, dirname } = require('path');
    const { entry, bytes, args, maxOutput } = workerData;
    (async () => {
        const stdout = Buffer.alloc(maxOutput);
        const stderr = Buffer.alloc(4096);
        let out = 0, err = 0;
        const qpdf = await require(entry)({
            wasmBinary: readFileSync(join(dirname(entry), 'qpdf.wasm')),
            noInitialRun: true,
            preRun: [module => module.FS.init(null, byte => {
                if (out === stdout.length) throw new Error('QPDF output too large');
                stdout[out++] = byte;
            }, byte => { if (err < stderr.length) stderr[err++] = byte; })],
        });
        qpdf.FS.writeFile('/input.pdf', bytes);
        const code = qpdf.callMain(['/input.pdf', ...args]);
        let pdf;
        if (code === 0 && args[args.length - 1] === '/output.pdf') {
            pdf = qpdf.FS.readFile('/output.pdf');
            if (pdf.length > maxOutput) throw new Error('QPDF output too large');
        }
        parentPort.postMessage({
            code, json: stdout.toString('utf8', 0, out), error: stderr.toString('utf8', 0, err), pdf,
        });
    })().catch(() => parentPort.postMessage(null));
`;

/** One QPDF instance per operation. Both files live only in its virtual filesystem. */
export function runQpdf(bytes: Buffer, args: string[]): Promise<{
    code: number; json: string; error: string; pdf?: Uint8Array;
}> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(QPDF_WORKER, {
            eval: true,
            workerData: { entry: require.resolve('@neslinesli93/qpdf-wasm'), bytes, args, maxOutput: MAX_OUTPUT },
        });
        const timer = setTimeout(() => { void worker.terminate(); }, 12000);
        worker.once('message', (result) => {
            if (result) resolve(result);
            else reject(new Error('QPDF failed'));
        });
        worker.once('error', reject);
        worker.once('exit', () => {
            clearTimeout(timer);
            reject(new Error('QPDF stopped before returning a result'));
        });
    });
}

const BLOCKING_PERMISSIONS = {
    modifyannotations: 'dodawanie adnotacji i pól podpisu',
    modifyforms: 'wypełnianie i podpisywanie pól formularza',
    modifyother: 'inne zmiany dokumentu',
};

function inspectObjects(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const dict = value as Record<string, unknown>;
    if ('/ByteRange' in dict || dict['/Type'] === '/Sig' || dict['/Type'] === '/DocTimeStamp' ||
        (dict['/FT'] === '/Sig' && dict['/V'] != null) ||
        (typeof dict['/SigFlags'] === 'number' && (dict['/SigFlags'] & 3) !== 0)) {
        throw new SigningError('ALREADY_SIGNED', 'PDF zawiera wcześniejszy podpis lub znacznik podpisu. Nie można przygotować kopii bez szyfrowania.');
    }
    if ('/DocMDP' in dict || '/Lock' in dict || dict['/TransformMethod'] === '/FieldMDP') {
        throw new SigningError('PDF_LOCKED', 'PDF ma blokadę zmian dokumentu lub pól podpisu (DocMDP, FieldMDP albo Lock).');
    }
    if ('/SigFlags' in dict && typeof dict['/SigFlags'] !== 'number') throw new Error('Invalid signature flags');
    if ('/XFA' in dict) throw new Error('Unsupported XFA form');
    Object.values(dict).forEach(inspectObjects);
}

/** Returns false for a clean, unencrypted PDF. Ambiguous encrypted documents fail closed. */
export async function inspectProtectedPdf(bytes: Buffer): Promise<boolean> {
    try {
        const result = await runQpdf(bytes, ['--suppress-recovery', '--json', '--json-key=encrypt', '--json-key=qpdf']);
        if (result.code === 2 && /: invalid password\s*$/i.test(result.error)) {
            throw new SigningError('PDF_PASSWORD_REQUIRED', 'Do otwarcia tego pliku potrzebne jest hasło');
        }
        if (result.code === 2) throw new SigningError('INVALID_PDF', 'Plik PDF jest uszkodzony lub ma nieobsługiwane szyfrowanie.');
        if (result.code !== 0 || result.error) throw new Error('PDF inspection produced warnings');
        const { encrypt, qpdf } = JSON.parse(result.json);
        if (encrypt.encrypted === false) return false;
        if (encrypt.encrypted !== true || (!encrypt.userpasswordmatched && !encrypt.ownerpasswordmatched) ||
            !qpdf?.[1]?.trailer?.value?.['/Encrypt']) throw new Error('Incomplete PDF inspection');
        inspectObjects(qpdf[1]);
        if (bytes.includes('/ByteRange')) {
            throw new SigningError('ALREADY_SIGNED', 'PDF zawiera ślad wcześniejszego podpisu. Nie można przygotować kopii bez szyfrowania.');
        }
        if (qpdf[1].trailer.value['/Prev'] != null) throw new Error('Encrypted PDF has earlier revisions');
        const blocked = Object.entries(BLOCKING_PERMISSIONS).filter(([permission]) =>
            encrypt.capabilities?.[permission] === false);
        if (blocked.length) {
            throw new SigningError('PDF_LOCKED', 'PDF blokuje: ' + blocked.map(([, label]) => label).join(', ') + '.');
        }
        if (Object.keys(BLOCKING_PERMISSIONS).some((permission) => encrypt.capabilities?.[permission] !== true)) {
            throw new Error('Incomplete PDF permissions');
        }
        return true;
    } catch (error) {
        if (error instanceof SigningError) throw error;
        throw new SigningError('PDF_PROTECTION_UNCERTAIN', 'Nie udało się potwierdzić uprawnień lub wcześniejszych podpisów PDF.');
    }
}

/** Checks PDF streams and xrefs that pdf-lib may otherwise leave unread during invisible signing. */
export async function validatePdfStructure(bytes: Buffer): Promise<void> {
    try {
        const { code, error } = await runQpdf(bytes, ['--suppress-recovery', '--check']);
        if (code === 0 && !error) return;
    } catch {
        throw new SigningError('PDF_PROTECTION_UNCERTAIN', 'Nie udało się potwierdzić poprawności struktury PDF.');
    }
    throw new SigningError('INVALID_PDF', 'Plik PDF jest uszkodzony lub nie można go poprawnie odczytać.');
}

export async function createVerifiedPdfCopy(source: Buffer): Promise<Buffer> {
    try {
        const { code, error, pdf } = await runQpdf(source, ['--suppress-recovery', '--decrypt', '/output.pdf']);
        if (code === 0 && !error && pdf) {
            const copy = Buffer.from(pdf);
            if (await comparePdfPages(source, copy)) return copy;
        }
    } catch {
        // A failed conversion or verification also disqualifies the copy.
    }
    throw new SigningError('PDF_COPY_MISMATCH', 'Kopia różni się od źródła lub nie udało się wiarygodnie potwierdzić zgodności stron.');
}
