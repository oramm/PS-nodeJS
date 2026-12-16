import { readFileSync } from 'fs';
import { join } from 'path';
import { CLEARED_ACCOUNT } from '../../incomingMails/mailSyncRules';

/**
 * Próba na MariaDB 10.6 (2026-12-16): `CONVERT TO ... utf8mb4_unicode_ci` w tej samej instrukcji co
 * `MODIFY MessageId ... utf8mb4_bin` zostawiło unikalny indeks MessageId bez rozróżniania wielkości liter.
 * Strażnik tekstu migracji; właściwy dowód to próba up/down na bazie lokalnej.
 */
test('006 nie uzywa CONVERT TO i ustawia MessageId binarnie', () => {
    const sql = readFileSync(join(__dirname, '..', '006_mail_sync.sql'), 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/CONVERT\s+TO/i);
    expect(sql).toMatch(/MODIFY COLUMN MessageId varchar\(255\) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL/);
});

test('r4 blad 4: cofniecie czysci dokladnie tresc i Do oznaczone jako zapisane przez synchronizacje, nie po znaczniku skilla', () => {
    const up = readFileSync(join(__dirname, '..', '006_mail_sync.sql'), 'utf8').replace(/--.*$/gm, '');
    const down = readFileSync(join(__dirname, '..', '006_mail_sync_down.sql'), 'utf8').replace(/--.*$/gm, '');
    const clear = down.match(/UPDATE IncomingMails[\s\S]*?;/)![0];
    expect(clear).toMatch(/Body = IF\(FIND_IN_SET\('Body', SyncWrittenFields\) > 0, '', Body\)/);
    expect(clear).toMatch(/`To` = IF\(FIND_IN_SET\('To', SyncWrittenFields\) > 0, '', `To`\)/);
    expect(clear).not.toMatch(/AgentRegisteredAt/);
    // r5 B4: także koperta - temat, nadawca, skrzynka i data (stary backend oddaje je przy duplikacie bez sprawdzania dostępu)
    expect(up).toMatch(/ADD COLUMN IF NOT EXISTS SyncWrittenFields set\('Body','To','Subject','From','Account','Date'\)/);
    expect(clear).toMatch(/Subject = IF\(FIND_IN_SET\('Subject', SyncWrittenFields\) > 0, '', Subject\)/);
    expect(clear).toMatch(/`From` = IF\(FIND_IN_SET\('From', SyncWrittenFields\) > 0, '', `From`\)/);
    expect(clear).toMatch(new RegExp(`Account = IF\\(FIND_IN_SET\\('Account', SyncWrittenFields\\) > 0, '${CLEARED_ACCOUNT}', Account\\)`));
    expect(clear).toMatch(/Date = IF\(FIND_IN_SET\('Date', SyncWrittenFields\) > 0, '1970-01-01 00:00:00', Date\)/);
    // znacznik czytany przed usunięciem kolumny
    expect(down.indexOf('FIND_IN_SET')).toBeLessThan(down.indexOf('DROP COLUMN IF EXISTS SyncWrittenFields'));
});
