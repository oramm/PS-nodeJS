import path from 'path';
import { loadPdfjs, nativeRequire } from './PdfPageAnalyzer';
import { SigningError } from './SigningError';

/**
 * Hard limits of the picture, whatever the page size says: a 576-byte PDF may declare a page
 * 10 x 14400 pt, and scaling only the width would ask for a canvas of several gigabytes.
 */
const MAX_HEIGHT_PX = 2400;
const MAX_PIXELS = 4_000_000;
/** pdfjs refuses to decode embedded images above this many pixels (they are drawn as blanks). */
const MAX_EMBEDDED_IMAGE_PIXELS = 16_000_000;

export async function renderPdfPage(
    pdfBytes: Buffer,
    pageNumber: number,
    options: { maxWidthPx?: number } = {},
): Promise<{ png: Buffer; widthPx: number; heightPx: number }> {
    const maxWidthPx = options.maxWidthPx ?? 1100;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Number.isFinite(maxWidthPx) || maxWidthPx < 1) {
        throw new SigningError('INVALID_PLACEMENT', 'Page number and maximum width must be positive.');
    }
    const loadingTask = openPdf(pdfBytes);
    let doc: any;
    try {
        doc = await loadingTask.promise;
        if (pageNumber > doc.numPages) {
            throw new SigningError('INVALID_PLACEMENT', `Page number must be between 1 and ${doc.numPages}.`);
        }
        const page = await doc.getPage(pageNumber);
        return await renderPage(page, maxWidthPx);
    } catch (e: any) {
        if (e instanceof SigningError) throw e;
        if (e && e.name === 'PasswordException') throw new SigningError('ENCRYPTED_PDF', 'The PDF is encrypted.');
        throw new SigningError('INVALID_PDF', 'The PDF page could not be rendered: ' + (e && e.message));
    } finally {
        if (doc) await doc.destroy();
        else await loadingTask.destroy();
    }
}

function openPdf(bytes: Buffer, strict = false) {
    const requireNative = nativeRequire();
    const pdfjsDir = path.dirname(requireNative.resolve('pdfjs-dist/package.json'));
    return loadPdfjs().getDocument({
        data: new Uint8Array(bytes),
        isEvalSupported: false,
        useSystemFonts: false,
        disableFontFace: true,
        useWorkerFetch: false,
        standardFontDataUrl: path.join(pdfjsDir, 'standard_fonts').split(path.sep).join('/') + '/',
        cMapUrl: path.join(pdfjsDir, 'cmaps').split(path.sep).join('/') + '/',
        cMapPacked: true,
        maxImageSize: MAX_EMBEDDED_IMAGE_PIXELS,
        stopAtErrors: strict,
        verbosity: 0,
    });
}

async function renderPage(page: any, maxWidthPx: number, strict = false) {
    const { createCanvas } = nativeRequire()('@napi-rs/canvas');
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(
        Math.floor(maxWidthPx) / base.width,
        MAX_HEIGHT_PX / base.height,
        Math.sqrt(MAX_PIXELS / (base.width * base.height)),
        strict ? 2 : Infinity,
    );
    if (strict && (!Number.isFinite(scale) || scale < 1 || base.width < 1 || base.height < 1)) {
        throw new Error('Unsupported page dimensions for PDF comparison');
    }
    const viewport = page.getViewport({ scale });
    const widthPx = Math.max(1, Math.min(Math.floor(maxWidthPx), (strict ? Math.ceil(viewport.width) : Math.round(viewport.width))));
    const heightPx = Math.max(1, Math.min(MAX_HEIGHT_PX, Math.ceil(viewport.height)));
    const canvas = createCanvas(widthPx, heightPx);
    await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport, background: '#ffffff' }).promise;
    return { png: canvas.toBuffer('image/png'), widthPx, heightPx };
}

export async function comparePdfPages(source: Buffer, copy: Buffer): Promise<boolean> {
    const originalTask = openPdf(source, true);
    try {
        const original = await originalTask.promise;
        const copyTask = openPdf(copy, true);
        try {
            const candidate = await copyTask.promise;
            if (original.numPages < 1 || original.numPages !== candidate.numPages ||
                await candidate.getPermissions() !== null) return false;
            for (let i = 1; i <= original.numPages; i++) {
                const left = await original.getPage(i);
                const right = await candidate.getPage(i);
                if (left.rotate !== right.rotate || left.userUnit !== right.userUnit ||
                    JSON.stringify(left.view) !== JSON.stringify(right.view)) return false;
                const leftText = await pageText(left);
                const rightText = await pageText(right);
                if (leftText !== rightText) return false;
                const leftImage = await renderPage(left, MAX_HEIGHT_PX, true);
                const rightImage = await renderPage(right, MAX_HEIGHT_PX, true);
                if (!leftImage.png.equals(rightImage.png)) return false;
            }
            return true;
        } finally {
            await copyTask.destroy();
        }
    } finally {
        await originalTask.destroy();
    }
}

async function pageText(page: any): Promise<string> {
    const { items } = await page.getTextContent();
    // PDF.js font identifiers are local to the loaded document.
    return JSON.stringify(items.map(({ fontName, ...item }: Record<string, unknown>) => item));
}
