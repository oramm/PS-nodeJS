-- POCZTA_PROJEKTU-1: historia zmian adresu skrzynki. Skrzynka zachowuje Id i Code (od kodu zalezy haslo),
-- zmienia sie tylko Address; poprzednie adresy zostaja tu i pozostaja zarezerwowane (to przekierowania na serwerze poczty).
-- IN_PROGRESS = operacja trwa albo zostala przerwana (wznawia ja ponowienie), UNCLEAR = do wyjasnienia (nic nie skasowano po niezgodnosci).
CREATE TABLE IF NOT EXISTS MailboxAddressChanges (
    Id INT(11) NOT NULL AUTO_INCREMENT,
    MailboxId INT(11) NOT NULL,
    OldAddress VARCHAR(254) NOT NULL,
    NewAddress VARCHAR(254) NOT NULL,
    StatusCode VARCHAR(20) NOT NULL DEFAULT 'IN_PROGRESS',
    Detail VARCHAR(1000) NULL,
    RequestedByPersonId INT(11) NULL,
    StartedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UpdatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FinishedAt DATETIME NULL,
    PRIMARY KEY (Id),
    KEY idx_mailbox_address_changes_mailbox (MailboxId),
    KEY idx_mailbox_address_changes_old (OldAddress),
    KEY idx_mailbox_address_changes_new (NewAddress),
    CONSTRAINT fk_mailbox_address_changes_mailbox FOREIGN KEY (MailboxId) REFERENCES Mailboxes(Id),
    CONSTRAINT fk_mailbox_address_changes_person FOREIGN KEY (RequestedByPersonId) REFERENCES Persons(Id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
