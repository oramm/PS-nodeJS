import { Parser } from 'htmlparser2';

export const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const allowed = new Set(
    'p br div span b strong em i u s blockquote pre code ul ol li table thead tbody tr th td hr h1 h2 h3 h4'.split(' '),
);

function safeLink(href: string | undefined) {
    if (!href || !/^(?:https?:\/\/|mailto:)/i.test(href) || /[\x00-\x1f\x7f]/.test(href)) return null;
    try {
        const url = new URL(href);
        return escapeText(url.href).replace(/"/g, '&quot;');
    } catch {
        return null;
    }
}

// Budujemy nowy HTML. Z atrybutów źródła przenosimy tylko sprawdzony URL.
export function mailHtml(source: string | null) {
    if (!source) return null;
    let result = '',
        skip = 0;
    const links: boolean[] = [];
    new Parser({
        onopentag(name, attrs) {
            if (skip || ['head', 'script', 'style', 'iframe', 'object', 'svg', 'template'].includes(name)) skip++;
            else if (name === 'a') {
                const href = safeLink(attrs.href);
                links.push(!!href);
                if (href) result += '<a href="' + href + '" target="_blank" rel="noopener noreferrer">';
            } else if (allowed.has(name)) result += '<' + name + '>';
        },
        onclosetag(name) {
            if (skip) skip--;
            else if (name === 'a') {
                if (links.pop()) result += '</a>';
            } else if (allowed.has(name) && name !== 'br' && name !== 'hr') result += '</' + name + '>';
        },
        ontext(value) {
            if (!skip) result += escapeText(value);
        },
    }).end(source);
    return result || null;
}
