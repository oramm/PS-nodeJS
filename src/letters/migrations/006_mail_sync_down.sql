-- Cofniecie 006. Stratne: znaki 4-bajtowe (emoji) w IncomingMails zamieniaja sie na '?', tresci synchronizacji znikaja.
DROP TABLE IF EXISTS MailboxMessages;
DROP TABLE IF EXISTS MailboxSyncStates;
ALTER TABLE IncomingMails DROP FOREIGN KEY IF EXISTS IncomingMails_Case_fk;
ALTER TABLE IncomingMails
    DROP KEY IF EXISTS idx_incoming_mails_thread,
    DROP KEY IF EXISTS idx_incoming_mails_date,
    DROP KEY IF EXISTS idx_incoming_mails_case,
    DROP COLUMN IF EXISTS Cc,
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
    DROP COLUMN IF EXISTS BodyTruncated;
ALTER TABLE IncomingMails MODIFY COLUMN `To` varchar(500) NOT NULL;
ALTER TABLE IncomingMails CONVERT TO CHARACTER SET utf8mb3 COLLATE utf8mb3_polish_ci;
