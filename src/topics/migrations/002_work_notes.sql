-- Notatki robocze zespołu ENVI (KONTRAKT-3). Notatka wisi w jednym miejscu: projekcie, umowie albo sprawie;
-- projekt i umowę notatki ze sprawy wyliczamy, więc przeniesienie umowy nie zostawia notatki w starym projekcie.
CREATE TABLE IF NOT EXISTS WorkNotes (
    Id int(11) NOT NULL AUTO_INCREMENT,
    ProjectId int(11) DEFAULT NULL,
    ContractId int(11) DEFAULT NULL,
    TopicId int(11) DEFAULT NULL,
    PersonId int(11) NOT NULL,
    IsByAgent tinyint(1) NOT NULL DEFAULT 0,
    Body text NOT NULL,
    -- PENDING = czeka na uporządkowanie, TIDIED = uporządkowana, KEPT = zostaje tekst autora
    TidyState enum('PENDING','TIDIED','KEPT') NOT NULL DEFAULT 'PENDING',
    Version int(11) NOT NULL DEFAULT 1,
    RequestId varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    RequestHash char(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    UpdatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_work_notes_request (PersonId, RequestId),
    KEY idx_work_notes_project (ProjectId),
    KEY idx_work_notes_contract (ContractId),
    KEY idx_work_notes_topic (TopicId),
    KEY idx_work_notes_tidy (TidyState, CreatedAt),
    CONSTRAINT chk_work_notes_place CHECK ((ProjectId IS NOT NULL) + (ContractId IS NOT NULL) + (TopicId IS NOT NULL) = 1),
    CONSTRAINT fk_work_notes_project FOREIGN KEY (ProjectId) REFERENCES Projects (Id) ON DELETE CASCADE,
    CONSTRAINT fk_work_notes_contract FOREIGN KEY (ContractId) REFERENCES Contracts (Id) ON DELETE CASCADE,
    CONSTRAINT fk_work_notes_topic FOREIGN KEY (TopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_work_notes_person FOREIGN KEY (PersonId) REFERENCES Persons (Id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Zdjęcia w bazie, nie na Dysku: część folderów kontraktów widzi klient, a usunięcie notatki ma usuwać zdjęcie naprawdę.
CREATE TABLE IF NOT EXISTS WorkNotePhotos (
    Id int(11) NOT NULL AUTO_INCREMENT,
    NoteId int(11) NOT NULL,
    Data mediumblob NOT NULL,
    PRIMARY KEY (Id),
    KEY idx_work_note_photos_note (NoteId),
    CONSTRAINT fk_work_note_photos_note FOREIGN KEY (NoteId) REFERENCES WorkNotes (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
