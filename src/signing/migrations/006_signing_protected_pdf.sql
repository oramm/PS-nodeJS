-- Audyt osobnej kopii bez szyfrowania oraz przyczyny pominięcia przed PIN-em.
ALTER TABLE SigningJobFiles
    ADD COLUMN IF NOT EXISTS SourceSha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD COLUMN IF NOT EXISTS SkipReason VARCHAR(500) NULL;

ALTER TABLE DocumentSignatures
    ADD COLUMN IF NOT EXISTS SourceSha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
