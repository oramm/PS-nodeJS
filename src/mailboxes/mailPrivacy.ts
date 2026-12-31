import { canReadConfidential } from './mailboxAccessPolicy';
import type { UserData } from '../types/sessionTypes';

export type MailReader = Pick<UserData, 'systemRoleName'> | undefined;

// Argumenty SQL to wyłącznie aliasy i nazwy kolumn w kodzie repozytoriów.
export const privateMail = (m: string) =>
    `EXISTS (SELECT 1 FROM MailThreadPrivacy priv WHERE priv.ThreadKey=COALESCE(${m}.ThreadKey,${m}.MessageId) AND priv.Confidential=1)`;

export const privateMailId = (id: string) =>
    `EXISTS (SELECT 1 FROM IncomingMails pm WHERE pm.Id=${id} AND ${privateMail('pm')})`;

// Po przejęciu zlecenia rozstrzyga wątek próby, również przed nadejściem kopii.
// Źródło przekazania chronimy w szkicu, bo zawiera cytat i załączniki oryginału.
export const privateDispatch = (d: string) =>
    `((${d}.State='DRAFT' AND ${d}.Confidential=1)
      OR (${d}.SourceMailId IS NOT NULL AND (${d}.Kind<>'FORWARD' OR ${d}.State='DRAFT') AND ${privateMailId(d + '.SourceMailId')})
      OR (${d}.IncomingMailId IS NOT NULL AND ${privateMailId(d + '.IncomingMailId')})
      OR EXISTS (SELECT 1 FROM MailDispatchAttempts pa JOIN MailThreadPrivacy pp ON pp.ThreadKey=pa.ThreadKey
                 WHERE pa.DispatchId=${d}.Id AND pp.Confidential=1))`;

// Wystarczy jeden poufny mail niosący pismo. Mail, który pisma tylko dotyczy, nie zmienia jego poufności.
export const privateLetter = (l: string) =>
    `(EXISTS (SELECT 1 FROM Letters_Mails pl WHERE pl.LetterId=${l}.Id AND pl.Role='CARRIES' AND ${privateMailId('pl.IncomingMailId')})
      OR EXISTS (SELECT 1 FROM MailDispatches pd JOIN MailDispatchAttempts pa ON pa.DispatchId=pd.Id
                 JOIN MailThreadPrivacy pp ON pp.ThreadKey=pa.ThreadKey
                 WHERE pd.LetterId=${l}.Id AND pp.Confidential=1))`;

export const visible = (reader: MailReader, confidential: string) =>
    canReadConfidential(reader?.systemRoleName) ? '1' : `NOT (${confidential})`;

// Pole może zawierać opis i kilka numerów. Chronimy całą wartość, również po zmianach
// wielkości liter, odstępów i separatorów. DISTINCT materializuje zbiór raz na zapytanie.
export function letterReference(user: MailReader, field: string) {
    if (canReadConfidential(user?.systemRoleName)) return field;
    const norm = (column: string) => `REGEXP_REPLACE(LOWER(${column}), '[^[:alnum:]]', '')`;
    return `IF(${field}<>'' AND EXISTS (
        SELECT 1 FROM (SELECT DISTINCT ${norm('secret.Number')} AS num
            FROM Letters secret WHERE secret.Number<>'' AND ${privateLetter('secret')}) hiddenNumbers
        WHERE LOCATE(hiddenNumbers.num, ${norm(field)}) > 0
    ), NULL, ${field})`;
}
