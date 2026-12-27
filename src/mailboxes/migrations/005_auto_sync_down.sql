-- Cofniecie 005: przed cofnieciem kodu ustaw MAIL_SYNC_MAILBOX_IDS wedlug kolumny AutoSync.
ALTER TABLE Mailboxes
    DROP COLUMN AutoSync;
