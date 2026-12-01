-- Migracja: ZK-3 - zgoda na pokazanie telefonu w FIDmanie przy roli (kontraktowej i projektowej: jedna tabela Roles).
-- Data: 2026-12-01
-- Zakres: kolumna Roles.FidmanPhoneConsent. 1 = telefon komorkowy osoby (Persons.Cellphone) jedzie do FIDmana
--   w liscie "Zespol kontraktu" przy tej roli. 0 = telefon nie jedzie (stan zastany dla wszystkich wierszy).
--   Kopie roli projektowej na umowach projektu niosa te sama wartosc (zapis roli zmienia wszystkie kopie).
-- MariaDB 10.6 -> ADD COLUMN IF NOT EXISTS (wzorzec 007_add_person_accounts_fidman_enabled).

ALTER TABLE Roles
    ADD COLUMN IF NOT EXISTS FidmanPhoneConsent TINYINT(1) NOT NULL DEFAULT 0
        COMMENT 'ZK-3: 1 = telefon komorkowy osoby jest widoczny w FIDmanie na liscie Zespol kontraktu przy tej roli';
