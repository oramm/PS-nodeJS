-- POCZTA_PROJEKTU-2: indeks poczty projektow w PS (tresc maili, polozenie na serwerze, stan synchronizacji).
-- Nazwa IncomingMails zostaje mimo poczty wyslanej (zmiana zepsulaby skill rejestracji pism): to tozsamosc wiadomosci,
-- jeden wiersz na Message-ID. Polozenie na serwerze (skrzynka, folder, UIDVALIDITY, UID) lezy w MailboxMessages.
--
-- Down jest stratny: CONVERT z powrotem na utf8mb3 zamienia znaki 4-bajtowe (emoji) na '?'.

-- 1. Emoji w tematach i tresci; unicode_ci ignoruje akcenty przy szukaniu. MessageId porownujemy binarnie (patrz nizej).
ALTER TABLE IncomingMails CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE IncomingMails
    MODIFY COLUMN MessageId varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'Naglowek RFC Message-ID (znormalizowany w PS), porownywany binarnie. Klucz idempotencji skanu i synchronizacji.',
    MODIFY COLUMN `To` varchar(1000) NOT NULL;

ALTER TABLE IncomingMails
    ADD COLUMN IF NOT EXISTS Cc varchar(1000) NULL,
    ADD COLUMN IF NOT EXISTS InReplyTo varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN IF NOT EXISTS ReferencesHeader text NULL,
    ADD COLUMN IF NOT EXISTS ThreadKey varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT 'Klucz watku; NULL traktowany jako MessageId (zapytania uzywaja COALESCE).',
    ADD COLUMN IF NOT EXISTS Html mediumtext NULL COMMENT 'Oryginal HTML do wyswietlenia (w sandboxie); Body to tekst do szukania.',
    ADD COLUMN IF NOT EXISTS Size int unsigned NULL,
    ADD COLUMN IF NOT EXISTS Attachments mediumtext NULL COMMENT 'JSON [{part, filename, contentType, size, inline, cid?}], tylko metadane; pliki z IMAP na zadanie.',
    ADD COLUMN IF NOT EXISTS CaseId int(11) NULL,
    ADD COLUMN IF NOT EXISTS ContentHash char(64) NULL COMMENT 'SHA-256 z From, Date, Subject, Size: wykrywa ten sam Message-ID nadany dwom roznym wiadomosciom.',
    ADD COLUMN IF NOT EXISTS AgentRegisteredAt datetime NULL COMMENT 'Kiedy mail przerobil skill rejestracji pism. NULL = wiersz zalozyla synchronizacja, skill jeszcze go nie widzial.',
    ADD COLUMN IF NOT EXISTS SyncStatus enum('COMPLETE','PARTIAL') NULL COMMENT 'PARTIAL = zapisano sama koperte, tresc do ponownego pobrania. NULL = wiersz agenta.',
    ADD COLUMN IF NOT EXISTS BodyTruncated tinyint(1) NOT NULL DEFAULT 0;

ALTER TABLE IncomingMails
    ADD KEY IF NOT EXISTS idx_incoming_mails_thread (ThreadKey),
    ADD KEY IF NOT EXISTS idx_incoming_mails_date (Date),
    ADD KEY IF NOT EXISTS idx_incoming_mails_case (CaseId);

ALTER TABLE IncomingMails
    ADD CONSTRAINT IncomingMails_Case_fk FOREIGN KEY IF NOT EXISTS (CaseId) REFERENCES Cases (Id) ON DELETE SET NULL ON UPDATE CASCADE;

-- Wszystkie dotychczasowe wiersze zalozyl skill; LastUpdated = LastUpdated chroni znacznik przed ON UPDATE.
UPDATE IncomingMails SET AgentRegisteredAt = LastUpdated, LastUpdated = LastUpdated WHERE AgentRegisteredAt IS NULL AND EditorId IS NOT NULL;

-- 2. Polozenia wiadomosci na serwerze (ten sam mail moze lezec w INBOX jednej skrzynki i w Sent drugiej).
CREATE TABLE IF NOT EXISTS MailboxMessages (
    Id int(11) NOT NULL AUTO_INCREMENT,
    MailboxId int(11) NOT NULL,
    Folder varchar(100) NOT NULL,
    Direction enum('IN','OUT') NOT NULL,
    UidValidity int unsigned NOT NULL,
    Uid int unsigned NOT NULL,
    IncomingMailId int(11) NOT NULL,
    InternalDate datetime NULL,
    DeletedAt datetime NULL COMMENT 'Wiadomosci nie ma juz na serwerze (UID nie wraca w tej samej UIDVALIDITY).',
    CreatedAt timestamp NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_mailbox_messages_location (MailboxId, Folder, UidValidity, Uid),
    KEY idx_mailbox_messages_mail (IncomingMailId),
    CONSTRAINT fk_mailbox_messages_mailbox FOREIGN KEY (MailboxId) REFERENCES Mailboxes (Id) ON DELETE CASCADE,
    CONSTRAINT fk_mailbox_messages_mail FOREIGN KEY (IncomingMailId) REFERENCES IncomingMails (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Stan synchronizacji folderu: kursor UID i ostatni blad. UidValidity = 0 to wiersz zalozony przez blad logowania.
CREATE TABLE IF NOT EXISTS MailboxSyncStates (
    Id int(11) NOT NULL AUTO_INCREMENT,
    MailboxId int(11) NOT NULL,
    Folder varchar(100) NOT NULL,
    UidValidity int unsigned NOT NULL,
    LastUid int unsigned NOT NULL DEFAULT 0,
    LastRunAt datetime NULL,
    LastError varchar(500) NULL,
    CreatedAt timestamp NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_mailbox_sync_states_folder (MailboxId, Folder),
    CONSTRAINT fk_mailbox_sync_states_mailbox FOREIGN KEY (MailboxId) REFERENCES Mailboxes (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
