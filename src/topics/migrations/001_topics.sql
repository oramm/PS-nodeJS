-- Sprawy projektów (SPRAWY_PS-1). Na ekranie "sprawa", w kodzie Topic (Case to formalna sprawa PS).
CREATE TABLE IF NOT EXISTS Topics (
    Id int(11) NOT NULL AUTO_INCREMENT,
    ContractId int(11) NOT NULL,
    Title varchar(200) NOT NULL,
    Summary varchar(1000) DEFAULT NULL,
    LeadPersonId int(11) DEFAULT NULL,
    NoteKey varchar(100) DEFAULT NULL,
    NoteInfo varchar(300) DEFAULT NULL,
    CheckedAt date DEFAULT NULL,
    ClosedAt datetime DEFAULT NULL,
    ClosedBasis varchar(500) DEFAULT NULL,
    Version int(11) NOT NULL DEFAULT 1,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    UpdatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_topics_note_key (NoteKey),
    KEY idx_topics_contract (ContractId),
    KEY idx_topics_lead (LeadPersonId),
    CONSTRAINT fk_topics_contract FOREIGN KEY (ContractId) REFERENCES Contracts (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topics_lead FOREIGN KEY (LeadPersonId) REFERENCES Persons (Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;

CREATE TABLE IF NOT EXISTS Topics_Cases (
    TopicId int(11) NOT NULL,
    CaseId int(11) NOT NULL,
    PRIMARY KEY (TopicId, CaseId),
    KEY idx_topics_cases_case (CaseId),
    CONSTRAINT fk_topics_cases_topic FOREIGN KEY (TopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topics_cases_case FOREIGN KEY (CaseId) REFERENCES Cases (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;

CREATE TABLE IF NOT EXISTS Topics_Letters (
    TopicId int(11) NOT NULL,
    LetterId int(11) NOT NULL,
    PRIMARY KEY (TopicId, LetterId),
    KEY idx_topics_letters_letter (LetterId),
    CONSTRAINT fk_topics_letters_topic FOREIGN KEY (TopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topics_letters_letter FOREIGN KEY (LetterId) REFERENCES Letters (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;

CREATE TABLE IF NOT EXISTS TopicRelations (
    FromTopicId int(11) NOT NULL,
    ToTopicId int(11) NOT NULL,
    Kind varchar(30) NOT NULL,
    PRIMARY KEY (FromTopicId, ToTopicId, Kind),
    KEY idx_topic_relations_to (ToTopicId),
    CONSTRAINT fk_topic_relations_from FOREIGN KEY (FromTopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topic_relations_to FOREIGN KEY (ToTopicId) REFERENCES Topics (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;

CREATE TABLE IF NOT EXISTS TopicSteps (
    Id int(11) NOT NULL AUTO_INCREMENT,
    ContractId int(11) NOT NULL,
    TopicId int(11) DEFAULT NULL,
    Action varchar(500) NOT NULL,
    PersonId int(11) DEFAULT NULL,
    EntityId int(11) DEFAULT NULL,
    PartyName varchar(150) DEFAULT NULL,
    DueDate date DEFAULT NULL,
    ConditionText varchar(300) DEFAULT NULL,
    DueKind enum('umowny','zadany','ustalony','deklarowany') DEFAULT NULL,
    SourceText varchar(300) DEFAULT NULL,
    SourceLetterId int(11) DEFAULT NULL,
    Status enum('OPEN','DONE','VOID') NOT NULL DEFAULT 'OPEN',
    DoneAt date DEFAULT NULL,
    Outcome varchar(500) DEFAULT NULL,
    Evidence varchar(500) DEFAULT NULL,
    RemindedAt date DEFAULT NULL,
    -- skrót (temat, pismo, wykonawca, treść) otwartego kroku z pisma; NULL = nie pilnujemy powtórki
    DedupKey char(64) DEFAULT NULL,
    Version int(11) NOT NULL DEFAULT 1,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    UpdatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_topic_steps_dedup (DedupKey),
    KEY idx_topic_steps_contract_status (ContractId, Status),
    KEY idx_topic_steps_topic (TopicId),
    KEY idx_topic_steps_person (PersonId),
    KEY idx_topic_steps_entity (EntityId),
    KEY idx_topic_steps_letter (SourceLetterId),
    CONSTRAINT chk_topic_steps_performer CHECK ((PersonId IS NOT NULL) + (EntityId IS NOT NULL) + (PartyName IS NOT NULL) = 1),
    CONSTRAINT fk_topic_steps_contract FOREIGN KEY (ContractId) REFERENCES Contracts (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topic_steps_topic FOREIGN KEY (TopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topic_steps_person FOREIGN KEY (PersonId) REFERENCES Persons (Id),
    CONSTRAINT fk_topic_steps_entity FOREIGN KEY (EntityId) REFERENCES Entities (Id),
    CONSTRAINT fk_topic_steps_letter FOREIGN KEY (SourceLetterId) REFERENCES Letters (Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;

-- Tylko dopisywanie. Para (PersonId, RequestId) daje ponowieniu pierwotny wynik (After).
CREATE TABLE IF NOT EXISTS TopicEvents (
    Id int(11) NOT NULL AUTO_INCREMENT,
    ContractId int(11) NOT NULL,
    TopicId int(11) DEFAULT NULL,
    StepId int(11) DEFAULT NULL,
    PersonId int(11) NOT NULL,
    IsByAgent tinyint(1) NOT NULL DEFAULT 0,
    Kind varchar(30) NOT NULL,
    `Before` longtext DEFAULT NULL,
    `After` longtext NOT NULL,
    RequestId varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    RequestHash char(64) DEFAULT NULL,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    UNIQUE KEY uq_topic_events_request (PersonId, RequestId),
    KEY idx_topic_events_topic (TopicId),
    KEY idx_topic_events_contract (ContractId),
    CONSTRAINT fk_topic_events_contract FOREIGN KEY (ContractId) REFERENCES Contracts (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topic_events_person FOREIGN KEY (PersonId) REFERENCES Persons (Id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_polish_ci;
