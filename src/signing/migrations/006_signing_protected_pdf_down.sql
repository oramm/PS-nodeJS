-- Cofnięcie usuwa zapis źródłowych SHA-256 i przyczyn pominięcia.
ALTER TABLE DocumentSignatures DROP COLUMN IF EXISTS SourceSha256;
ALTER TABLE SigningJobFiles DROP COLUMN IF EXISTS SourceSha256, DROP COLUMN IF EXISTS SkipReason;
