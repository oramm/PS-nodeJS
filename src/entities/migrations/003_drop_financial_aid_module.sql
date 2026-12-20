-- =====================================================
-- Migracja 003: usunięcie tabel modułu dofinansowań
-- Pack DOF-USUN, etap DOF-6:
--   20_projects/Aplikacje/PS.APP.01/plans/2026-12-20-usun-modul-dofinansowan-plan.md
-- =====================================================
--
-- Kod modułu zszedł z PS w v749 (3e10be7); programy, działania, nabory i potrzeby
-- prowadzi radar szans w FIN. Usunięcie zatwierdził właściciel 20.12.2026.
-- Kopia danych przed usunięciem: ~/.envi/release-backups/dof-usun-20261220/ na stanowisku
-- właściciela. Brak pliku down: odtworzenie tylko z tej kopii.
-- Kolejność według kluczy obcych: najpierw tabele zależne.

DROP TABLE IF EXISTS Needs_FocusAreas;
DROP TABLE IF EXISTS Needs;
DROP TABLE IF EXISTS ApplicationCalls;
DROP TABLE IF EXISTS FocusAreas;
DROP TABLE IF EXISTS FinancialAidProgrammes;
