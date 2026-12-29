import { fold } from './contactRules';

export type Contact = { id: number; name: string; surname: string; entity: string };
type FullName = { name: string; surname: string };

const TITLE = /^(mgr|inz|dr|hab|arch|prof|pan|pani)$/;
const WORD = /^\p{L}+(-\p{L}+)?$/u;
const proper = (word: string) => word.toLowerCase().replace(/(^|-)\p{L}/gu, letter => letter.toUpperCase());
const parts = (address: string) => fold(address.split('@')[0]).split(/[._-]+/).map(part => part.replace(/\d+$/, '')).filter(Boolean);

/** Imiona, które już są w kontaktach: po nich poznajemy, że tekst jest imieniem i nazwiskiem, a nie nazwą działu. */
export const firstNames = (contacts: Contact[]) => new Map(contacts.map(({ name }) => name.trim()).filter(name => name.length > 2 && WORD.test(name)).map(name => [fold(name), proper(name)]));

/** Imię i nazwisko z nagłówka maila, a gdy go nie ma, z adresu. Czego nie da się poznać, zostaje puste. */
export function guessName(label: string, address: string, names: Map<string, string>, body = ''): FullName {
    const order = (words: string[]): FullName | undefined => {
        if (words.length !== 2 || !words.every(word => WORD.test(word))) return undefined;
        const [name, surname] = names.has(fold(words[0])) ? words : names.has(fold(words[1])) ? [words[1], words[0]] : [];
        return name ? { name: names.get(fold(name))!, surname: proper(surname) } : undefined;
    };
    const fromLabel = label.includes('@') ? undefined : order(label.replace(/["'(),]/g, ' ').split(/\s+/).filter(word => word && !TITLE.test(fold(word).replace(/\./g, ''))));
    if (fromLabel) return fromLabel;
    const local = parts(address);
    const initial = local.length === 2 && local[0].length === 1 && local[1].length > 2 && WORD.test(local[1]) ? local[0] : '';
    const guess = order(local) ?? (initial ? { name: '', surname: proper(local[1]) } : undefined);
    if (!guess) return { name: '', surname: '' };
    // Adres nie ma polskich znaków; treść maila często podaje to samo nazwisko z nimi.
    const words = body.match(/\p{L}+(-\p{L}+)?/gu) ?? [];
    const at = words.findIndex((word, i) => /^\p{Lu}/u.test(word) && fold(word) === fold(guess.surname) && (!initial || fold(words[i - 1] ?? '').startsWith(initial)));
    if (at < 0) return guess;
    return { name: guess.name || names.get(fold(words[at - 1] ?? '')) || '', surname: proper(words[at]) };
}

/** Osoby z kontaktów, do których może należeć nowy adres: zgodne nazwisko i nic, co przeczy imieniu. */
export function similarContacts(address: string, guess: FullName, contacts: Contact[]): Contact[] {
    const local = parts(address);
    const whole = local.join('');
    return contacts.filter(contact => {
        const name = fold(contact.name).trim(), surname = fold(contact.surname).trim();
        if (surname.length < 4 || !name) return false;
        if (guess.surname) {
            if (fold(guess.surname) !== surname) return false;
            if (guess.name) return fold(guess.name) === name;
        }
        const rest = local.filter(part => part !== surname);
        if (rest.length < local.length) return rest.every(part => part === name || part === name[0]);
        return [name[0] + surname, surname + name[0], name + surname, surname + name].includes(whole);
    }).slice(0, 3);
}
