-- POCZTA_PROJEKTU-1 (runda 3): zmiana adresu konczy sie na przelaczeniu (krok SWITCHED, stare konto zostaje);
-- usuniecie starego konta to osobna czynnosc ze wlasnym stanem. Wybor "kontrakt bez skrzynki" znika razem z kontraktem.
ALTER TABLE MailboxAddressChanges
    ADD COLUMN CleanupStatus VARCHAR(20) NULL,
    ADD COLUMN CleanupDetail VARCHAR(1000) NULL,
    ADD COLUMN CleanupRequestedByPersonId INT(11) NULL;

ALTER TABLE ContractMailboxOptOuts
    DROP FOREIGN KEY fk_contract_mailbox_opt_outs_contract,
    ADD CONSTRAINT fk_contract_mailbox_opt_outs_contract_cascade FOREIGN KEY (ContractId) REFERENCES Contracts(Id) ON DELETE CASCADE;
