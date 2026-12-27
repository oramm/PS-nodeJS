-- Skrzynki pobierane harmonogramem (build/scripts/mail-sync.js) wybiera ADMIN albo ENVI_MANAGER na ekranie "Pisma".
-- Zastepuje zmienna MAIL_SYNC_MAILBOX_IDS; UPDATE przenosi jej stan z produkcji (tylko zbs.ik.01@).
ALTER TABLE Mailboxes
    ADD COLUMN AutoSync TINYINT(1) NOT NULL DEFAULT 0;
UPDATE Mailboxes SET AutoSync = 1 WHERE Address = 'zbs.ik.01@envi.com.pl';
