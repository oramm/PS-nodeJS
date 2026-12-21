ALTER TABLE IncomingMails
    ADD COLUMN IsHidden TINYINT NOT NULL DEFAULT 0,
    ADD COLUMN HiddenBy INT NULL,
    ADD COLUMN HiddenAt DATETIME(3) NULL,
    ADD COLUMN RestoredBy INT NULL,
    ADD COLUMN RestoredAt DATETIME(3) NULL;

ALTER TABLE MailDispatchAttempts
    ADD COLUMN IncomingMailId INT NULL,
    ADD INDEX idx_attempt_incoming_mail (IncomingMailId);

UPDATE MailDispatchAttempts a JOIN MailDispatches d ON d.Id=a.DispatchId AND d.Attempt=a.Attempt
    SET a.IncomingMailId=d.IncomingMailId
    WHERE d.IncomingMailId IS NOT NULL AND d.CopyState='OK';

CREATE INDEX idx_dispatch_author_state_box ON MailDispatches (CreatedBy, State, MailboxId);
