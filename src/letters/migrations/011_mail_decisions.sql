-- Nie łączymy wiadomości. Wyłącznie jednoznaczne odtworzenie klucza z zachowanego UID.
ALTER TABLE IncomingMails ADD COLUMN IF NOT EXISTS CaseManuallySet TINYINT(1) NOT NULL DEFAULT 0;

UPDATE IncomingMails target
JOIN (
    SELECT im.Id, MIN(src.MessageId) AS originalId
    FROM IncomingMails im
    JOIN MailboxMessages mm ON mm.IncomingMailId=im.Id
    JOIN IncomingMails src ON BINARY im.MessageId = BINARY CONCAT('<',
        SHA1(CONCAT_WS('|',src.MessageId,mm.MailboxId,mm.Folder,mm.UidValidity,mm.Uid)), '@ps.collision>')
    WHERE im.OriginalMessageId IS NULL AND im.MessageId LIKE '%@ps.collision>'
        AND src.MessageId NOT LIKE '%@ps.collision>'
    GROUP BY im.Id HAVING COUNT(DISTINCT BINARY src.MessageId)=1
) resolved ON resolved.Id=target.Id
SET target.OriginalMessageId=resolved.originalId WHERE target.OriginalMessageId IS NULL;
