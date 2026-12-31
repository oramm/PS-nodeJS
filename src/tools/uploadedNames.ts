import type { Options } from 'multer';

/** Przeglądarka wysyła nazwę pliku w UTF-8, a multer odczytuje ją jako latin1. Nazwa już poprawna zostaje bez zmian. */
export function utf8Name(name: string): string {
    if (/[^\u0000-\u00ff]/.test(name)) return name;
    const utf8 = Buffer.from(name, 'latin1').toString('utf8');
    return utf8.includes('\uFFFD') ? name : utf8;
}

/** Do `multer({ fileFilter })`: poprawia nazwę, zanim zobaczy ją trasa. Przyjmuje każdy plik. */
export const utf8FileNames: NonNullable<Options['fileFilter']> = (_req, file, accept) => {
    file.originalname = utf8Name(file.originalname);
    accept(null, true);
};
