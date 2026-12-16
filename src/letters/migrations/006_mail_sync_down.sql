-- Cofniecie 006 (POCZTA_PROJEKTU-2). Usuwa indeks poczty: polozenia, stan synchronizacji, nowe kolumny.
-- Stary backend nie zna polozen, wiec kazdy wiersz IncomingMails zostawiony z trescia z synchronizacji wygladalby dla niego
-- jak zwykla koperta skilla. Dlatego:
--   - wiersze zalozone przez synchronizacje (AgentRegisteredAt NULL) bez pisma - usuniete (odtwarzalne ponownym przebiegiem);
--   - w pozostalych wierszach tresc i Do zapisane przez synchronizacje (znacznik SyncWrittenFields) - wyczyszczone, takze
--     w wierszu przejetym przez skill i w dawnej kopercie uzupelnionej synchronizacja; tresc wpisana przez skill zostaje.
-- Celowo NIE cofamy: utf8mb4 (powrot do utf8mb3 zamienia emoji na '?'), dlugosci `To` (skrocenie ucina adresy)
-- ani binarnego MessageId (porownanie bez wielkosci liter moze trafic w unikalny indeks i przerwac cofniecie).
-- Stary backend dziala z tymi typami bez zmian.
DELETE im FROM IncomingMails im
WHERE im.AgentRegisteredAt IS NULL AND NOT EXISTS (SELECT 1 FROM Letters l WHERE l.IncomingMailId = im.Id);
UPDATE IncomingMails
SET Body = IF(FIND_IN_SET('Body', SyncWrittenFields) > 0, '', Body),
    `To` = IF(FIND_IN_SET('To', SyncWrittenFields) > 0, '', `To`),
    LastUpdated = LastUpdated
WHERE SyncWrittenFields IS NOT NULL AND SyncWrittenFields <> '';

DROP TABLE IF EXISTS MailboxMessages;
DROP TABLE IF EXISTS MailboxSyncStates;
ALTER TABLE IncomingMails DROP FOREIGN KEY IF EXISTS IncomingMails_Case_fk;
ALTER TABLE IncomingMails
    DROP KEY IF EXISTS idx_incoming_mails_thread,
    DROP KEY IF EXISTS idx_incoming_mails_date,
    DROP KEY IF EXISTS idx_incoming_mails_case,
    DROP COLUMN IF EXISTS Cc,
    DROP COLUMN IF EXISTS RecipientAddresses,
    DROP COLUMN IF EXISTS InReplyTo,
    DROP COLUMN IF EXISTS ReferencesHeader,
    DROP COLUMN IF EXISTS ThreadKey,
    DROP COLUMN IF EXISTS Html,
    DROP COLUMN IF EXISTS Size,
    DROP COLUMN IF EXISTS Attachments,
    DROP COLUMN IF EXISTS CaseId,
    DROP COLUMN IF EXISTS ContentHash,
    DROP COLUMN IF EXISTS AgentRegisteredAt,
    DROP COLUMN IF EXISTS SyncStatus,
    DROP COLUMN IF EXISTS BodyTruncated,
    DROP COLUMN IF EXISTS SyncWrittenFields;
ALTER TABLE Letters
    MODIFY COLUMN IncomingMailId int(11) DEFAULT NULL COMMENT 'Koperta pisma przychodzacego: mail, z ktorego pismo zarejestrowano. NULL przy pismach wychodzacych i przy pismach wprowadzonych recznie.';
