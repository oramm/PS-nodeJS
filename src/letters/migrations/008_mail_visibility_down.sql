DROP INDEX idx_dispatch_author_state_box ON MailDispatches;
ALTER TABLE IncomingMails
    DROP COLUMN RestoredAt, DROP COLUMN RestoredBy,
    DROP COLUMN HiddenAt, DROP COLUMN HiddenBy, DROP COLUMN IsHidden;
