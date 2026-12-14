import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString } from 'pdf-lib';
import * as renderer from '../../PdfPageRenderer';
import { finalize, prepare, validate } from '../../PdfSigning';
import { runQpdf, validatePdfStructure } from '../../ProtectedPdf';
import { buildSignedAttributes, readSignerCertificate, sha256 } from '../../CmsSigning';
import { readByteRanges, signedBytes } from '../../PdfSignatureLayout';
import { makeOutdatedLinearizedPdf } from '../../__tests__/testPdfs';
import {
    b64, Kit, KitIdentity, LETTER_DOC_ID, LETTER_FOLDER_ID, LETTER_ID, makeIdentity, makeKit, makePlainPdf, MIME,
    PERSON_ID, sha256Hex, softwareCardSign, tokenOf,
} from './jobsTestKit';

let identity: KitIdentity;
let kit: Kit;
let plain: Buffer;
let aes: Buffer;
let password: Buffer;
let restricted: Buffer;
let signed: Buffer;

async function encrypt(bytes: Buffer, openPassword = '', permissions: string[] = []) {
    const result = await runQpdf(bytes, ['--encrypt', openPassword, 'owner-secret', '256',
        ...permissions, '--', '/output.pdf']);
    expect(result.code).toBe(0);
    return Buffer.from(result.pdf!);
}

beforeAll(async () => {
    identity = await makeIdentity();
    plain = await makePlainPdf('Potwierdzenie wadium');
    const withObjectStreams = Buffer.from(await (await PDFDocument.load(plain)).save());
    [aes, password, restricted] = await Promise.all([
        encrypt(plain), encrypt(plain, 'haslo-do-otwarcia'), encrypt(withObjectStreams, '', ['--annotate=n']),
    ]);
});

beforeEach(async () => {
    kit = await makeKit(identity.allowlist);
});

afterEach(() => jest.restoreAllMocks());

const certBody = () => ({ chain: identity.chainDer.map(b64) });
const capability = () => ({ ...certBody(), protectedPdf: true });

async function start(...documents: Buffer[]) {
    const files = documents.map((bytes, index) => {
        const gdFileId = 'PROTECTED_TEST_FILE_' + index;
        kit.drive.add({ id: gdFileId, name: 'Dokument ' + index + '.pdf', mimeType: MIME.pdf,
            parents: [LETTER_FOLDER_ID] }, bytes);
        return { kind: 'DRIVE_FILE', gdFileId, withGraphic: false };
    });
    const job = await kit.controller.createJob(PERSON_ID, { letterId: LETTER_ID, files });
    return { ...job, token: tokenOf(job.protocolUrl), files };
}

async function previousSignature() {
    if (!signed) {
        const first = await prepare(plain, identity.chainDer, 'none', { now: kit.clock.now });
        signed = finalize(first.preparedPdf, first.signedAttrsDer,
            softwareCardSign(first.hashToSign, identity.privateKey), identity.chainDer);
    }
    return signed;
}

function cardSignatures(result: { files: Array<{ hashToSign: string }> }) {
    return { signatures: result.files.map((file, index) => ({
        index, signature: b64(softwareCardSign(Buffer.from(file.hashToSign, 'hex'), identity.privateKey)),
    })) };
}

it('podpisuje eksport Google Docs z powtórzonym odsyłaczem, a odrzuca ten sam duplikat poza słownikiem odsyłaczy', async () => {
    async function googlePdf(dictionaryKey: string) {
        const doc = await PDFDocument.load(kit.drive.files.get(LETTER_DOC_ID)!.bytes!);
        doc.setProducer('Skia/PDF m161 Google Docs Renderer');
        const page = doc.getPage(0);
        const entries = doc.context.obj({
            'h.first': [page.ref, 'Fit'],
            'h.other': [page.ref, 'FitH', 100],
        });
        doc.catalog.set(PDFName.of(dictionaryKey), doc.context.register(entries));
        const pdf = Buffer.from(await doc.save({ useObjectStreams: false }));
        const offset = pdf.indexOf('/h.other ');
        expect(offset).toBeGreaterThan(0);
        pdf.write('/h.first', offset, 'ascii'); // Equal length keeps the xref offsets valid.
        expect((await runQpdf(pdf, ['--suppress-recovery', '--check'])).code).toBe(3);
        return pdf;
    }

    const exported = await googlePdf('Dests');
    const invalid = await googlePdf('Other');
    const job = await start(exported, invalid);
    const result = await kit.controller.submitCertificate(job.token, { ...capability(), copyDecisions: [] });
    expect(result.files.map((file) => file.index)).toEqual([0]);
    expect(result.skippedFiles).toEqual([expect.objectContaining({ index: 1, reason: expect.stringMatching(/PDF jest uszkodzony/) })]);
    await expect(kit.controller.submitSignatures(job.token, cardSignatures(result))).resolves.toEqual({ status: 'done' });
    expect(kit.drive.writes.map((write) => write.op)).toEqual(['upload', 'trash']);
    const signedCopy = kit.drive.files.get(kit.drive.writes[0].id)!.bytes!;
    expect(validate(signedCopy).valid).toBe(true);
});

it.each([
    [false, true], [false, false], [true, true], [true, false],
])('wadium AES z pustym hasłem, zakaz adnotacji = %s, zgoda = %s', async (restrictAnnotations, approve) => {
    const source = restrictAnnotations ? restricted : aes;
    const job = await start(source);
    const originalId = job.files[0].gdFileId;
    const digest = sha256Hex(source).toLowerCase();
    const offer = await kit.controller.submitCertificate(job.token, capability());
    expect(offer).toEqual({ files: [], copyCandidates: [{
        index: 0, name: 'Dokument 0.pdf', sha256: digest,
        ...(restrictAnnotations && { restrictionDescription: 'Autor pliku zabronił dodawania adnotacji.' }),
    }] });
    expect(kit.drive.writes).toEqual([]);
    const result = await kit.controller.submitCertificate(job.token, {
        ...capability(), copyDecisions: offer.copyCandidates?.map((file) => ({ ...file, accept: approve })),
    });
    if (approve) {
        expect(result.files).toHaveLength(1);
        await expect(kit.controller.submitSignatures(job.token, cardSignatures(result))).resolves.toEqual({ status: 'done' });
        expect(kit.drive.writes.map((write) => write.op)).toEqual(['upload', 'trash']);
        const upload = kit.drive.files.get(kit.drive.writes[0].id)!.bytes!;
        expect(validate(upload).valid).toBe(true);
        expect((await PDFDocument.load(upload)).isEncrypted).toBe(false);
        expect(kit.repo.signatures).toEqual([expect.objectContaining({ sourceGdFileId: originalId, sourceSha256: digest })]);
    } else {
        expect(result).toEqual({ files: [], skippedFiles: [{ index: 0, name: 'Dokument 0.pdf',
            reason: 'Brak zgody na przygotowanie osobnej kopii bez szyfrowania.' }] });
        const status = await kit.controller.getJobStatus(job.jobId, PERSON_ID);
        expect(status.files[0]).toMatchObject({ skipped: true, signedGdFileId: null });
        expect(kit.drive.writes).toEqual([]);
        expect(kit.repo.signatures).toEqual([]);
    }
    expect(sha256Hex(kit.drive.files.get(originalId)!.bytes!).toLowerCase()).toBe(digest);
});

it('odróżnia hasło, blokadę, podpis zaszyfrowanego PDF, uszkodzenie i niezgodną kopię', async () => {
    const encryptedSigned = await encrypt(await previousSignature());
    const locked = await PDFDocument.load(plain);
    const field = locked.context.register(locked.context.obj({
        FT: 'Sig', T: PDFString.of('Unsigned'), Lock: { Type: 'SigFieldLock', Action: 'All' },
    }));
    locked.catalog.set(PDFName.of('AcroForm'), locked.context.obj({ Fields: [field] }));
    const encryptedLocked = await encrypt(Buffer.from(await locked.save()));
    const job = await start(password, encryptedLocked, encryptedSigned, Buffer.from('not a PDF'), restricted);
    const offer = await kit.controller.submitCertificate(job.token, capability());
    expect(offer.copyCandidates?.map((file) => file.index)).toEqual([4]);
    const compare = jest.spyOn(renderer, 'comparePdfPages').mockResolvedValue(false);
    const result = await kit.controller.submitCertificate(job.token, {
        ...capability(), copyDecisions: offer.copyCandidates?.map((file) => ({ ...file, accept: true })),
    });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(result.files).toEqual([]);
    expect(result.skippedFiles?.map((file) => file.reason)).toEqual([
        'Do otwarcia tego pliku potrzebne jest hasło',
        expect.stringMatching(/PDF ma blokadę.*Lock/),
        expect.stringMatching(/PDF zawiera wcześniejszy podpis/),
        expect.stringMatching(/PDF jest uszkodzony/),
        expect.stringMatching(/Kopia różni się od źródła/),
    ]);
    const state = await kit.controller.getJobStatus(job.jobId, PERSON_ID);
    expect(state.status).toBe('failed');
    expect(state.files.map((file) => [file.skipped, file.skipReason, file.signedGdFileId])).toEqual(
        result.skippedFiles?.map((file) => [true, file.reason, null]));
    await expect(kit.controller.submitSignatures(job.token, { signatures: [] })).rejects.toMatchObject({ status: 409 });
    expect(kit.drive.writes).toEqual([]);
    expect(kit.repo.signatures).toEqual([]);
});

it('pomija uszkodzony strumień strony także przy podpisie bez grafiki', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const stream = PDFDict.withContext(doc.context);
    stream.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    page.node.set(PDFName.of('Contents'), doc.context.register(PDFRawStream.of(stream, Buffer.from('broken deflate'))));
    const job = await start(Buffer.from(await doc.save()));
    const result = await kit.controller.submitCertificate(job.token, { ...capability(), copyDecisions: [] });
    expect(result.files).toEqual([]);
    expect(result.skippedFiles?.[0].reason).toMatch(/PDF jest uszkodzony/);
    expect(kit.drive.writes).toEqual([]);
});

it('wykrywa różnicę w liczbie, kolejności, tekście i obrazie stron', async () => {
    async function document(pages: Array<[string, number]>) {
        const doc = await PDFDocument.create();
        for (const [label, x] of pages) {
            const page = doc.addPage([180, 180]);
            page.drawText(label, { x: 10, y: 120 });
            page.drawRectangle({ x, y: 30, width: 30, height: 30 });
        }
        return Buffer.from(await doc.save());
    }
    const source = await document([['A', 10], ['B', 70]]);
    const variants: Array<Array<[string, number]>> = [
        [['A', 10]],
        [['B', 70], ['A', 10]],
        [['A', 10], ['C', 70]],
        [['A', 10], ['B', 90]],
    ];
    expect(await renderer.comparePdfPages(source, await document([['A', 10], ['B', 70]]))).toBe(true);
    for (const pages of variants) expect(await renderer.comparePdfPages(source, await document(pages))).toBe(false);
});

it('podpisuje przyrostowo tylko poprawną wcześniejszą rewizję i zachowuje ważność obu podpisów', async () => {
    const original = await previousSignature();
    const tampered = Buffer.from(original);
    tampered[12] ^= 1;
    const job = await start(original, tampered, await makePlainPdf('Trzeci dokument'));
    const offer = await kit.controller.submitCertificate(job.token, capability());
    expect(offer.copyCandidates).toEqual([]);
    const result = await kit.controller.submitCertificate(job.token, { ...capability(), copyDecisions: [] });
    expect(result.files.map((file) => file.index)).toEqual([0, 2]);
    expect(result.skippedFiles).toEqual([{ index: 1, name: 'Dokument 1.pdf',
        reason: 'Nie udało się potwierdzić ważności wcześniejszych podpisów PDF.' }]);
    await kit.controller.submitSignatures(job.token, cardSignatures(result));
    expect(kit.drive.writes.map((write) => write.name)).toEqual(['Dokument 0_pdp.pdf', 'Dokument 2_pdp.pdf']);
    const first = kit.drive.files.get(kit.drive.writes[0].id)!.bytes!;
    const last = kit.drive.files.get(kit.drive.writes[1].id)!.bytes!;
    expect(first.subarray(0, original.length)).toEqual(original);
    expect(validate(first).signatures.map((signature) => signature.valid)).toEqual([true, true]);
    expect(validate(last).signatures.map((signature) => signature.valid)).toEqual([true]);
    expect(kit.repo.signatures.map((signature) => signature.sourceGdFileId))
        .toEqual([job.files[0].gdFileId, job.files[2].gdFileId]);
    const state = await kit.controller.getJobStatus(job.jobId, PERSON_ID);
    expect(state.files.filter((file) => file.signedGdFileId)).toHaveLength(2);
});

it('podpisuje plik podpisany w Acrobacie z nieaktualną tablicą podpowiedzi, a odrzuca zmieniony i uszkodzony', async () => {
    const unsigned = await makeOutdatedLinearizedPdf();
    const attributes = buildSignedAttributes(readSignerCertificate(identity.chainDer),
        sha256(signedBytes(unsigned, readByteRanges(unsigned)[0])));
    const original = finalize(unsigned, attributes.der,
        softwareCardSign(attributes.hash, identity.privateKey), identity.chainDer);
    expect(validate(original).valid).toBe(true);
    const check = await runQpdf(original, ['--suppress-recovery', '--check']);
    expect(check.code).toBe(3);
    const object = (pattern: RegExp) => expect.stringMatching(pattern);
    expect(check.error.trim().split(/\r?\n/)).toEqual([
        object(/linearized file contains an uncompressed object after a compressed one in a cross-reference stream$/),
        object(/object count mismatch for page 0: hint table = 3; computed = 2$/),
        object(/page 0 has shared identifier entries$/),
        object(/page 0: shared object \d+: in hint table but not computed list$/),
        object(/operation succeeded with warnings$/),
    ]);

    const tampered = Buffer.from(original);
    tampered.write('20', tampered.indexOf('10 10 50 50 re f'), 'latin1'); // Page contents only.
    await expect(validatePdfStructure(tampered)).resolves.toBeUndefined();
    // The same hint warnings together with a stream that cannot be decoded.
    const broken = Buffer.from(original);
    broken.write('/Filter', broken.indexOf('/Filler'), 'latin1');

    const job = await start(original, tampered, broken);
    const result = await kit.controller.submitCertificate(job.token, { ...capability(), copyDecisions: [] });
    expect(result.files.map((file) => file.index)).toEqual([0]);
    expect(result.skippedFiles?.map((file) => file.reason)).toEqual([
        'Nie udało się potwierdzić ważności wcześniejszych podpisów PDF.',
        'Plik PDF jest uszkodzony lub nie można go poprawnie odczytać.',
    ]);
    await kit.controller.submitSignatures(job.token, cardSignatures(result));
    const signedTwice = kit.drive.files.get(kit.drive.writes[0].id)!.bytes!;
    expect(signedTwice.subarray(0, original.length)).toEqual(original);
    expect(validate(signedTwice).signatures.map((signature) => signature.valid)).toEqual([true, true]);
});

it.each([true, false])('nie przyjmuje zgody po zmianie bajtów, nowe źródło zaszyfrowane = %s', async (encrypted) => {
    const job = await start(aes);
    const offer = await kit.controller.submitCertificate(job.token, capability());
    const replacement = await makePlainPdf('Inna wersja');
    kit.drive.files.get(job.files[0].gdFileId)!.bytes = encrypted ? await encrypt(replacement) : replacement;
    const result = await kit.controller.submitCertificate(job.token, { ...capability(), copyDecisions: offer.copyCandidates?.map((file) => ({ ...file, accept: true })) });
    expect(result.files).toEqual([]);
    expect(result.skippedFiles?.[0].reason).toMatch(/Plik zmienił się/);
    expect(kit.drive.writes).toEqual([]);
});

it.each([false, true])('zachowuje protokół poprzedniego klienta, allowPartial = %s', async (allowPartial) => {
    const job = await start(aes, plain);
    const response = kit.controller.submitCertificate(job.token, { ...certBody(), ...(allowPartial ? { allowPartial } : {}) });
    if (allowPartial) {
        const result = await response;
        expect(result.files.map((file) => file.index)).toEqual([1]);
        expect(result).not.toHaveProperty('copyCandidates');
        expect(result.skippedFiles?.[0].reason).toMatch(/jest zabezpieczony szyfrowaniem/);
    } else {
        await expect(response).rejects.toMatchObject({ code: 'PREPARE_FAILED', status: 422 });
    }
});
