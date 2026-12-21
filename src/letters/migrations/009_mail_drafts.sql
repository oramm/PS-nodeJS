-- Oryginalne klucze formalne zostają UNIQUE / RESTRICT. Kosz przechowuje tylko ich numery.
ALTER TABLE MailDispatches
    MODIFY COLUMN Kind enum('LETTER','REPLY','REPLY_ALL','FORWARD','NEW') NOT NULL,
    ADD COLUMN CaseId INT NULL,
    ADD COLUMN ContractId INT NULL,
    ADD COLUMN RegardingLetterId INT NULL,
    ADD COLUMN IsByAgent TINYINT NOT NULL DEFAULT 0,
    ADD COLUMN DeletedAt DATETIME(3) NULL,
    ADD COLUMN DeletedBy INT NULL,
    ADD COLUMN TrashLetterId INT NULL,
    ADD COLUMN TrashRepliesToLetterId INT NULL,
    ADD COLUMN TrashRegardingLetterId INT NULL,
    ADD INDEX idx_dispatch_trash (DeletedAt),
    ADD CONSTRAINT fk_dispatch_regarding FOREIGN KEY (RegardingLetterId) REFERENCES Letters(Id) ON DELETE SET NULL,
    ADD CONSTRAINT chk_dispatch_trash CHECK (DeletedAt IS NULL OR (State='DRAFT' AND LetterId IS NULL AND RepliesToLetterId IS NULL));

ALTER TABLE IncomingMails
    ADD COLUMN RegardingLetterId INT NULL,
    ADD CONSTRAINT fk_mail_regarding FOREIGN KEY (RegardingLetterId) REFERENCES Letters(Id) ON DELETE SET NULL;
