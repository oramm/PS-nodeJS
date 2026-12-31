-- Powiązania pism z mailami, wiele do wielu. Zapisuje i rozumie je src/letters/letterMails.ts.
CREATE TABLE IF NOT EXISTS Letters_Mails (
    Id bigint NOT NULL AUTO_INCREMENT PRIMARY KEY,
    LetterId int(11) NOT NULL,
    IncomingMailId int(11) NOT NULL,
    Role enum('CARRIES','ABOUT') NOT NULL COMMENT 'CARRIES = mail niesie pismo (pierwszy jest jego kopertą), ABOUT = mail dotyczy pisma',
    CreatedBy int(11) NULL COMMENT 'NULL = przeniesione ze starych pól albo zapisane przez system',
    CreatedAt datetime(3) NOT NULL DEFAULT current_timestamp(3),
    UNIQUE KEY uq_letter_mail (LetterId, IncomingMailId),
    KEY idx_letter_mail_mail (IncomingMailId, Role),
    CONSTRAINT Letters_Mails_Letter_fk FOREIGN KEY (LetterId) REFERENCES Letters (Id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT Letters_Mails_Mail_fk FOREIGN KEY (IncomingMailId) REFERENCES IncomingMails (Id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci; -- jak IncomingMails: lista łączy obie tabele w jednym UNION

-- Oba INSERT IGNORE wolno powtórzyć po wydaniu: dopiszą to, co poprzednia wersja serwera zapisała między migracją a startem nowej.
INSERT IGNORE INTO Letters_Mails (LetterId, IncomingMailId, Role)
SELECT Id, IncomingMailId, 'CARRIES' FROM Letters WHERE IncomingMailId IS NOT NULL ORDER BY Id;

INSERT IGNORE INTO Letters_Mails (LetterId, IncomingMailId, Role)
SELECT RegardingLetterId, Id, 'ABOUT' FROM IncomingMails WHERE RegardingLetterId IS NOT NULL ORDER BY Id;
