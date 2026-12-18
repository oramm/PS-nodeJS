import fs from 'fs';
import path from 'path';
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFHexString,
    PDFName,
    PDFNumber,
    PDFPage,
    clip,
    cmyk,
    degrees,
    endPath,
    rectangle,
    rgb,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { runQpdf } from '../ProtectedPdf';
import { BYTERANGE_PLACEHOLDER_VALUE, patchByteRange } from '../PdfSignatureLayout';
import { signingAssetsDir } from '../SigningAssets';

export interface FixtureLine {
    x: number;
    y: number;
    text: string;
}

export interface FixtureOptions {
    /** Text lines drawn in 10 pt Open Sans, position of the baseline start. */
    lines: FixtureLine[];
    rule?: boolean;
    /** Position of the rule; default is the one under the standard closing (y 370, x 380-550). */
    ruleAt?: { y: number; x0: number; x1: number };
    image?: boolean;
    twoPages?: boolean;
    rotated?: boolean;
    crop?: boolean;
    whiteBackground?: boolean;
    greyBackground?: boolean;
    clip?: boolean;
}

/**
 * Letter-like fixtures mirroring the cases of Invoke-LetterClosingTests.ps1 from the
 * drive-szafir-sign skill. Plain A4 (595 x 842 points) built with an embedded TTF.
 */
export async function makeFixture(options: FixtureOptions): Promise<Buffer> {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(
        fs.readFileSync(path.join(signingAssetsDir(), 'OpenSans-Regular.ttf')),
        { subset: true },
    );
    const page: PDFPage = doc.addPage([595, 842]);
    if (options.rotated) page.setRotation(degrees(90));
    if (options.crop) page.setCropBox(20, 20, 550, 800);
    if (options.whiteBackground) {
        page.drawRectangle({
            x: 0,
            y: 0,
            width: 595,
            height: 842,
            color: cmyk(0, 0, 0, 0),
        });
    }
    if (options.greyBackground) {
        page.drawRectangle({
            x: 0,
            y: 0,
            width: 595,
            height: 842,
            color: rgb(0.9, 0.9, 0.9),
        });
    }
    if (options.clip) page.pushOperators(rectangle(0, 0, 595, 842), clip(), endPath());
    for (const line of options.lines) {
        page.drawText(line.text, { x: line.x, y: line.y, size: 10, font, color: rgb(0, 0, 0) });
    }
    if (options.rule) {
        page.drawLine({
            start: { x: options.ruleAt ? options.ruleAt.x0 : 380, y: options.ruleAt ? options.ruleAt.y : 370 },
            end: { x: options.ruleAt ? options.ruleAt.x1 : 550, y: options.ruleAt ? options.ruleAt.y : 370 },
            thickness: 1,
            color: rgb(0, 0, 0),
        });
    }
    if (options.image) {
        const png = await doc.embedPng(
            fs.readFileSync(
                path.join(signingAssetsDir(), 'envi_podpis_symbol_96x96_transparent.png'),
            ),
        );
        page.drawImage(png, { x: 400, y: 350, width: 50, height: 30 });
    }
    if (options.twoPages) doc.addPage([595, 842]);
    return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/**
 * A linearized PDF with an empty signature placeholder and an outdated hint table, as Acrobat
 * leaves it. QPDF reports the same four kinds of warnings as for a file signed in Acrobat.
 */
export async function makeOutdatedLinearizedPdf(): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const context = doc.context;
    const page = doc.addPage([200, 200]);
    // Renaming the unknown key Filler to Filter makes the stream undecodable at the same length.
    const sharedContents = context.register(context.stream('10 10 50 50 re f', { Filler: 'FlateDecode' }));
    page.node.set(PDFName.of('Contents'), sharedContents);
    page.node.set(PDFName.of('PageExtra'), context.register(context.stream('extra')));
    doc.addPage([200, 200]).node.set(PDFName.of('Contents'), sharedContents);
    const hexLength = 16384;
    const signature = context.register(context.obj({
        Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'ETSI.CAdES.detached',
        ByteRange: [0, BYTERANGE_PLACEHOLDER_VALUE, BYTERANGE_PLACEHOLDER_VALUE, BYTERANGE_PLACEHOLDER_VALUE],
        Contents: PDFHexString.of('0'.repeat(hexLength)),
    }));
    const field = context.register(context.obj({
        Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFHexString.fromText('Signature1'),
        V: signature, P: page.ref, Rect: [0, 0, 0, 0],
    }));
    page.node.set(PDFName.of('Annots'), context.obj([field]));
    doc.catalog.set(PDFName.of('AcroForm'), context.obj({ Fields: [field], SigFlags: 3 }));
    doc.catalog.set(PDFName.of('RootExtra'), context.register(context.obj({ Unused: true })));

    const { pdf } = await runQpdf(Buffer.from(await doc.save()),
        ['--linearize', '--compress-streams=n', '--object-streams=generate', '/output.pdf']);
    // Page 0 hands an object over to the catalog, so the hints count one object too many.
    let text = Buffer.from(pdf!).toString('latin1');
    const [, extra] = /\/PageExtra (\d+ 0 R)/.exec(text)!;
    text = text.replace('/PageExtra ' + extra, '/PageExtra ' + 'null'.padEnd(extra.length))
        .replace(/\/RootExtra \d+ 0 R/, '/RootExtra ' + extra);
    const bytes = Buffer.from(text, 'latin1');
    // Not jest's expect: the ENVI Podpis worker build compiles this helper without jest types.
    if (bytes.length !== pdf!.length) throw new Error('Linearized fixture changed length.');
    const streamAfter = (needle: string) => text.indexOf('stream\n', text.indexOf(needle)) + 7;
    // Cross-reference stream, /W [1 2 1]: free the last, unused object after the compressed ones.
    const entries = Number(/\/Index \[ \d+ (\d+) \]/.exec(text)![1]);
    bytes[streamAfter('/Type /XRef') + 4 * (entries - 1)] = 0;
    // Page offset hint table: a 36-byte header, object counts, page lengths, shared object counts
    // and 2-bit identifiers. Page 0 gets the shared object that only page 1 may list.
    const hints = streamAfter('<< /S ');
    const vectorBytes = (bitsAt: number) => Math.ceil(2 * bytes.readUInt16BE(hints + bitsAt) / 8);
    const sharedCounts = hints + 36 + vectorBytes(8) + vectorBytes(14);
    bytes[sharedCounts] |= 0x80;
    bytes[sharedCounts + 1] |= 0x20;
    return patchByteRange(bytes, hexLength).pdf;
}

/** Signature widgets of a PDF: rectangle, whether it has an appearance, 1-based page. */
export async function widgets(pdf: Buffer) {
    const doc = await PDFDocument.load(pdf);
    const found: Array<{ rect: number[]; hasAppearance: boolean; page: number }> = [];
    doc.getPages().forEach((page, index) => {
        const annots = page.node.Annots();
        if (!annots) return;
        for (let i = 0; i < annots.size(); i++) {
            const annot = annots.lookup(i, PDFDict);
            if (annot.get(PDFName.of('Subtype')) !== PDFName.of('Widget')) continue;
            const rect = annot
                .lookup(PDFName.of('Rect'), PDFArray)
                .asArray()
                .map((n) => (n as PDFNumber).asNumber());
            found.push({
                rect,
                hasAppearance: annot.has(PDFName.of('AP')),
                page: index + 1,
            });
        }
    });
    return found;
}
