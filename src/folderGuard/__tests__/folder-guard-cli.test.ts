jest.mock('../../setup/loadEnv', () => ({ loadEnv: jest.fn() }));
jest.mock('../FolderGuard', () => ({ runFolderGuard: jest.fn() }));
jest.mock('../../tools/ToolsDb', () => ({ __esModule: true, default: {
    pool: { end: jest.fn().mockResolvedValue(undefined) },
} }));

import { runFolderGuard } from '../FolderGuard';
import { main } from '../../scripts/folder-guard';
import ToolsDb from '../../tools/ToolsDb';

it.each([
    { args: [], dryRun: true, driveId: undefined },
    { args: ['--dry-run'], dryRun: true, driveId: undefined },
    { args: ['--apply'], dryRun: false, driveId: undefined },
    { args: ['--drive-id=0A_test-123'], dryRun: true, driveId: '0A_test-123' },
    { args: ['--dry-run', '--drive-id=test-drive'], dryRun: true, driveId: 'test-drive' },
    { args: ['--drive-id=test-drive', '--apply'], dryRun: false, driveId: 'test-drive' },
])('przekazuje tryb i dysk: $args', async ({ args, dryRun, driveId }) => {
    await main(args);
    expect(runFolderGuard).toHaveBeenCalledWith(dryRun, driveId);
    expect(ToolsDb.pool.end).toHaveBeenCalledTimes(1);
});

it.each([
    ['--drive-id='],
    ['--drive-id'],
    ['--drive-id', 'test-drive'],
    ['--drive-id=two words'],
    ['--drive-id=test/drive'],
    ['--drive-id=test=drive'],
    ['--drive-id=first', '--drive-id=second'],
    ['--dry-run', '--apply', '--drive-id=test-drive'],
    ['--apply', '--drive-id=test-drive', '--unknown'],
])('odrzuca błędne argumenty bez uruchamiania strażnika: %j', async (...args) => {
    await expect(main(args)).rejects.toThrow('Użycie: folder-guard');
    expect(runFolderGuard).not.toHaveBeenCalled();
});
