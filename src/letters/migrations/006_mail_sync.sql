-- POCZTA_PROJEKTU-2: indeks poczty projektow w PS (tresc maili, polozenie na serwerze, stan synchronizacji).
-- Nazwa IncomingMails zostaje mimo poczty wyslanej (zmiana zepsulaby skill rejestracji pism): to tozsamosc wiadomosci,
-- jeden wiersz na Message-ID. Polozenie na serwerze (skrzynka, folder, UIDVALIDITY, UID) lezy w MailboxMessages.
--
-- Down (006_mail_sync_down.sql) usuwa indeks poczty i tresci z synchronizacji, ale nie cofa zestawu znakow,
-- dlugosci `To` ani binarnego MessageId: kazda z tych zmian wstecz moglaby uciac dane albo przerwac migracje.

-- 1. Emoji w tematach i tresci; unicode_ci ignoruje akcenty przy szukaniu. Kolumny zmieniane jawnie, nie przez
--    CONVERT TO: MariaDB stosuje CONVERT TO po MODIFY w tej samej instrukcji i nadpisuje binarne porownanie MessageId
--    (sprawdzone w probie 2026-12-16: unikalny indeks wyszedl utf8mb4_unicode_ci). Tu MessageId od razu binarnie,
--    bez stanu, w ktorym unikalny indeks uznalby dwa rozne ID za rowne.
--    Przed wdrozeniem sprawdz kolizje zapytaniem z listy czynnosci (post-change-checklist.md).
ALTER TABLE IncomingMails
    DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci,
    MODIFY COLUMN MessageId varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'Naglowek RFC Message-ID (znormalizowany w PS), porownywany binarnie. Klucz idempotencji skanu i synchronizacji.',
    MODIFY COLUMN Account varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'Skrzynka, z ktorej wiadomosc pobrano (parametr account MCP mail-imap-search, domyslnie envi).',
    MODIFY COLUMN Subject varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    MODIFY COLUMN Body mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'Tresc wiadomosci. mediumtext, bo przy pustym sql_mode text ucinalby dluzsze watki po cichu.',
    MODIFY COLUMN `From` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    MODIFY COLUMN `To` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL;

-- Historyczne Message-ID w postaci normalizeMessageId (mailHeaders.ts: bez bialych znakow, w <>, >255 znakow -> skrot):
-- skill wysyla surowe ID, a PS szuka po postaci znormalizowanej. IGNORE: jesli znormalizowane ID juz istnieje,
-- to ten sam mail zapisany dwa razy - wiersz zostaje bez zmian i nadal jest znajdowany przez blizniaka.
UPDATE IGNORE IncomingMails
SET MessageId = IF(CHAR_LENGTH(CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')) > 255,
        CONCAT('<', SHA1(CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')), '@ps.long-message-id>'),
        CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')),
    LastUpdated = LastUpdated
WHERE REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', '') <> ''
  AND MessageId <> CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>');

ALTER TABLE IncomingMails
    ADD COLUMN IF NOT EXISTS Cc varchar(1000) NULL,
    ADD COLUMN IF NOT EXISTS InReplyTo varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN IF NOT EXISTS ReferencesHeader text NULL,
    ADD COLUMN IF NOT EXISTS ThreadKey varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT 'Klucz watku; NULL traktowany jako MessageId (zapytania uzywaja COALESCE).',
    ADD COLUMN IF NOT EXISTS Html mediumtext NULL COMMENT 'Oryginal HTML do wyswietlenia (w sandboxie); Body to tekst do szukania.',
    ADD COLUMN IF NOT EXISTS Size int unsigned NULL,
    ADD COLUMN IF NOT EXISTS Attachments mediumtext NULL COMMENT 'JSON [{part, filename, contentType, size, inline, cid?}], tylko metadane; pliki z IMAP na zadanie.',
    ADD COLUMN IF NOT EXISTS CaseId int(11) NULL,
    ADD COLUMN IF NOT EXISTS ContentHash char(64) NULL COMMENT 'SHA-256 z Message-ID, From, Date, Subject, wszystkich czesci text/plain i text/html (z typem, bez normalizacji) i listy zalacznikow; NULL przy PARTIAL i tresci ucietej. Wykrywa ten sam Message-ID u dwoch roznych wiadomosci.',
    ADD COLUMN IF NOT EXISTS AgentRegisteredAt datetime NULL COMMENT 'Kiedy mail przerobil skill rejestracji pism. NULL = wiersz zalozyla synchronizacja, skill jeszcze go nie widzial.',
    ADD COLUMN IF NOT EXISTS SyncStatus enum('COMPLETE','PARTIAL') NULL COMMENT 'PARTIAL = zapisano sama koperte, tresc do ponownego pobrania. NULL = wiersz agenta.',
    ADD COLUMN IF NOT EXISTS BodyTruncated tinyint(1) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS SyncWrittenFields set('Body','To','Subject','From','Account','Date') NULL COMMENT 'Kolumny sprzed 006 (tresc i koperta) zapisane przez synchronizacje (takze w wierszu przejetym potem przez skill albo w dawnej kopercie uzupelnionej synchronizacja): cofniecie 006 czysci dokladnie je.';

ALTER TABLE IncomingMails
    ADD KEY IF NOT EXISTS idx_incoming_mails_thread (ThreadKey),
    ADD KEY IF NOT EXISTS idx_incoming_mails_date (Date),
    ADD KEY IF NOT EXISTS idx_incoming_mails_case (CaseId);

ALTER TABLE IncomingMails
    ADD CONSTRAINT IncomingMails_Case_fk FOREIGN KEY IF NOT EXISTS (CaseId) REFERENCES Cases (Id) ON DELETE SET NULL ON UPDATE CASCADE;

-- Dotychczasowe wiersze zalozyl skill (takze te z EditorId NULL po usunieciu osoby); LastUpdated = LastUpdated chroni
-- znacznik przed ON UPDATE. Wyjatek: wiersz bez autora z pusta trescia i pustym Do to wiersz synchronizacji zostawiony
-- przez cofniecie 006 (wiersz z pismem) - zostaje bez znacznika, a ponowna synchronizacja uzupelni go i oznaczy SyncStatus.
-- Przed pierwszym wdrozeniem lista czynnosci sprawdza, ze takich wierszy na produkcji nie ma.
UPDATE IncomingMails SET AgentRegisteredAt = LastUpdated, LastUpdated = LastUpdated
WHERE AgentRegisteredAt IS NULL AND (EditorId IS NOT NULL OR Body <> '' OR `To` <> '');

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
    RecipientAddresses text NULL COMMENT 'Adresy Do i DW z koperty IMAP tej kopii (male litery, spacja), bez nazw wyswietlanych: dopasowanie pism wyslanych.',
    ToText varchar(1000) NULL COMMENT 'Do tej kopii do wyswietlenia i szukania: ekran pokazuje adresatow tylko z kopii czytelnej dla osoby.',
    CcText varchar(1000) NULL COMMENT 'DW tej kopii do wyswietlenia i szukania.',
    RetriedAt datetime NULL COMMENT 'Ostatnie ponowienie pobrania tresci wiadomosci PARTIAL: kolejka ponowien od najdawniej ponawianych.',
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
    LastAttemptAt datetime NULL COMMENT 'Ostatnia proba (takze nieudana albo przerwana budzetem czasu); kolejnosc skrzynek.',
    LastSuccessAt datetime NULL COMMENT 'Ostatnie doczytanie folderu do konca bez bledu: ekran pokazuje "Zsynchronizowano" tylko z tej daty.',
    LastError varchar(500) NULL COMMENT 'Blad ostatniej proby albo lista UID nieoddanych przez serwer (kursor stoi przed nimi do ponowienia).',
    CreatedAt timestamp NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_mailbox_sync_states_folder (MailboxId, Folder),
    CONSTRAINT fk_mailbox_sync_states_mailbox FOREIGN KEY (MailboxId) REFERENCES Mailboxes (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Letters.IncomingMailId wskazuje teraz takze mail wyslany (potwierdzenie wysylki pisma z Wyslanych).
ALTER TABLE Letters
    MODIFY COLUMN IncomingMailId int(11) DEFAULT NULL COMMENT 'Mail niosacy pismo: przychodzacy, z ktorego pismo zarejestrowano, albo wyslany, ktorym pismo wyszlo (IncomingMails). NULL przy pismach bez maila.';
