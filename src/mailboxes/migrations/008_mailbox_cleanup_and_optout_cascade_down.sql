ALTER TABLE ContractMailboxOptOuts
    DROP FOREIGN KEY fk_contract_mailbox_opt_outs_contract_cascade,
    ADD CONSTRAINT fk_contract_mailbox_opt_outs_contract FOREIGN KEY (ContractId) REFERENCES Contracts(Id);
ALTER TABLE MailboxAddressChanges
    DROP COLUMN CleanupRequestedByPersonId,
    DROP COLUMN CleanupDetail,
    DROP COLUMN CleanupStatus;
