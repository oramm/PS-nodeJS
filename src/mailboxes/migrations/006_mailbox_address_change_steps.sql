-- POCZTA_PROJEKTU-1 (runda 2): trwale zapisane kroki zmiany adresu, wersja hasla ze startu i stan kopii (UIDVALIDITY).
-- NewAddress unikalny: rezerwacja adresu docelowego jest atomowa (dwa zlecenia na ten sam adres = jeden ER_DUP_ENTRY).
ALTER TABLE MailboxAddressChanges
    ADD COLUMN Step VARCHAR(20) NOT NULL DEFAULT 'REQUESTED' AFTER StatusCode,
    ADD COLUMN PasswordVersion INT NULL,
    ADD COLUMN CopyState TEXT NULL,
    DROP INDEX idx_mailbox_address_changes_new,
    ADD UNIQUE KEY uq_mailbox_address_changes_new (NewAddress);
