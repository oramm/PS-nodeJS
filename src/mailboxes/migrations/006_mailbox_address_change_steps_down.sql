ALTER TABLE MailboxAddressChanges
    DROP INDEX uq_mailbox_address_changes_new,
    ADD KEY idx_mailbox_address_changes_new (NewAddress),
    DROP COLUMN CopyState,
    DROP COLUMN PasswordVersion,
    DROP COLUMN Step;
