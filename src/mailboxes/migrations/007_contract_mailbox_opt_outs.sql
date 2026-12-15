-- POCZTA_PROJEKTU-1: swiadomy wybor "kontrakt bez wlasnej skrzynki" przy kontrakcie (dotad wybor znikal po zapisie umowy).
-- Bez kaskad: usuniecie kontraktu wymaga jawnego usuniecia wyboru.
CREATE TABLE IF NOT EXISTS ContractMailboxOptOuts (
    ContractId INT(11) NOT NULL,
    PersonId INT(11) NULL,
    CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (ContractId),
    CONSTRAINT fk_contract_mailbox_opt_outs_contract FOREIGN KEY (ContractId) REFERENCES Contracts(Id),
    CONSTRAINT fk_contract_mailbox_opt_outs_person FOREIGN KEY (PersonId) REFERENCES Persons(Id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
