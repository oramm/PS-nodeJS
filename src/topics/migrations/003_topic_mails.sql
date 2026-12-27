-- Mail przypisany do sprawy z tablicy (KONTRAKT-5); odpowiednik Topics_Letters.
CREATE TABLE IF NOT EXISTS Topics_Mails (
    TopicId int(11) NOT NULL,
    IncomingMailId int(11) NOT NULL,
    PRIMARY KEY (TopicId, IncomingMailId),
    KEY idx_topics_mails_mail (IncomingMailId),
    CONSTRAINT fk_topics_mails_topic FOREIGN KEY (TopicId) REFERENCES Topics (Id) ON DELETE CASCADE,
    CONSTRAINT fk_topics_mails_mail FOREIGN KEY (IncomingMailId) REFERENCES IncomingMails (Id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
