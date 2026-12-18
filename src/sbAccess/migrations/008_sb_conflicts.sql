-- Only explicitly escalated excerpts. Keep a tombstone to reject replays after acknowledgement.
CREATE TABLE IF NOT EXISTS SbConflicts (
    Id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    PersonId INT(11) NOT NULL,
    DeviceHash CHAR(64) NOT NULL,
    Items MEDIUMTEXT NULL,
    Choices TEXT NULL,
    CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    DecidedAt DATETIME NULL,
    DecidedBy INT(11) NULL,
    ClosedAt DATETIME NULL,
    KEY idx_sbconflicts_open (ClosedAt, CreatedAt),
    CONSTRAINT fk_sbconflicts_owner FOREIGN KEY (PersonId) REFERENCES Persons(Id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_sbconflicts_admin FOREIGN KEY (DecidedBy) REFERENCES Persons(Id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
