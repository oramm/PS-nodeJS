import { Parser } from 'htmlparser2';

export const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const allowed = new Set(
    'p br div span b strong em i u s blockquote pre code ul ol li table thead tbody tr th td hr h1 h2 h3 h4'.split(' '),
);

// Budujemy nowy HTML wyłącznie z tekstu i znanych znaczników bez atrybutów.
export function mailHtml(source: string | null) {
    if (!source) return null;
    let result = '',
        skip = 0;
    new Parser({
        onopentag(name) {
            if (skip || ['head', 'script', 'style', 'iframe', 'object', 'svg', 'template'].includes(name)) skip++;
            else if (allowed.has(name)) result += '<' + name + '>';
        },
        onclosetag(name) {
            if (skip) skip--;
            else if (allowed.has(name) && name !== 'br' && name !== 'hr') result += '</' + name + '>';
        },
        ontext(value) {
            if (!skip) result += escapeText(value);
        },
    }).end(source);
    return result || null;
}
