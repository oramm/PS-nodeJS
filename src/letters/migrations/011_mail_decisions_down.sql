-- Przed wycofaniem zabezpiecz decyzje ręczne. OriginalMessageId należy do 010.
ALTER TABLE IncomingMails DROP COLUMN IF EXISTS CaseManuallySet;
