-- Kotwicą decyzji jest wiadomość. Po scaleniu odczyt używa jej aktualnego ThreadKey.
CREATE TABLE MailContractAssignments (
    Id bigint AUTO_INCREMENT PRIMARY KEY,
    MailboxId int NOT NULL,
    MailId int NOT NULL,
    ContractId int NOT NULL,
    ChangedBy int NOT NULL,
    ChangedAt datetime(3) NOT NULL,
    INDEX idx_assignment_mail (MailboxId, MailId, Id)
) ENGINE=InnoDB;

CREATE TABLE MailPersonReads (
    PersonId int NOT NULL,
    MailboxId int NOT NULL,
    MailId int NOT NULL,
    ReadAt datetime(3) NOT NULL,
    PRIMARY KEY (PersonId, MailboxId, MailId)
) ENGINE=InnoDB;

CREATE TABLE MailPersonVisits (
    PersonId int NOT NULL,
    MailboxId int NOT NULL,
    SeenLocation bigint NOT NULL DEFAULT 0,
    NotifiedLocation bigint NOT NULL DEFAULT 0,
    NotifiedAt datetime(3),
    PRIMARY KEY (PersonId, MailboxId)
) ENGINE=InnoDB;

CREATE TABLE MailDispatchUploads (
    DispatchId int NOT NULL,
    UploadId varchar(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    ChunkNumber int NOT NULL,
    Content mediumblob NOT NULL,
    PRIMARY KEY (DispatchId, UploadId, ChunkNumber),
    FOREIGN KEY (DispatchId) REFERENCES MailDispatches(Id) ON DELETE CASCADE
) ENGINE=InnoDB;
