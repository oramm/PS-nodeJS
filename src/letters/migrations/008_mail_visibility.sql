ALTER TABLE IncomingMails
    ADD COLUMN IsHidden TINYINT NOT NULL DEFAULT 0,
    ADD COLUMN HiddenBy INT NULL,
    ADD COLUMN HiddenAt DATETIME(3) NULL,
    ADD COLUMN RestoredBy INT NULL,
    ADD COLUMN RestoredAt DATETIME(3) NULL;

CREATE INDEX idx_dispatch_author_state_box ON MailDispatches (CreatedBy, State, MailboxId);
