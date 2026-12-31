-- Notatka wysłana przez inspektora z telefonu (FIDman). Zapisane na stałe, bo rola może potem zniknąć, a notatka zostaje.
ALTER TABLE WorkNotes ADD COLUMN IF NOT EXISTS FromInspector tinyint(1) NOT NULL DEFAULT 0 AFTER IsByAgent;
