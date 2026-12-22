-- Ulubione projekty osoby: skróty na ekranie „Pisma”. Nie nadają żadnych uprawnień.
-- Uruchomić przed wydaniem serwera. Dodaje tabelę, nie zmienia istniejących danych.
-- Kolacja utf8_polish_ci musi być zgodna z Projects.OurId, inaczej FK się nie utworzy.
CREATE TABLE IF NOT EXISTS PersonFavoriteProjects (
    Id INT AUTO_INCREMENT PRIMARY KEY,
    PersonId INT NOT NULL,
    ProjectOurId VARCHAR(20) CHARACTER SET utf8 COLLATE utf8_polish_ci NOT NULL,
    CreatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY UQ_PersonFavoriteProjects_Person_Project (PersonId, ProjectOurId),
    KEY IX_PersonFavoriteProjects_ProjectOurId (ProjectOurId),
    CONSTRAINT FK_PersonFavoriteProjects_Person FOREIGN KEY (PersonId)
        REFERENCES Persons(Id) ON DELETE CASCADE,
    CONSTRAINT FK_PersonFavoriteProjects_Project FOREIGN KEY (ProjectOurId)
        REFERENCES Projects(OurId) ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_polish_ci;
