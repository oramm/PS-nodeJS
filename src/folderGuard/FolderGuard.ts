import { createHash, randomUUID } from 'crypto';
import type { drive_v3 } from 'googleapis';
import BugEventRepository from '../bugEvents/BugEventRepository';
import ToolsGapi from '../setup/Sessions/ToolsGapi';
import ToolsGd from '../tools/ToolsGd';
import ToolsMail from '../tools/ToolsMail';
import FolderGuardRepository, { GuardFolder } from './FolderGuardRepository';

type Category = 'restored' | 'would_restore' | 'moved' | 'unreachable' | 'foreign_trash' | 'restore_failed' | 'unknown_parent';
interface Finding extends GuardFolder {
    category: Category;
    detail: string;
    url: string;
}

let running = false;

export async function runFolderGuard(dryRun = true, driveId?: string) {
    if (running) throw new Error('Strażnik folderów już pracuje.');
    running = true;
    try {
        return await checkFolders(dryRun, driveId);
    } finally {
        running = false;
    }
}

async function checkFolders(dryRun: boolean, driveId?: string) {
    let folders = await FolderGuardRepository.findFolders();
    const knownIds = new Set([
        ...folders.map((folder) => folder.folderId),
        ...await FolderGuardRepository.findAncestorIds(),
    ]);
    const fingerprint = createHash('sha256')
        .update(`ps-folder-guard:${process.env.NODE_ENV || 'production'}${driveId ? `:drive:${driveId}` : ''}`)
        .digest('hex');
    const reports = new BugEventRepository();
    const previous = dryRun ? undefined : (await reports.find({ fingerprint, statuses: [], limit: 1 }))[0];
    const previousStates = (previous?.requestContext?.folderGuardStates ?? {}) as Record<string, string>;
    const auth = await ToolsGapi.getBackgroundAuth();
    const inventory = await ToolsGd.getFolderInventory(auth, driveId);
    if (driveId) folders = folders.filter((folder) => inventory.get(folder.folderId)?.driveId === driveId);
    const unavailable = new Map<string, string>();
    const read = async (id: string): Promise<drive_v3.Schema$File | undefined> => {
        if (driveId) {
            const file = inventory.get(id);
            return file?.driveId === driveId ? file : undefined;
        }
        if (inventory.has(id)) return inventory.get(id);
        if (unavailable.has(id)) return undefined;
        try {
            const file = await ToolsGd.getFileOrFolderMetaDataById(auth, id);
            inventory.set(id, file);
            return file;
        } catch (error: any) {
            const code = Number(error.response?.status ?? error.code);
            const reasons = error.response?.data?.error?.errors ?? [];
            if ((code !== 404 && code !== 403) || reasons.some((item: { reason: string }) =>
                /rateLimit|quota/i.test(item.reason))) throw error;
            unavailable.set(id, String(code));
            return undefined;
        }
    };
    // Dopytujemy tylko wyjątki. Awaria spisu/Google nie może udawać tysięcy braków.
    for (const folder of folders) await read(folder.folderId);
    const typeFolders = new Map<string, string[]>();
    for (const file of inventory.values()) {
        if (file.mimeType !== 'application/vnd.google-apps.folder') continue;
        for (const parent of file.parents ?? []) {
            const key = JSON.stringify([parent, file.name]);
            typeFolders.set(key, [...typeFolders.get(key) ?? [], file.id!]);
        }
    }
    const findings: Finding[] = [];
    const add = (folder: GuardFolder, category: Category, detail: string) => {
        findings.push({ ...folder, category, detail, url: ToolsGd.createGdFolderUrl(folder.folderId) });
    };
    const restoreResults = new Map<string, string | null>();
    for (const folder of folders) {
        const file = inventory.get(folder.folderId);
        if (!file) {
            add(folder, 'unreachable', `Folder nieosiągalny (${unavailable.get(folder.folderId)}); bez naprawy.`);
            continue;
        }
        if (file.mimeType !== 'application/vnd.google-apps.folder') {
            add(folder, 'unreachable', 'Identyfikator z bazy nie wskazuje folderu; bez naprawy.');
            continue;
        }
        let expectedParent = folder.parentFolderId;
        if (folder.typeFolderName) {
            // shortcut: historyczne sprawy bez cache rozpoznajemy po nazwie; usunąć po pełnym backfillu CaseTypeFolders.
            const candidates = typeFolders.get(JSON.stringify([expectedParent, folder.typeFolderName.trim()]));
            expectedParent = candidates?.length === 1 ? candidates[0] : null;
        }
        if (!expectedParent) {
            add(folder, 'unknown_parent', 'Nie można jednoznacznie ustalić rodzica z danych PS i folderu typu sprawy.');
        } else if (file.parents?.length !== 1 || file.parents[0] !== expectedParent) {
            const links = (file.parents ?? []).map(ToolsGd.createGdFolderUrl).sort().join(', ') || '(brak rodzica)';
            add(folder, 'moved', `Przeniesiony do ${links}; dysk: ${file.driveId ?? 'Mój dysk'}. Oczekiwano ${ToolsGd.createGdFolderUrl(expectedParent)}; bez przenoszenia.`);
        }
        if (!file.trashed) continue;

        // Sprawdzamy cały rzeczywisty łańcuch, także gdy sam folder usunięto jawnie.
        const path: drive_v3.Schema$File[] = [];
        const visited = new Set<string>();
        let current: drive_v3.Schema$File | undefined = file;
        let blocked = '';
        while (current?.trashed) {
            if (!current.id || visited.has(current.id)) {
                blocked = 'Nieprawidłowy łańcuch przodków.';
                break;
            }
            visited.add(current.id);
            if (current.mimeType !== 'application/vnd.google-apps.folder') {
                blocked = 'Przodek nie jest folderem; bez przywracania.';
                break;
            }
            if (current.explicitlyTrashed) {
                if (!knownIds.has(current.id)) {
                    blocked = `Jawnie wyrzucony obcy przodek ${ToolsGd.createGdFolderUrl(current.id)}; bez przywracania.`;
                    break;
                }
                path.push(current);
            }
            if (current.parents?.length !== 1) {
                blocked = `Niepełny łańcuch przodków dla ${ToolsGd.createGdFolderUrl(current.id)}; bez przywracania.`;
                break;
            }
            const parentId = current.parents[0];
            // Korzeń wybranego dysku nie występuje w spisie jego folderów.
            if (driveId && parentId === driveId) break;
            try {
                current = await read(parentId);
            } catch (error) {
                blocked = `Nie odczytano przodka ${ToolsGd.createGdFolderUrl(parentId)}: ${error instanceof Error ? error.message : String(error)}; bez przywracania.`;
                break;
            }
            if (!current) blocked = `Przodek nieosiągalny: ${ToolsGd.createGdFolderUrl(parentId)}; bez przywracania.`;
        }
        if (blocked || !path.length) {
            add(folder, 'foreign_trash', blocked || 'Kosz dziedziczony bez dostępnego, jawnie wyrzuconego przodka; bez przywracania.');
            continue;
        }
        let failure = '';
        for (const target of path.reverse()) {
            const id = target.id!;
            if (!dryRun && !restoreResults.has(id)) {
                try {
                    // Spis nie jest blokadą: tuż przed zapisem potwierdzamy kosz i rodzica.
                    const latest = await ToolsGd.getFileOrFolderMetaDataById(auth, id);
                    if (driveId && latest.driveId !== driveId)
                        throw new Error('Folder opuścił wybrany dysk podczas kontroli; bez zapisu.');
                    if (JSON.stringify(latest.parents) !== JSON.stringify(target.parents))
                        throw new Error('Rodzic zmienił się podczas kontroli; ponów w kolejnym przebiegu.');
                    if (latest.trashed && !latest.explicitlyTrashed)
                        throw new Error('Kosz stał się dziedziczony podczas kontroli; bez zapisu.');
                    if (latest.trashed) {
                        await ToolsGd.updateFile(auth, { id, trashed: false });
                        const restored = await ToolsGd.getFileOrFolderMetaDataById(auth, id);
                        if (restored.trashed !== false)
                            throw new Error('Google nie potwierdził przywrócenia folderu.');
                    }
                    restoreResults.set(id, null);
                } catch (error) {
                    restoreResults.set(id, error instanceof Error ? error.message : String(error));
                }
            }
            failure = restoreResults.get(id) ?? '';
            if (failure) break;
        }
        const links = path.map((item) => ToolsGd.createGdFolderUrl(item.id!)).join(', ');
        add(folder, failure ? 'restore_failed' : dryRun ? 'would_restore' : 'restored',
            failure ? `Nie udało się przywrócić: ${failure}. Łańcuch: ${links}` :
                `${dryRun ? 'Do przywrócenia' : 'Przywrócono'} z kosza: ${links}`);
    }

    const states: Record<string, string> = {};
    const fresh: Finding[] = [];
    for (const finding of findings) {
        const key = `${finding.kind}:${finding.id}:${finding.folderId}:${finding.category}`;
        const signature = createHash('sha256').update(finding.detail).digest('hex');
        states[key] = signature;
        if (previousStates[key] !== signature ||
            (finding.category === 'restored' && !dryRun)) fresh.push(finding);
    }
    if (!dryRun && fresh.length) {
        const message = '[UPR U5] Strażnik folderów PS\n' + fresh.map((item) =>
            `\nKontrakt: ${item.contract}\nEtap: ${item.milestone || '-'}\nSprawa: ${item.caseName || '-'}\n${item.url}\n[${item.category}] ${item.detail}`,
        ).join('\n');
        await reports.saveOccurrence({
            occurrenceKey: randomUUID(), fingerprint, severity: 'medium', source: 'manual',
            message: Buffer.byteLength(message, 'utf8') <= 60_000 ? message :
                `[UPR U5] Strażnik folderów PS: ${fresh.length} nowych ustaleń. Pełna lista w request_context.findings i w mailu.`,
            env: process.env.NODE_ENV || 'production',
            requestContext: { folderGuardStates: states, findings: fresh }, tags: ['upr-u5', 'folder-guard'],
            priorityScore: 50, occurrenceCount: 1,
        });
        if (previous && (previous.status === 'fixed' || previous.status === 'ignored'))
            await reports.markStatus(previous.id, 'new');
        try {
            await ToolsMail.sendServerErrorReport(message);
        } catch (error) {
            console.error('[FolderGuard] Raport jest w BugEvents; wysyłka maila nie powiodła się:', error);
        }
    } else if (!dryRun && previous && JSON.stringify(previousStates) !== JSON.stringify(states)) {
        await FolderGuardRepository.updateReportState(fingerprint, states);
    }
    return {
        dryRun, checked: folders.length,
        counts: findings.reduce((counts, item) => {
            counts[item.category] = (counts[item.category] ?? 0) + 1;
            return counts;
        }, {} as Record<string, number>),
        newFindings: fresh.length, findings,
    };
}
