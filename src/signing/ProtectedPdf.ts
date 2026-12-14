import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';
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

const MODIFICATION_PERMISSIONS = {
    modifyannotations: 'dodawania adnotacji',
    modifyforms: 'wypełniania i podpisywania pól formularza',
    modifyother: 'innych zmian dokumentu',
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

/** Returns the author's modification restrictions, or null for an unencrypted PDF. */
export async function inspectProtectedPdf(bytes: Buffer): Promise<string[] | null> {
    try {
        const result = await runQpdf(bytes, ['--suppress-recovery', '--json', '--json-key=encrypt', '--json-key=qpdf']);
        if (result.code === 2 && /: invalid password\s*$/i.test(result.error)) {
            throw new SigningError('PDF_PASSWORD_REQUIRED', 'Do otwarcia tego pliku potrzebne jest hasło');
        }
        if (result.code === 2) throw new SigningError('INVALID_PDF', 'Plik PDF jest uszkodzony lub ma nieobsługiwane szyfrowanie.');
        if (result.code !== 0 || result.error) throw new Error('PDF inspection produced warnings');
        const { encrypt, qpdf } = JSON.parse(result.json);
        if (encrypt.encrypted === false) return null;
        if (encrypt.encrypted !== true || (!encrypt.userpasswordmatched && !encrypt.ownerpasswordmatched) ||
            !qpdf?.[1]?.trailer?.value?.['/Encrypt']) throw new Error('Incomplete PDF inspection');
        inspectObjects(qpdf[1]);
        if (bytes.includes('/ByteRange')) {
            throw new SigningError('ALREADY_SIGNED', 'PDF zawiera ślad wcześniejszego podpisu. Nie można przygotować kopii bez szyfrowania.');
        }
        if (qpdf[1].trailer.value['/Prev'] != null) throw new Error('Encrypted PDF has earlier revisions');
        const permissions = Object.entries(MODIFICATION_PERMISSIONS);
        if (permissions.some(([permission]) => typeof encrypt.capabilities?.[permission] !== 'boolean')) {
            throw new Error('Incomplete PDF permissions');
        }
        return permissions.filter(([permission]) => encrypt.capabilities[permission] === false)
            .map(([, label]) => label);
    } catch (error) {
        if (error instanceof SigningError) throw error;
        throw new SigningError('PDF_PROTECTION_UNCERTAIN', 'Nie udało się potwierdzić uprawnień lub wcześniejszych podpisów PDF.');
    }
}

/** The warnings of a successful check, or an empty list when the output is not complete. */
function readWarnings(diagnostics: string): string[] {
    const lines = diagnostics.trim().split(/\r?\n/);
    return lines.pop() === '[worker eval]: operation succeeded with warnings' ? lines : [];
}

// Acrobat leaves the linearization hint table outdated when it signs. The table only speeds up
// web viewing; QPDF still checks every object and stream and reports their faults separately.
const LINEARIZATION_HINT_WARNINGS = [
    /^linearized file contains an uncompressed object after a compressed one in a cross-reference stream$/,
    /^object count mismatch for page \d+: hint table = \d+; computed = \d+$/,
    /^page 0 has shared identifier entries$/,
    /^page \d+: shared object \d+: in hint table but not computed list$/,
];

function onlyOutdatedLinearizationHints(diagnostics: string): boolean {
    const prefix = 'WARNING: /input.pdf: ';
    const warnings = readWarnings(diagnostics);
    return warnings.length > 0 && warnings.every((warning) => warning.startsWith(prefix) &&
        LINEARIZATION_HINT_WARNINGS.some((known) => known.test(warning.slice(prefix.length))));
}

async function onlyDuplicateGoogleDocsDestinations(bytes: Buffer, diagnostics: string): Promise<boolean> {
    const warnings = readWarnings(diagnostics);
    if (warnings.length === 0) return false;
    const duplicateDestination = /^WARNING: \/input\.pdf \(object (\d+) (\d+), offset \d+\): dictionary has duplicated key \/(h\.[a-z0-9]+); last occurrence overrides earlier ones$/;
    const matches = warnings.map((warning) => duplicateDestination.exec(warning));
    if (matches.some((match) => !match) || bytes.includes('/ByteRange')) return false;

    // Both parsers keep the last entry. Limit the exception to internal links in unsigned Docs exports.
    const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
    if (!doc.getProducer()?.endsWith(' Google Docs Renderer') || doc.catalog.has(PDFName.of('AcroForm')))
        return false;
    const reference = doc.catalog.get(PDFName.of('Dests'));
    if (!(reference instanceof PDFRef)) return false;
    const destinations = doc.context.lookupMaybe(reference, PDFDict);
    return !!destinations && matches.every((match) => !!match &&
        reference.objectNumber === Number(match[1]) &&
        reference.generationNumber === Number(match[2]) &&
        destinations.lookup(PDFName.of(match[3])) instanceof PDFArray);
}

/** Checks PDF streams and xrefs that pdf-lib may otherwise leave unread during invisible signing. */
export async function validatePdfStructure(bytes: Buffer): Promise<void> {
    try {
        const { code, error } = await runQpdf(bytes, ['--suppress-recovery', '--check']);
        if (code === 0 && !error) return;
        if (code === 3 && onlyOutdatedLinearizationHints(error)) return;
        if (code === 3 && await onlyDuplicateGoogleDocsDestinations(bytes, error)) return;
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
