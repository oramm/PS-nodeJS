-- Przed cofnięciem zachowaj decyzje i wyłącz dostęp osób spoza ENVI.
ALTER TABLE MailDispatchAttempts DROP INDEX idx_attempt_thread, DROP COLUMN ThreadKey;
ALTER TABLE MailDispatches DROP COLUMN Confidential, DROP COLUMN PrivacyChangedBy, DROP COLUMN PrivacyChangedAt;
DROP TABLE MailThreadPrivacy;
