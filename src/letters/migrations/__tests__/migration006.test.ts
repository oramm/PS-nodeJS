import { readFileSync } from 'fs';
import { join } from 'path';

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
