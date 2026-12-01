-- Najpierw wycofac kod czytajacy i zapisujacy Roles.FidmanPhoneConsent (RoleRepository, FidmanSync).
-- Utrata kolumny usuwa zgody ownerow na telefon: po ponownym dodaniu wszystkie role maja 0.
ALTER TABLE Roles DROP COLUMN IF EXISTS FidmanPhoneConsent;
