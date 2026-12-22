-- Independent of SbAccess: an active PS account can have EAG without any SB resources.
-- Append only. The latest revision for this account is the authoritative policy.
CREATE TABLE IF NOT EXISTS EagAccessEvents (
    AccountId INT NOT NULL,
    Revision INT NOT NULL,
    Mode ENUM('inherit','grant','deny') NOT NULL,
    Reason VARCHAR(500) NOT NULL,
    UpdatedBy INT NULL,
    UpdatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (AccountId, Revision),
    CONSTRAINT fk_eag_access_account FOREIGN KEY (AccountId) REFERENCES PersonAccounts(Id) ON DELETE CASCADE,
    CONSTRAINT fk_eag_access_actor FOREIGN KEY (UpdatedBy) REFERENCES Persons(Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
