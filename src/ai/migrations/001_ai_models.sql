-- Wybór modelu dla każdej czynności AI i jego koszt (ekran „Modele AI”). Brak wiersza = pierwszy model z listy w kodzie.
CREATE TABLE IF NOT EXISTS AiTaskSettings (
    Task varchar(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    Model varchar(60) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    ChangedBy int(11) DEFAULT NULL,
    ChangedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Task),
    CONSTRAINT fk_ai_task_settings_person FOREIGN KEY (ChangedBy) REFERENCES Persons (Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS AiUsage (
    Id bigint NOT NULL AUTO_INCREMENT,
    Task varchar(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    Model varchar(60) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    PersonId int(11) DEFAULT NULL,
    CostUsd decimal(12,8) NOT NULL,
    CreatedAt datetime NOT NULL DEFAULT current_timestamp(),
    PRIMARY KEY (Id),
    KEY idx_ai_usage_created (CreatedAt),
    CONSTRAINT fk_ai_usage_person FOREIGN KEY (PersonId) REFERENCES Persons (Id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
