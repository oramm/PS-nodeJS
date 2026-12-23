-- 006_planning_reviews.sql
-- Omowienie umow na planowaniu, osobno dla kazdego tygodnia. Zastepuje ScrumboardContractStatuses,
-- ktora po "Resetuj omowienie" nie pamietala, kiedy umowe omawiano. Stara tabela zostaje do osobnego usuniecia
-- (2026-12-23 na produkcji: 0 zaznaczonych, nie ma czego przenosic).

CREATE TABLE IF NOT EXISTS PlanningReviews (
    ContractId INT NOT NULL,
    MeetingDay DATE NOT NULL COMMENT 'poniedzialek tygodnia planowania',
    State ENUM('discussed', 'later') NULL DEFAULT NULL COMMENT 'NULL = do omowienia',
    Note VARCHAR(255) NULL DEFAULT NULL COMMENT 'powod odlozenia',
    DiscussedOn DATE NULL DEFAULT NULL COMMENT 'zostaje po wyzerowaniu omowien',
    PersonId INT NULL DEFAULT NULL,
    UpdatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (ContractId, MeetingDay),
    INDEX idx_planningreviews_day (MeetingDay),
    CONSTRAINT fk_planningreviews_contract FOREIGN KEY (ContractId)
        REFERENCES Contracts (Id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_planningreviews_person FOREIGN KEY (PersonId)
        REFERENCES Persons (Id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
