-- Tylko referencja. Przed cofnięciem zachowaj dane i rozstrzygnij wszystkie NEW i kosz.
ALTER TABLE IncomingMails DROP FOREIGN KEY fk_mail_regarding, DROP COLUMN RegardingLetterId;
ALTER TABLE MailDispatches
    DROP FOREIGN KEY fk_dispatch_regarding,
    DROP CONSTRAINT chk_dispatch_trash,
    DROP INDEX idx_dispatch_trash,
    DROP COLUMN CaseId, DROP COLUMN ContractId, DROP COLUMN RegardingLetterId,
    DROP COLUMN IsByAgent, DROP COLUMN DeletedAt, DROP COLUMN DeletedBy,
    DROP COLUMN TrashLetterId, DROP COLUMN TrashRepliesToLetterId, DROP COLUMN TrashRegardingLetterId,
    MODIFY COLUMN Kind enum('LETTER','REPLY','REPLY_ALL','FORWARD') NOT NULL;
