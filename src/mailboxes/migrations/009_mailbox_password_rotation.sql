-- POCZTA_PROJEKTU-1 (runda 5): trwaly stan zmiany hasla skrzynki. NULL = brak rotacji; liczba = wersja hasla, ktora trzeba
-- dokonczyc na biezacym i wszystkich zachowanych starych kontach (hasla wynikaja z wersji, wiec ponowienie jest bezpieczne).
ALTER TABLE Mailboxes
    ADD COLUMN PasswordRotationTarget INT(11) NULL AFTER PasswordVersion;
