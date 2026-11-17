import { loadEnv } from '../setup/loadEnv';
loadEnv();

import { runFolderGuard } from '../folderGuard/FolderGuard';
import ToolsDb from '../tools/ToolsDb';

export async function main(args = process.argv.slice(2)) {
    const driveArgs = args.filter((arg) => arg.startsWith('--drive-id='));
    const driveId = driveArgs[0]?.slice('--drive-id='.length);
    if (args.some((arg) => arg !== '--dry-run' && arg !== '--apply' && !/^--drive-id=[A-Za-z0-9_-]+$/.test(arg)) ||
        driveArgs.length > 1 ||
        (args.includes('--dry-run') && args.includes('--apply')))
        throw new Error('Użycie: folder-guard [--dry-run | --apply] [--drive-id=<id dysku współdzielonego>]; domyślnie --dry-run.');
    try {
        console.log(JSON.stringify(await runFolderGuard(!args.includes('--apply'), driveId), null, 2));
    } finally {
        await ToolsDb.pool.end();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error('[FolderGuard]', error);
        process.exitCode = 1;
    });
}
