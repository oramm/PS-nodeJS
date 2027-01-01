-- Stare pola są lustrem prowadzonym na bieżąco. Wracamy do nich; tracone są tylko drugie i kolejne powiązania.
UPDATE Letters l SET l.IncomingMailId = (
    SELECT k.IncomingMailId FROM Letters_Mails k WHERE k.LetterId = l.Id AND k.Role = 'CARRIES' ORDER BY k.Id LIMIT 1);
UPDATE IncomingMails m SET m.RegardingLetterId = (
    SELECT k.LetterId FROM Letters_Mails k WHERE k.IncomingMailId = m.Id AND k.Role = 'ABOUT' ORDER BY k.Id LIMIT 1);
DROP TABLE IF EXISTS Letters_Mails;
