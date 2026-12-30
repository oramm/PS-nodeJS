-- NULL w IncomingMails.ThreadKey oznacza MessageId. Zachowujemy także decyzję o zdjęciu.
CREATE TABLE MailThreadPrivacy (
    ThreadKey varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    Confidential tinyint(1) NOT NULL,
    ChangedBy int NOT NULL,
    ChangedAt datetime(3) NOT NULL
) ENGINE=InnoDB;

ALTER TABLE MailDispatches
    ADD COLUMN Confidential tinyint(1) NOT NULL DEFAULT 0,
    ADD COLUMN PrivacyChangedBy int NULL,
    ADD COLUMN PrivacyChangedAt datetime(3) NULL;

-- Rezerwacja identyfikatora w transakcji przejęcia, zanim serwer SMTP może dostać wiadomość.
ALTER TABLE MailDispatchAttempts
    ADD COLUMN ThreadKey varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD INDEX idx_attempt_thread (ThreadKey);

UPDATE MailDispatchAttempts a JOIN MailDispatches d ON d.Id=a.DispatchId
LEFT JOIN IncomingMails m ON m.MessageId=a.MessageId
LEFT JOIN IncomingMails s ON s.Id=d.SourceMailId AND d.Kind IN ('REPLY','REPLY_ALL')
SET a.ThreadKey=COALESCE(m.ThreadKey,m.MessageId,s.ThreadKey,s.MessageId,a.MessageId)
WHERE a.MessageId IS NOT NULL AND a.ThreadKey IS NULL;
