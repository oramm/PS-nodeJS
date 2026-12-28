-- Każdy mail z zewnątrz sprawdzamy pod kątem książki kontaktów raz; wiersz mówi, co z niego powstało.
CREATE TABLE IF NOT EXISTS MailContactChecks (
    IncomingMailId int(11) NOT NULL,
    Address varchar(255) NOT NULL,
    PersonId int(11) DEFAULT NULL,
    EntityId int(11) DEFAULT NULL,
    PersonAdded tinyint(1) NOT NULL DEFAULT 0,
    Result varchar(500) NOT NULL,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (IncomingMailId),
    KEY idx_mail_contact_checks_address (Address),
    CONSTRAINT fk_mail_contact_checks_mail FOREIGN KEY (IncomingMailId) REFERENCES IncomingMails (Id) ON DELETE CASCADE,
    CONSTRAINT fk_mail_contact_checks_person FOREIGN KEY (PersonId) REFERENCES Persons (Id) ON DELETE SET NULL,
    CONSTRAINT fk_mail_contact_checks_entity FOREIGN KEY (EntityId) REFERENCES Entities (Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
