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

export const privateLetter = (l: string) =>
    `((${l}.IncomingMailId IS NOT NULL AND ${privateMailId(l + '.IncomingMailId')})
      OR EXISTS (SELECT 1 FROM MailDispatches pd JOIN MailDispatchAttempts pa ON pa.DispatchId=pd.Id
                 JOIN MailThreadPrivacy pp ON pp.ThreadKey=pa.ThreadKey
                 WHERE pd.LetterId=${l}.Id AND pp.Confidential=1))`;

export const visible = (reader: MailReader, confidential: string) =>
    canReadConfidential(reader?.systemRoleName) ? '1' : `NOT (${confidential})`;
