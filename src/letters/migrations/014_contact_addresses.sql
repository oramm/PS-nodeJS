-- Decyzje ludzi o adresach z maili: dodatkowy adres osoby z kontaktów albo (PersonId puste) „nie podpowiadaj”.
CREATE TABLE IF NOT EXISTS ContactAddresses (
    Address varchar(255) NOT NULL,
    PersonId int(11) DEFAULT NULL,
    CreatedBy int(11) DEFAULT NULL,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Address),
    CONSTRAINT fk_contact_addresses_person FOREIGN KEY (PersonId) REFERENCES Persons (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
