-- „Przejrzane” zdejmuje pozycję z „Do przejrzenia” wszystkim; pamiętamy, kto i kiedy.
ALTER TABLE IncomingMails
    ADD COLUMN IF NOT EXISTS ReviewedBy INT NULL,
    ADD COLUMN IF NOT EXISTS ReviewedAt DATETIME(3) NULL;
ALTER TABLE Letters
    ADD COLUMN IF NOT EXISTS ReviewedBy INT NULL,
    ADD COLUMN IF NOT EXISTS ReviewedAt DATETIME(3) NULL;
