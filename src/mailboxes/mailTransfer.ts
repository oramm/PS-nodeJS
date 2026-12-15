import { ImapFlow } from 'imapflow';

export type MailLogin = { address: string; password: string };
export type FolderReport = { folder: string; sourceCount: number; sourceBytes: number; targetCount: number; targetBytes: number; copied: number };
export type TransferResult = { ok: boolean; folders: FolderReport[]; detail?: string };

type Meta = { uid: number; size: number; key: string; flags: Set<string>; date: Date };

const client = (login: MailLogin) => new ImapFlow({
    host: process.env.MAILBOX_IMAP_HOST?.trim() || 'mail.envi.com.pl',
    port: Number(process.env.MAILBOX_IMAP_PORT) || 993,
    secure: process.env.MAILBOX_IMAP_SECURE !== 'false',
    auth: { user: login.address, pass: login.password },
    logger: false,
});

/** Klucz wiadomości: Message-ID + rozmiar; bez Message-ID data + rozmiar. Wystarcza do wykrycia już skopiowanych. */
async function metas(c: ImapFlow, folder: string, readOnly: boolean): Promise<Meta[]> {
    const lock = await c.getMailboxLock(folder, { readOnly });
    try {
        if (!c.mailbox || c.mailbox.exists === 0) return [];
        const list: Meta[] = [];
        for await (const m of c.fetch('1:*', { uid: true, flags: true, internalDate: true, size: true, envelope: true }, { uid: true })) {
            const date = new Date(m.internalDate as any);
            list.push({ uid: m.uid, size: m.size ?? 0, flags: m.flags ?? new Set(), date,
                key: `${m.envelope?.messageId || date.toISOString()}|${m.size}` });
        }
        return list;
    } finally { lock.release(); }
}

const total = (list: Meta[]) => list.reduce((sum, m) => sum + m.size, 0);

/**
 * Kopiuje całą pocztę konta `from` do `to` (foldery o tych samych nazwach, po UID, z flagami i datą przyjęcia).
 * Powtórzenie nie dubluje: wiadomość już obecna w celu (ten sam klucz) jest pomijana. Niczego nie kasuje.
 * Zgodność = ta sama liczba i suma rozmiarów w każdym folderze.
 */
export async function transferMail(from: MailLogin, to: MailLogin): Promise<TransferResult> {
    const src = client(from);
    const dst = client(to);
    const folders: FolderReport[] = [];
    try {
        await src.connect();
        await dst.connect();
        const existing = new Set((await dst.list()).map(f => f.path));
        for (const folder of await src.list()) {
            if (folder.flags.has('\\Noselect') || folder.flags.has('\\NonExistent')) continue;
            if (!existing.has(folder.path)) { await dst.mailboxCreate(folder.path); existing.add(folder.path); }
            const source = await metas(src, folder.path, true);
            const have = new Map<string, number>();
            for (const m of await metas(dst, folder.path, true)) have.set(m.key, (have.get(m.key) ?? 0) + 1);
            let copied = 0;
            for (const m of source) {
                const left = have.get(m.key) ?? 0;
                if (left > 0) { have.set(m.key, left - 1); continue; }
                const lock = await src.getMailboxLock(folder.path, { readOnly: true });
                const chunks: Buffer[] = [];
                try {
                    const { content } = await src.download(String(m.uid), undefined, { uid: true });
                    for await (const chunk of content) chunks.push(chunk as Buffer);
                } finally { lock.release(); }
                await dst.append(folder.path, Buffer.concat(chunks), [...m.flags].filter(f => f !== '\\Recent'), m.date);
                copied++;
            }
            const target = await metas(dst, folder.path, true);
            folders.push({ folder: folder.path, sourceCount: source.length, sourceBytes: total(source),
                targetCount: target.length, targetBytes: total(target), copied });
        }
    } catch (error) {
        // Komunikat klienta IMAP nie niesie hasła; bez wiadomości zostaje sam opis kroku.
        return { ok: false, folders, detail: `Kopiowanie poczty przerwane: ${error instanceof Error ? error.message : 'błąd połączenia'}` };
    } finally {
        await src.logout().catch(() => undefined);
        await dst.logout().catch(() => undefined);
    }
    const bad = folders.filter(f => f.sourceCount !== f.targetCount || f.sourceBytes !== f.targetBytes);
    return bad.length
        ? { ok: false, folders, detail: `Niezgodność po kopiowaniu w folderach: ${bad.map(f => `${f.folder} (${f.sourceCount}/${f.sourceBytes} B -> ${f.targetCount}/${f.targetBytes} B)`).join(', ')}.` }
        : { ok: true, folders };
}
