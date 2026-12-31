import mysql from 'mysql2/promise';
import Setup from '../../setup/Setup';
import ToolsDb from '../../tools/ToolsDb';
import ContractOur from '../ContractOur';
import ContractOther from '../ContractOther';
import Entity from '../../entities/Entity';
import Project from '../../projects/Project';
import ProjectRepository from '../../projects/ProjectRepository';
import ContractEntityAssociationsHelper from '../ContractEntityAssociationsHelper';
import { isValidNipChecksum } from '../aqmSync/AqmSync';
import { SystemRoleName } from '../../types/sessionTypes';

/**
 * SYNC-P1 — PS ENVI -> FIDman sync.
 *
 * Second consumer of the WS10 outbox pattern (see ../aqmSync/AqmSync.ts). Mirrors
 * it verbatim where possible; deliberate simplifications are marked `// ponytail:`.
 *
 *  - Type filter: allowlist of ContractType ids (default [3,4]) via env
 *    FIDMAN_SYNC_CONTRACT_TYPE_IDS.
 *  - L8: the outbox row is written in the SAME transaction as the business write;
 *        the HTTP push is strictly post-commit and can NEVER roll back or throw
 *        out of the business path.
 *  - Target: FidmanSyncOutbox — a SEPARATE table from AqmSyncOutbox. Shared
 *        drainer *code*, not shared rows.
 *
 * FIDman ingest contract (already deployed):
 *   POST /api/ps-sync, Bearer fail-closed, body { kind, payload },
 *   response { created, updated, skipped:[{legacyEntityId, reason}] }.
 * FIDman owns dedup (by legacy_*_id then normalized NIP), defaults and no-clobber,
 * so we send PS legacy ids + source-owned fields only.
 */

const OUTBOX_TABLE = 'FidmanSyncOutbox';
const PUSH_PATH = '/api/ps-sync';
// Krótka próba blokady; zajętą dostawę ponowi drainer.
const FOLDERS_DELIVERY_LOCK_SECONDS = 5;
// Ogranicza także oczekiwanie na treść odpowiedzi FIDmana.
const DELIVERY_TIMEOUT_MS = 15_000;
// Limit prób drainera; ten sam próg rozstrzyga, czy umowa jest jeszcze „do dostarczenia".
const FIDMAN_OUTBOX_MAX_ATTEMPTS = 10;

/**
 * Rodzaje wpisów, które niosą numer wersji kompletu (= Id wpisu kolejki, nadawany przy dostawie)
 * i są szeregowane per umowa: nowszy wpis zastępuje starszy, starszy po nowszym nie jest dostarczany.
 * Dopisując rodzaj, dopisz jego powód STALE_* w fidmanSkipReasonLabel.
 */
const SET_VERSION_FIELD = {
    'contract.folders': 'folderSetVersion',
    'contract.personnel': 'personnelSetVersion',
} as const;
type SetKind = keyof typeof SET_VERSION_FIELD;
const isSetKind = (kind: string): kind is SetKind => kind in SET_VERSION_FIELD;

/** NIP podmiotu ENVI (ZK-T9): jedyna stała w module wysyłki; porównanie po cyfrach, bo w bazie jest z kreskami. */
const ENVI_TAX_NUMBER_DIGITS = '7471917575';
export const isEnviTaxNumber = (taxNumber: string | null | undefined): boolean =>
    (taxNumber ?? '').replace(/\D/g, '') === ENVI_TAX_NUMBER_DIGITS;

/** Rola inspektora w zespole Inżyniera; nazwy ról są wpisywane ręcznie, stąd dopasowanie po słowie. Koordynator inspektorów nim nie jest. */
const isInspectorRole = (group: string | null | undefined, name: string | null | undefined): boolean =>
    group === 'Inżynier' && /inspektor/i.test(name ?? '') && !/koordynator/i.test(name ?? '');

/** Limit pola `phone` listy personelu po stronie FIDmana (ZK-T10/T14). */
const FIDMAN_PERSONNEL_PHONE_MAX = 25;

type AnyContract = ContractOur | ContractOther;

export type FidmanKind =
    | 'contract.upsert'
    | 'entity.upsert'
    | 'project.upsert'
    | 'user.upsert'
    | 'contract.personnel'
    | 'contract.folders';

export type FidmanRole = 'EMPLOYER' | 'ENGINEER' | 'CONTRACTOR';

// Field names match the FIDman ingest wire schema (apps/api/src/ps-sync/validation.ts),
// NOT FIDman's internal DB columns. FIDman maps them to columns on its side.
export type FidmanEntityPayload = {
    legacyEntityId?: number;
    name?: string;
    /** PS TaxNumber sent as-is (even null); FIDman normalizes and decides NO_NIP. */
    taxNumber: string | null;
    www?: string;
    email?: string;
    phone?: string;
    address?: string;
    role?: FidmanRole;
};

export type FidmanProjectRef = {
    legacyProjectId?: number;
    /** PS OurId — natural key. */
    ourId?: string;
};

export type FidmanContractPayload = {
    legacyContractId?: number;
    /** PS Number. */
    number: string | null;
    name: string | null;
    startDate: string | null;
    endDate: string | null;
    /** SRM: null = FIDman nie założy umowy (NEEDS_DATA); patrz contractSettlementMethodForFidman. */
    settlementMethod: string | null;
    project?: FidmanProjectPayload;
    entities: FidmanEntityPayload[];
};

export type FidmanProjectPayload = FidmanProjectRef & {
    name?: string;
    comment?: string;
    gdFolderId: string | null;
    fundingAgreementNumber?: string;
    program?: string;
};

/**
 * GLO-P1 (D-GLO-4) — osoba z PS oznaczona jako „użytkownik FIDmana".
 *
 * Kształt jest kopią schematu zod po stronie FIDmana (apps/api/src/ps-sync/validation.ts,
 * `userPayloadSchema`), bo to on decyduje o 200 albo 400. `email` to SystemEmail, czyli
 * tożsamość logowania Google — nie adres kontaktowy.
 * Rola systemowa: '' oznacza jawny brak roli i powoduje wyczyszczenie poprzedniej w FIDmanie.
 */
export type FidmanUserPayload = {
    legacyPersonId: number;
    legacyEntityId: number;
    email: string;
    name: string;
    surname: string;
    phone?: string;
    systemRole: SystemRoleName | '';
    enabled: boolean;
    /** true = inspektor z własną firmą (konto bez firmy, umowy z listy `inspectors`), false = osoba z ENVI, brak = bez zmiany. */
    inspector?: boolean;
    /** EAG_FIN-5 / PE6: skrót osobistego klucza agenta SB; dokładany przy dostawie (withCurrentUserState), nie w kolejce. */
    sbAgentKeyHash?: string | null;
};

export type FidmanEnvelope =
    | { kind: 'contract.upsert'; payload: FidmanContractPayload }
    | { kind: 'entity.upsert'; payload: FidmanEntityPayload }
    | { kind: 'project.upsert'; payload: FidmanProjectPayload }
    | { kind: 'user.upsert'; payload: FidmanUserPayload }
    | { kind: 'contract.personnel'; payload: FidmanPersonnelPayload }
    | { kind: 'contract.folders'; payload: FidmanFoldersPayload };

export type FidmanFoldersPayload = {
    folderSetVersion: number;
    legacyContractId: number;
    contractFolderId: string | null;
    cases: { psCaseId: number; psCaseTypeId: number; folderId: string }[];
};

/** Pełna lista kamieni 50, włącznie z podsprawami i sprawami zamkniętymi. */
export async function buildContractFoldersPayload(
    contractId: number,
    conn: mysql.PoolConnection
): Promise<{ kind: 'contract.folders'; payload: Omit<FidmanFoldersPayload, 'folderSetVersion'> }> {
    const [contracts] = await conn.query(
        'SELECT GdFolderId FROM Contracts WHERE Id = ? FOR UPDATE', [contractId]
    );
    const contract = (contracts as any[])[0];
    if (!contract) throw new Error(`Nie znaleziono umowy ${contractId}.`);
    const [rows] = await conn.query(
        `SELECT c.Id, c.TypeId, c.GdFolderId
         FROM Cases c JOIN Milestones m ON m.Id = c.MilestoneId
         WHERE m.ContractId = ? AND m.TypeId = 50
         ORDER BY c.Id FOR UPDATE`, [contractId]
    );
    const cases: FidmanFoldersPayload['cases'] = [];
    for (const row of rows as any[]) {
        // Kolumna dopuszcza NULL, a FIDman odrzuciłby cały komplet z jednym psCaseTypeId bez wartości.
        if (row.TypeId == null) {
            console.warn(`[FidmanSync] Pominięto sprawę bez rodzaju: umowa ${contractId}, sprawa ${row.Id}.`);
            continue;
        }
        // Wzorzec driveFolderId z contractFoldersPayloadSchema po stronie FIDmana.
        if (!row.GdFolderId || !/^[A-Za-z0-9_-]{10,128}$/.test(row.GdFolderId)) {
            console.warn(`[FidmanSync] Pominięto sprawę bez poprawnego folderu: umowa ${contractId}, sprawa ${row.Id}.`);
            continue;
        }
        cases.push({ psCaseId: row.Id, psCaseTypeId: row.TypeId, folderId: row.GdFolderId });
    }
    let contractFolderId = contract.GdFolderId || null;
    if (contractFolderId && !/^[A-Za-z0-9_-]{10,128}$/.test(contractFolderId)) {
        console.warn(`[FidmanSync] Pominięto niepoprawny folder umowy ${contractId}.`);
        contractFolderId = null;
    }
    return {
        kind: 'contract.folders',
        payload: { legacyContractId: contractId, contractFolderId, cases },
    };
}

/** Klucze posortowane, bo MariaDB zmienia kolejność kluczy JSON; służy tylko do porównania migawek. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/**
 * Jedyne porównanie "nie kolejkuj, gdy treść jak ostatnia" dla kompletów (foldery, lista osób): bierze NAJNOWSZY wpis
 * rodzaju i umowy bez filtra statusu - nowszy FAILED nie może być przeskoczony starszym SENT, bo dostawa i tak
 * dowiezie FAILED. Pomija tylko, gdy ten najnowszy jest PENDING/SENT i ma tę samą treść. Czyta z blokadą jak dotąd.
 */
async function latestSetRowHasSamePayload(
    kind: SetKind, contractId: number, payload: unknown, conn: mysql.PoolConnection
): Promise<boolean> {
    const [rows] = await conn.query(
        `SELECT Payload, Status FROM ${OUTBOX_TABLE}
         WHERE Kind = '${kind}' AND RefId = ?
         ORDER BY Id DESC LIMIT 1 FOR UPDATE`, [contractId]
    );
    const latest = (rows as any[])[0];
    return !!latest && ['PENDING', 'SENT'].includes(latest.Status) &&
        canonicalJson(parsePayload(latest.Payload)) === canonicalJson(payload);
}

/** Wywoływać w transakcji zapisu; force jest dla jednorazowego dopchnięcia. */
export async function enqueueFidmanFoldersPush(
    contractId: number,
    conn: mysql.PoolConnection,
    force = false
): Promise<number | null> {
    // Blokada umowy szereguje równoległe porównania i wpisy, także gdy kolejka jest pusta.
    const [contracts] = await conn.query(
        'SELECT TypeId, FidmanSyncEnabled FROM Contracts WHERE Id = ? FOR UPDATE', [contractId]
    );
    const contract = (contracts as any[])[0];
    if (!contract || !isFidmanSyncEligible({
        typeId: contract.TypeId, fidmanSyncEnabled: !!contract.FidmanSyncEnabled,
    })) return null;
    const envelope = await buildContractFoldersPayload(contractId, conn);
    if (!force) {
        if (await latestSetRowHasSamePayload('contract.folders', contractId, envelope.payload, conn)) return null;
    }
    const id = await enqueueRow(envelope, contractId, conn);
    await supersedeOlderSetRows('contract.folders', contractId, id, conn);
    return id;
}

/** Starsze, jeszcze niedostarczone wpisy tego samego rodzaju i umowy zastępuje nowszy. */
async function supersedeOlderSetRows(
    kind: SetKind, contractId: number, newId: number, conn: mysql.PoolConnection
): Promise<void> {
    // Rodzaj jest z zamkniętej listy SET_VERSION_FIELD, więc trafia do SQL jako literał (jak dotąd w folderach).
    await conn.execute(
        `UPDATE ${OUTBOX_TABLE}
         SET Status = 'SKIPPED', SkipReason = 'SUPERSEDED', LastError = NULL
         WHERE Kind = '${kind}' AND RefId = ? AND Id < ?
           AND Status IN ('PENDING', 'FAILED')`, [contractId, newId]
    );
}

/** Blokuje wszystkie umowy przed zapisem kamieni/spraw lub składaniem migawek. */
export async function lockFidmanFoldersContracts(
    contractIds: (number | undefined)[],
    conn: mysql.PoolConnection
): Promise<number[]> {
    const ids = [...new Set(contractIds)]
        .filter((id): id is number => id != null).sort((a, b) => a - b);
    for (const id of ids) {
        await conn.query('SELECT Id FROM Contracts WHERE Id = ? FOR UPDATE', [id]);
    }
    return ids;
}

/** Rozwiązuje i blokuje również starą umowę sprawy przed przeniesieniem/usunięciem. */
export async function findAndLockFidmanFoldersContractIds(
    milestoneIds: number[],
    conn: mysql.PoolConnection,
    caseId?: number,
    additionalContractIds: (number | undefined)[] = []
): Promise<number[]> {
    const ids = [...new Set(milestoneIds)].filter((id) => id != null);
    if (!ids.length && !caseId) return lockFidmanFoldersContracts(additionalContractIds, conn);
    const sql = (locking = false) => `SELECT DISTINCT m.ContractId FROM Milestones m
         WHERE ${ids.length ? `m.Id IN (${ids.map(() => '?').join(',')})` : '0'}
         ${caseId ? `OR m.Id = (SELECT MilestoneId FROM Cases WHERE Id = ?${locking ? ' FOR UPDATE' : ''})` : ''}
         ${locking ? 'FOR UPDATE' : ''}`;
    const params = [...ids, ...(caseId ? [caseId] : [])];
    const [rows] = await conn.query(sql(), params);
    const locked = await lockFidmanFoldersContracts([
        ...additionalContractIds, ...(rows as any[]).map((row) => row.ContractId),
    ], conn);
    // Blokujący odczyt także wewnątrz podzapytania widzi bieżącego właściciela przy REPEATABLE READ.
    const [current] = await conn.query(sql(true), params);
    const missing = (current as any[]).map((row) => row.ContractId)
        .filter((id) => id != null && !locked.includes(id));
    // Dobranie blokady poza kolejnością jest świadome: podwójny wyścig przeniesień jest skrajnie rzadki.
    return [...locked, ...await lockFidmanFoldersContracts(missing, conn)].sort((a, b) => a - b);
}

/** Umowy, których komplet zmieni kaskadowe usunięcie rodzaju. */
export async function findFidmanFoldersContractsForType(
    kind: 'case' | 'milestone', typeId: number
): Promise<number[]> {
    const rows = await ToolsDb.getQueryCallbackAsync(
        kind === 'case'
            ? `SELECT DISTINCT m.ContractId FROM Milestones m JOIN Cases c ON c.MilestoneId = m.Id
               WHERE m.TypeId = 50 AND c.TypeId = ? AND m.ContractId IS NOT NULL`
            : `SELECT DISTINCT m.ContractId FROM Milestones m
               WHERE m.TypeId = 50 AND m.TypeId = ? AND m.ContractId IS NOT NULL`,
        undefined, [typeId]
    ) as { ContractId: number }[];
    return rows.map((row) => row.ContractId);
}

export async function deliverFidmanFoldersAfterCommit(ids: number[]): Promise<void> {
    for (const id of ids) {
        await tryDeliverAfterCommit(id).catch((err) =>
            console.error('[FidmanSync] folder delivery error:', err)
        );
    }
}

/** Bez conn zapis użytkownika jest już zatwierdzony: błąd synchronizacji tylko logujemy. */
export async function enqueueFidmanFoldersForContracts(
    contractIds: (number | undefined)[],
    conn?: mysql.PoolConnection,
    force = false
): Promise<number[]> {
    const contracts = [...new Set(contractIds)]
        .filter((id): id is number => id != null).sort((a, b) => a - b);
    if (!contracts.length) return [];
    if (!conn) {
        try {
            const ids = await ToolsDb.transaction<number[]>(async (connection) =>
                enqueueFidmanFoldersForContracts(contracts, connection, force)
            );
            void deliverFidmanFoldersAfterCommit(ids).catch((err) =>
                console.error('[FidmanSync] folder delivery error:', err)
            );
            return ids;
        } catch (err) {
            console.error('[FidmanSync] folder enqueue after save error:', err);
            return [];
        }
    }
    await lockFidmanFoldersContracts(contracts, conn);
    const ids: number[] = [];
    for (const contractId of contracts) {
        const id = await enqueueFidmanFoldersPush(contractId, conn, force);
        if (id !== null) ids.push(id);
    }
    return ids;
}

export type FidmanPersonnelPayload = {
    legacyContractId: number;
    personnel: {
        psPersonId: number;
        firstName: string;
        lastName: string;
        email: string;
        loginEmail?: string;
        roleName: string;
        group: 'Zamawiający' | 'Inżynier' | 'Wykonawca/Podwykonawcy' | 'Pozostali';
        /** Telefon komórkowy osoby - tylko przy roli ze zgodą (Roles.FidmanPhoneConsent), inaczej pola nie ma. */
        phone?: string;
    }[];
    /** Inspektorzy z własnymi firmami: same numery osób, bez ich danych. Klucz pomijany, gdy nikogo nie ma. */
    inspectors?: number[];
};

export type FidmanRoleScope = {
    ContractId: number | null;
    ProjectOurId: string | null;
};

/** ContractId ma pierwszeństwo; kod ROZNE. wyklucza wyłącznie rozwijanie projektu. */
export async function findFidmanPersonnelContracts(
    scopes: FidmanRoleScope[] | undefined,
    conn: mysql.PoolConnection
): Promise<number[]> {
    const conditions: string[] = [];
    const params: (number | string)[] = [];
    if (scopes) {
        for (const scope of scopes) {
            if (scope.ContractId != null) {
                conditions.push('c.Id = ?');
                params.push(scope.ContractId);
            } else if (scope.ProjectOurId && !scope.ProjectOurId.startsWith('ROZNE.')) {
                conditions.push('c.ProjectOurId = ?');
                params.push(scope.ProjectOurId);
            }
        }
        if (!conditions.length) return [];
    }
    const [rows] = await conn.query(
        `SELECT c.Id, c.TypeId, c.FidmanSyncEnabled FROM Contracts c
         WHERE ${scopes ? `(${conditions.join(' OR ')})` : '1'}
         ORDER BY c.Id`, params
    );
    return [...new Set((rows as any[])
        .filter((row) => isFidmanSyncEligible({
            typeId: row.TypeId, fidmanSyncEnabled: !!row.FidmanSyncEnabled,
        }))
        .map((row) => row.Id as number))];
}

/** Role osób na umowie: jej własne i z całego projektu, bez worka drobnych zleceń. */
const CONTRACT_ROLES = `FROM Contracts c
         JOIN Roles r ON (r.ContractId = c.Id AND
             (r.ProjectOurId IS NULL OR LEFT(r.ProjectOurId, 6) <> 'ROZNE.')) OR
             (r.ContractId IS NULL AND r.ProjectOurId = c.ProjectOurId
              AND LEFT(c.ProjectOurId, 6) <> 'ROZNE.')`;

/** Czy osoba jest teraz inspektorem na tej umowie. Ta sama reguła, która wysyła listę do FIDmana. */
export async function isContractInspector(contractId: number, personId: number): Promise<boolean> {
    const roles = (await ToolsDb.getQueryCallbackAsync(
        `SELECT r.GroupName AS groupName, r.Name AS name ${CONTRACT_ROLES} WHERE c.Id = ? AND r.PersonId = ?`,
        undefined, [contractId, personId]
    )) as { groupName: string | null; name: string | null }[];
    return roles.some((role) => isInspectorRole(role.groupName, role.name));
}

/** Pełna migawka po zmianie roli; odczyty korzystają z połączenia transakcji. */
export async function buildContractPersonnelPayload(
    contractId: number,
    conn: mysql.PoolConnection
): Promise<{ kind: 'contract.personnel'; payload: FidmanPersonnelPayload }> {
    const [rows] = await conn.query(
        `SELECT r.PersonId, p.Name AS FirstName, p.Surname AS LastName,
                p.Email, p.Cellphone, pa.SystemEmail AS LoginEmail, r.Name AS RoleName, r.GroupName,
                r.FidmanPhoneConsent, e.TaxNumber AS EntityTaxNumber
         ${CONTRACT_ROLES}
         JOIN Persons p ON p.Id = r.PersonId
         LEFT JOIN Entities e ON e.Id = p.EntityId
         LEFT JOIN PersonAccounts pa ON pa.PersonId = p.Id AND pa.IsActive = 1
         WHERE c.Id = ?
         ORDER BY (r.ContractId IS NULL), r.Id`, [contractId]
    );
    const personnel: FidmanPersonnelPayload['personnel'] = [];
    const inspectors = new Set<number>();
    const seen = new Map<string, FidmanPersonnelPayload['personnel'][number]>();
    for (const row of rows as any[]) {
        // ZK-T3/T9: dane stron nigdy nie wychodzą z PS; osoba bez podmiotu albo spoza ENVI nie jedzie.
        // Inspektor z własną firmą dostaje dostęp do umowy samym numerem osoby.
        if (!isEnviTaxNumber(row.EntityTaxNumber)) {
            if (isInspectorRole(row.GroupName, row.RoleName)) inspectors.add(row.PersonId);
            continue;
        }
        const loginEmail = trimmedOrEmpty(row.LoginEmail);
        const cellphone = trimmedOrEmpty(row.Cellphone);
        // Za długi numer pominięty (nie przycinany): jedno złe pole odrzuciłoby całą listę, a obcięty numer wygląda na prawdziwy.
        const phone = row.FidmanPhoneConsent && cellphone && cellphone.length <= FIDMAN_PERSONNEL_PHONE_MAX
            ? cellphone : '';
        const entry: FidmanPersonnelPayload['personnel'][number] = {
            psPersonId: row.PersonId,
            firstName: trimmedOrEmpty(row.FirstName),
            lastName: trimmedOrEmpty(row.LastName),
            email: trimmedOrEmpty(row.Email),
            ...(loginEmail.length >= 6 && loginEmail.length <= 96 &&
                FIDMAN_EMAIL_PATTERN.test(loginEmail) ? { loginEmail } : {}),
            roleName: trimmedOrEmpty(row.RoleName),
            group: row.GroupName,
            ...(phone ? { phone } : {}),
        };
        // Limity i wzorzec z contractPersonnelPayloadSchema w FIDmanie.
        if (!Number.isInteger(entry.psPersonId) ||
            !entry.firstName || entry.firstName.length > 63 ||
            !entry.lastName || entry.lastName.length > 32 ||
            entry.email.length < 6 || entry.email.length > 96 ||
            !FIDMAN_EMAIL_PATTERN.test(entry.email) ||
            !entry.roleName || entry.roleName.length > 100 ||
            !['Zamawiający', 'Inżynier', 'Wykonawca/Podwykonawcy', 'Pozostali'].includes(entry.group)) {
            console.warn(`[FidmanSync] Pominięto niepoprawny personel: umowa ${contractId}, osoba ${row.PersonId}.`);
            continue;
        }
        const key = JSON.stringify([entry.psPersonId, entry.roleName]);
        const first = seen.get(key);
        if (first) {
            // Ta sama rola z umowy i z projektu: zgoda na telefon w którejkolwiek kopii wystarcza.
            if (phone && !first.phone) first.phone = phone;
            continue;
        }
        seen.set(key, entry);
        personnel.push(entry);
    }
    return { kind: 'contract.personnel', payload: {
        legacyContractId: contractId, personnel,
        ...(inspectors.size ? { inspectors: [...inspectors].sort((a, b) => a - b) } : {}),
    } };
}

/**
 * Kolejkuje listę personelu umowy. `onlyIfChanged` (zmiana danych osoby): bez wpisu, gdy lista jest taka sama
 * jak ostatnia kolejkowana albo wysłana - tak zmiana pola nieistotnego (np. telefonu osoby bez zgody) nie robi nic.
 * Wpis zastępuje starsze niedostarczone (numer wersji nadaje dostawa).
 */
export async function enqueueFidmanPersonnelPush(
    contractId: number,
    conn: mysql.PoolConnection,
    onlyIfChanged = false
): Promise<number | null> {
    // Ta sama blokada umowy co przy folderach szereguje porównanie i wpis.
    await lockFidmanFoldersContracts([contractId], conn);
    const envelope = await buildContractPersonnelPayload(contractId, conn);
    if (onlyIfChanged) {
        if (await latestSetRowHasSamePayload('contract.personnel', contractId, envelope.payload, conn)) return null;
    }
    const id = await enqueueRow(envelope, contractId, conn);
    await supersedeOlderSetRows('contract.personnel', contractId, id, conn);
    return id;
}

export async function enqueueFidmanPersonnelForRoles(
    scopes: FidmanRoleScope[],
    conn: mysql.PoolConnection
): Promise<number[]> {
    const ids: number[] = [];
    for (const contractId of await findFidmanPersonnelContracts(scopes, conn)) {
        ids.push((await enqueueFidmanPersonnelPush(contractId, conn))!);
    }
    return ids;
}

/**
 * ZK-3: jedyne miejsce kolejkowania listy po zapisie danych osoby (imię, nazwisko, e-mail, e-mail logowania,
 * telefon komórkowy, podmiot). Lista każdej umowy objętej wysyłką, na której osoba ma rolę (także przez rolę
 * projektową); gdy lista się nie zmieniła, wpisu nie ma. Z `conn` - w transakcji wołającego, dostawa po jej
 * zatwierdzeniu (`tryDeliverAfterCommit`); bez `conn` - własna transakcja i dostawa, błąd tylko do logu,
 * bo zapis osoby jest już zatwierdzony.
 */
export async function enqueueFidmanPersonnelForPerson(
    personId: number,
    conn?: mysql.PoolConnection
): Promise<number[]> {
    if (!conn) {
        try {
            const ids = await ToolsDb.transaction<number[]>(async (connection) =>
                enqueueFidmanPersonnelForPerson(personId, connection)
            );
            // Dostawa w tle jak przy folderach: odpowiedź zapisu osoby nie czeka na FIDmana.
            void deliverFidmanFoldersAfterCommit(ids).catch((err) =>
                console.error('[FidmanSync] personnel delivery error:', err)
            );
            return ids;
        } catch (err) {
            console.error('[FidmanSync] personnel enqueue after person save error:', err);
            return [];
        }
    }
    const [roles] = await conn.query(
        'SELECT ContractId, ProjectOurId FROM Roles WHERE PersonId = ?', [personId]
    );
    const ids: number[] = [];
    for (const contractId of await findFidmanPersonnelContracts(roles as FidmanRoleScope[], conn)) {
        const id = await enqueueFidmanPersonnelPush(contractId, conn, true);
        if (id !== null) ids.push(id);
    }
    return ids;
}

export type FidmanIngestResponse = {
    created?: number;
    updated?: number;
    // DM-L1: FIDman echoes its own fidschm.contracts.id for a contract.upsert so PS can store the
    // reverse link (Contracts.FidmanContractId). Absent for entity/project pushes.
    contractId?: number;
    skipped?: { legacyEntityId?: number | null; reason?: string }[];
};

/** True when the contract's typeId is in the env-driven allowlist. */
export function isFidmanContractType(typeId: number | undefined): boolean {
    if (typeId === undefined || typeId === null) return false;
    return Setup.FidmanSync.contractTypeIds.includes(typeId);
}

/**
 * WYK-1 — pełna bramka wejścia do kolejki wysyłkowej. Umowa ma prawo wyjść do FIDmana
 * tylko wtedy, gdy JEDNOCZEŚNIE ma typ z allowlisty ORAZ ma włączony znacznik
 * „Objęta synchronizacją" (Contracts.FidmanSyncEnabled, migracja 012).
 *
 * Fail-closed: `undefined` znaczy „nie wiem", a nie wiedzieć znaczy tutaj nie wysyłać.
 * Taki stan ma obiekt umowy zbudowany z żądania, które znacznika nie niosło, oraz wiersz
 * z zapytania, które kolumny nie wybiera — w obu wypadkach jedyna bezpieczna odpowiedź to
 * „nie", bo decyzja właściciela brzmi: domyślnie wykluczone jest wszystko.
 *
 * `isFidmanContractType()` zostaje osobno i nietknięte — allowlista typów to nadal warunek
 * konieczny, a znacznik go nie zastępuje, tylko dokłada. Znacznik nie może rozszerzyć zakresu
 * ponad typy, które FIDman w ogóle przyjmuje.
 */
export function isFidmanSyncEligible(contract: {
    typeId?: number;
    fidmanSyncEnabled?: boolean;
}): boolean {
    return (
        isFidmanContractType(contract.typeId) &&
        contract.fidmanSyncEnabled === true
    );
}

// ponytail: PS Entity has no `fax` column (see src/entities/Entity.ts); the brief
// lists fax but the source field does not exist, so it is omitted. FIDman applies
// its own defaults/no-clobber for anything we do not send.
function buildEntityPayload(
    entity: any,
    role?: FidmanRole
): FidmanEntityPayload {
    return {
        legacyEntityId: entity?.id,
        name: entity?.name,
        taxNumber: entity?.taxNumber ?? null,
        www: entity?.www,
        email: entity?.email,
        phone: entity?.phone,
        address: entity?.address,
        ...(role ? { role } : {}),
    };
}

function collectContractEntities(contract: any): FidmanEntityPayload[] {
    const groups: [FidmanRole, any[] | undefined][] = [
        ['EMPLOYER', contract._employers],
        ['ENGINEER', contract._engineers],
        ['CONTRACTOR', contract._contractors],
    ];
    const out: FidmanEntityPayload[] = [];
    for (const [role, list] of groups) {
        for (const entity of list ?? []) {
            out.push(buildEntityPayload(entity, role));
        }
    }
    return out;
}

/** Inline project ref of a `contract.upsert`, built from the project row read from the DB. */
function buildProjectRef(sourceProject: any): FidmanProjectPayload | undefined {
    if (!sourceProject) return undefined;
    return {
        legacyProjectId: sourceProject.id,
        ourId: sourceProject.ourId,
        name: sourceProject.name,
        gdFolderId: sourceProject.gdFolderId?.trim() || null,
        ...(sourceProject.fundingAgreementNumber?.trim() ? { fundingAgreementNumber: sourceProject.fundingAgreementNumber.trim() } : {}),
        ...(sourceProject.program?.trim() ? { program: sourceProject.program.trim() } : {}),
    };
}

/** SRM (FID.APP.01 decyzja 2026-11-25): metoda rozliczenia dla FIDmana. Bez wpisu w PS żółty
 *  (TypeId 3, projektuj i buduj) jest ryczałtem; każdy inny typ dostaje null, a FIDman nie zakłada
 *  takiej umowy (NEEDS_DATA), dopóki ktoś nie wpisze metody w PS. FIDman czyta ją tylko przy zakładaniu. */
const YELLOW_CONTRACT_TYPE_ID = 3;
export function contractSettlementMethodForFidman(c: { settlementMethod?: string | null; typeId?: number }): string | null {
    return c.settlementMethod ?? (c.typeId === YELLOW_CONTRACT_TYPE_ID ? 'LUMP_SUM' : null);
}

/** SRM-2b: metoda do ładunku zawsze z bazy, nie z obiektu umowy. Obiekt zbudowany z żądania nie ma
 *  pola, gdy trasa go nie niesie (np. edycja statusu z ekranu terminów), a wtedy powyższa reguła wzięłaby
 *  brak za „bez wpisu" (żółty z obmiarem -> LUMP_SUM). `undefined` = nie ma takiej umowy, wołający zostawia
 *  ładunek bez zmian. Połączenie jak w readContractFidmanSyncEnabled: w transakcji to samo `conn`. */
export async function readContractSettlementMethodForFidman(
    contractId: number | undefined,
    conn?: mysql.PoolConnection
): Promise<string | null | undefined> {
    if (contractId == null) return undefined;
    const sql = 'SELECT SettlementMethod, TypeId FROM Contracts WHERE Id = ? LIMIT 1';
    const rows = conn
        ? ((await conn.query(sql, [contractId]))[0] as any[])
        : ((await ToolsDb.getQueryCallbackAsync(sql, undefined, [contractId])) as any[]);
    if (!Array.isArray(rows) || rows.length === 0) return undefined;
    // `||`, nie `??`: pusty sql_mode na produkcji zapisuje niedozwolony ENUM jako ''.
    return contractSettlementMethodForFidman({ settlementMethod: rows[0].SettlementMethod || null, typeId: rows[0].TypeId });
}

/**
 * Build the FIDman `contract.upsert` envelope: the contract + inline project ref
 * + entities-with-roles. Source-owned fields only (FIDman owns its own fields).
 */
export function buildContractPayload(contract: AnyContract, sourceProject = (contract as any)._project): FidmanEnvelope {
    const c = contract as any;
    const project = buildProjectRef(sourceProject);

    return {
        kind: 'contract.upsert',
        payload: {
            legacyContractId: c.id,
            number: c.number ?? null,
            name: c.name ?? null,
            startDate: c.startDate ?? null,
            endDate: c.endDate ?? null,
            settlementMethod: contractSettlementMethodForFidman(c),
            ...(project ? { project } : {}),
            entities: collectContractEntities(c),
        },
    };
}

/** Build the FIDman `entity.upsert` envelope for a standalone Entity update. */
export function buildEntityUpsert(entity: Entity): FidmanEnvelope {
    return { kind: 'entity.upsert', payload: buildEntityPayload(entity) };
}

/** Build the FIDman `project.upsert` envelope for a standalone Project update. */
export function buildProjectUpsert(project: Project): FidmanEnvelope {
    const p = project as any;
    return {
        kind: 'project.upsert',
        payload: {
            ...buildProjectRef(p)!,
            comment: p.comment,
        },
    };
}

/**
 * Write an outbox row using the SAME connection as the business transaction (L8).
 * Must be called from inside the caller's ToolsDb.transaction callback so the row
 * commits atomically with the business write — or not at all. Returns insertId.
 */
async function enqueueRow(
    envelope: FidmanEnvelope | { kind: 'entity.upsert'; payload: { _recipient: 'fin'; entity: { id: number } } } | { kind: 'contract.folders'; payload: Omit<FidmanFoldersPayload, 'folderSetVersion'> },
    refId: number | undefined,
    conn: mysql.PoolConnection
): Promise<number> {
    const [result] = await conn.execute(
        `INSERT INTO ${OUTBOX_TABLE} (Kind, RefId, Payload, Status, Attempts)
         VALUES (?, ?, ?, 'PENDING', 0)`,
        [envelope.kind, refId ?? null, JSON.stringify(envelope.payload)]
    );
    return (result as mysql.ResultSetHeader).insertId;
}

/**
 * Strony umowy do ładunku zawsze z bazy (`Contracts_Entities` + `Entities`), jak w `ContractsController.find`
 * na trasie retry, a nie z obiektu umowy. Formularz odsyła strony tylko z id i nazwą (bez NIP-u, adresu,
 * e-maila, www), a częściowa edycja nie niesie ich wcale - ładunek z obiektu dawał wtedy `taxNumber: null`
 * i FIDman pomijał umowę jako NO_NIP. Odczyt tym samym połączeniem: wołający zapisuje powiązania w tej
 * transakcji przed kolejkowaniem, więc widzimy stan, który właśnie poszedł. Lider wykonawców pierwszy, jak w modelu.
 */
async function readContractPartiesForFidman(contractId: number, conn?: mysql.PoolConnection) {
    const associations = await ContractEntityAssociationsHelper.getContractEntityAssociationsList({ contractId }, conn);
    const ofRole = (role: 'EMPLOYER' | 'ENGINEER' | 'CONTRACTOR') =>
        associations.filter((item) => item.contractRole === role).map((item) => item._entity);
    const leaderId = ContractEntityAssociationsHelper.findLeaderEntityId(associations);
    const contractors = ofRole('CONTRACTOR');
    return {
        _employers: ofRole('EMPLOYER'),
        _engineers: ofRole('ENGINEER'),
        _contractors: [
            ...contractors.filter((entity) => entity.id === leaderId),
            ...contractors.filter((entity) => entity.id !== leaderId),
        ],
    };
}

export async function enqueueFidmanContractPush(
    contract: AnyContract,
    conn: mysql.PoolConnection,
    foldersOutboxIds: number[] = [],
    forceFolders = false
): Promise<number> {
    await lockFidmanFoldersContracts([(contract as any).id], conn);
    const project = await new ProjectRepository().findForContract(contract.id!, conn);
    const parties = await readContractPartiesForFidman(contract.id!, conn);
    const envelope = buildContractPayload({ ...contract, ...parties } as unknown as AnyContract, project) as { kind: 'contract.upsert'; payload: FidmanContractPayload };
    const settlementMethod = await readContractSettlementMethodForFidman(contract.id, conn);
    if (settlementMethod !== undefined) envelope.payload.settlementMethod = settlementMethod;
    const id = await enqueueRow(envelope, contract.id, conn);
    await enqueueFidmanPersonnelPush((contract as any).id, conn);
    foldersOutboxIds.push(...await enqueueFidmanFoldersForContracts([(contract as any).id], conn, forceFolders));
    return id;
}

export async function enqueueFidmanEntityPush(
    entity: Entity,
    conn: mysql.PoolConnection
): Promise<number> {
    return enqueueRow(buildEntityUpsert(entity), entity.id, conn);
}

/** Zakres FIN dla edycji podmiotu i backfillu: zamawiający w umowach. Potrzeby, programy i nabory prowadzi FIN (decyzja 2026-12-20). */
export async function findFinClientIds(conn: mysql.PoolConnection, entityId?: number): Promise<number[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT e.Id FROM Entities e
         WHERE EXISTS (SELECT 1 FROM Contracts_Entities ce
                       WHERE ce.EntityId = e.Id AND ce.ContractRole = 'EMPLOYER')
         ${entityId === undefined ? '' : 'AND e.Id = ?'}
         ORDER BY e.Id`,
        entityId === undefined ? [] : [entityId]
    );
    return rows.map((row) => row.Id);
}

/** Bez bramki zakresu: odświeża klienta także po usunięciu jego ostatniej roli zamawiającego. */
export async function enqueueFinEntityRefresh(conn: mysql.PoolConnection, entityId: number): Promise<number> {
    return enqueueRow({ kind: 'entity.upsert', payload: { _recipient: 'fin', entity: { id: entityId } } }, entityId, conn);
}

/** Bez pola `needs`: FIN nie dostaje już potrzeb z PS i ich nie zmienia. */
async function currentFinEntity(entityId: number, conn?: mysql.PoolConnection) {
    const sql = `SELECT Id, Name, TaxNumber, Address FROM Entities WHERE Id = ?`;
    const rows = (await ToolsDb.getQueryCallbackAsync(sql, conn, [entityId])) as mysql.RowDataPacket[];
    if (!rows.length) return null;
    const entity = rows[0];
    return {
        _recipient: 'fin',
        entity: { id: entity.Id, name: entity.Name, taxNumber: entity.TaxNumber ?? null, address: entity.Address ?? null },
    };
}

export async function enqueueFidmanProjectPush(
    project: Project,
    conn: mysql.PoolConnection
): Promise<number> {
    const persisted = await new ProjectRepository().findById(project.id!, conn);
    return enqueueRow(buildProjectUpsert(persisted), project.id, conn);
}

// ==================== GLO-P1: user.upsert ====================

/**
 * Dane osoby potrzebne do zbudowania payloadu użytkownika. Zbierane w PS z dwóch miejsc:
 * `Persons` (imię, nazwisko, telefon, podmiot) i `PersonAccounts` (SystemEmail, flaga).
 */
export type FidmanUserSource = {
    personId?: number;
    entityId?: number | null;
    name?: string | null;
    surname?: string | null;
    /** PersonAccounts.SystemEmail - jedyne źródło e-maila logowania (ROD-5; zaszła kolumna Persons.SystemEmail nie jest już czytana). */
    systemEmail?: string | null;
    systemRoleName?: string | null;
    /** PS Persons.Cellphone. */
    cellphone?: string | null;
    /** NIP podmiotu osoby; undefined = nie odczytano. */
    entityTaxNumber?: string | null;
    /** Role osoby (nazwa i grupa) - z nich wynika, czy jest inspektorem. */
    roles?: { group: string | null; name: string | null }[];
};

/**
 * Znacznik inspektora dla FIDmana. Osoba spoza ENVI bez roli inspektora (np. od Zamawiającego) nie dostaje żadnego,
 * tak samo osoba z inną rolą w zespole Inżyniera (koordynator, projektant): znacznik zwęziłby jej zwykłe konto.
 */
function inspectorFlag(source: FidmanUserSource): boolean | undefined {
    if (source.entityTaxNumber === undefined) return undefined;
    if (isEnviTaxNumber(source.entityTaxNumber)) return false;
    const engineer = source.roles?.filter((role) => role.group === 'Inżynier') ?? [];
    return engineer.length && engineer.every((role) => isInspectorRole(role.group, role.name)) ? true : undefined;
}

/**
 * Twarde limity strony przyjmującej (fidschm.users). Przekroczenie po stronie FIDmana to
 * 400 i wiersz FAILED w outboxie, więc PS odrzuca zapis wcześniej — użytkownik ma zobaczyć
 * problem w formularzu, a nie w tabeli synchronizacji.
 */
export const FIDMAN_USER_LIMITS = {
    name: 63,
    surname: 32,
    email: { min: 6, max: 96 },
} as const;

/** Ten sam wzorzec, którym FIDman sprawdza adres (apps/api/src/trpc/validation.ts). */
const FIDMAN_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const trimmedOrEmpty = (value: string | null | undefined): string =>
    (value ?? '').trim();

/**
 * Sprawdza, czy z tej osoby da się zbudować payload, który FIDman przyjmie.
 * Zwraca listę komunikatów po polsku; pusta lista = payload przejdzie.
 *
 * Ta funkcja nie zgaduje i niczego nie naprawia: obcięcie za długiego imienia dałoby
 * w FIDmanie inne nazwisko niż w PS, a to gorsze niż odmowa zapisu.
 */
export type UserSyncRecipient = 'fidman' | 'fin';

export function validateFidmanUserSource(
    source: FidmanUserSource,
    recipient: UserSyncRecipient = 'fidman',
): string[] {
    const recipientName = recipient === 'fin' ? 'FIN' : 'FIDmana';
    const problems: string[] = [];
    const email = trimmedOrEmpty(source.systemEmail);
    const name = trimmedOrEmpty(source.name);
    const surname = trimmedOrEmpty(source.surname);

    if (!email) {
        problems.push(`Użytkownik ${recipientName} musi mieć e-mail systemowy.`);
    } else if (
        email.length < FIDMAN_USER_LIMITS.email.min ||
        !FIDMAN_EMAIL_PATTERN.test(email)
    ) {
        problems.push(
            `E-mail systemowy użytkownika ${recipientName} ma nieprawidłowy format.`
        );
    } else if (email.length > FIDMAN_USER_LIMITS.email.max) {
        problems.push(
            `E-mail systemowy użytkownika ${recipientName} może mieć maksymalnie ${FIDMAN_USER_LIMITS.email.max} znaków.`
        );
    }

    if (!name) problems.push(`Użytkownik ${recipientName} musi mieć imię.`);
    else if (name.length > FIDMAN_USER_LIMITS.name)
        problems.push(
            `Imię użytkownika ${recipientName} może mieć maksymalnie ${FIDMAN_USER_LIMITS.name} znaków.`
        );

    if (!surname) problems.push(`Użytkownik ${recipientName} musi mieć nazwisko.`);
    else if (surname.length > FIDMAN_USER_LIMITS.surname)
        problems.push(
            `Nazwisko użytkownika ${recipientName} może mieć maksymalnie ${FIDMAN_USER_LIMITS.surname} znaków.`
        );

    if (recipient === 'fidman' && !source.entityId)
        problems.push(`Użytkownik ${recipientName} musi być przypisany do podmiotu.`);

    return problems;
}

/**
 * Build the FIDman `user.upsert` envelope for a PS person flagged "użytkownik FIDmana".
 *
 * `phone` jedzie bez zmian, także gdy jest dłuższy niż kolumna FIDmana (varchar(16)):
 * przycięcie po stronie PS dałoby numer, który wygląda na prawdziwy i nim nie jest.
 * Pomijanie za długiego numeru jest świadomie po stronie FIDmana (PHONE_MAX_LEN
 * w apps/api/src/ps-sync/handlers.ts) — dotyczy 2 osób ze 179 (pomiar GLO-R0).
 */
export function buildUserUpsert(
    source: FidmanUserSource,
    enabled: boolean
): FidmanEnvelope {
    const phone = trimmedOrEmpty(source.cellphone);
    return {
        kind: 'user.upsert',
        payload: {
            legacyPersonId: source.personId as number,
            legacyEntityId: source.entityId as number,
            email: trimmedOrEmpty(source.systemEmail),
            name: trimmedOrEmpty(source.name),
            surname: trimmedOrEmpty(source.surname),
            ...(phone ? { phone } : {}),
            systemRole: Object.values(SystemRoleName).includes(source.systemRoleName as SystemRoleName)
                ? source.systemRoleName as SystemRoleName : '',
            enabled,
        },
    };
}

/**
 * Kolejkuje `user.upsert` tą samą drogą co pozostałe rodzaje: wiersz outboxu powstaje
 * w TEJ SAMEJ transakcji co zapis konta (L8), a dostawa jest wyłącznie post-commit.
 * RefId = PS Persons.Id.
 */
export async function enqueueFidmanUserPush(
    source: FidmanUserSource,
    enabled: boolean,
    conn: mysql.PoolConnection,
    recipient: UserSyncRecipient = 'fidman',
): Promise<number> {
    const envelope = buildUserUpsert(source, enabled);
    // Jawna flaga kolejkuje FIN także bez konfiguracji, aby drainer mógł ponowić dostawę.
    if (recipient === 'fin') Object.assign(envelope.payload, { _recipient: 'fin' });
    else if (inspectorFlag(source) !== undefined) Object.assign(envelope.payload, { inspector: inspectorFlag(source) });
    return enqueueRow(envelope, source.personId, conn);
}

function typeIdInClause(): { clause: string; ids: number[] } {
    const ids = Setup.FidmanSync.contractTypeIds;
    const clause = ids.map(() => '?').join(',');
    return { clause, ids };
}

async function runGuardQuery(
    sql: string,
    params: any[],
    conn?: mysql.PoolConnection
): Promise<boolean> {
    const rows = conn
        ? ((await conn.query(sql, params))[0] as any[])
        : ((await ToolsDb.getQueryCallbackAsync(sql, undefined, params)) as any[]);
    return Array.isArray(rows) && rows.length > 0;
}

/**
 * True when the entity is a party of ≥1 contract that is actually in scope of the sync.
 *
 * WYK-1: „w zakresie" to od teraz typ z allowlisty ORAZ włączony znacznik przy umowie —
 * ten sam warunek, którym bramkowana jest wysyłka samej umowy (isFidmanSyncEligible),
 * tylko wyrażony w SQL. Podmiot własnego znacznika nie ma i mieć nie będzie (Q-WYK-2 = A):
 * jego zakres wynika wyłącznie z umów, przy których stoi.
 */
export async function entityHasSyncedContract(
    entityId: number | undefined,
    conn?: mysql.PoolConnection
): Promise<boolean> {
    const { clause, ids } = typeIdInClause();
    if (entityId == null || ids.length === 0) return false;
    const sql = `SELECT 1
                 FROM Contracts_Entities ce
                 JOIN Contracts c ON c.Id = ce.ContractId
                 WHERE ce.EntityId = ? AND c.TypeId IN (${clause}) AND c.FidmanSyncEnabled = 1
                 LIMIT 1`;
    return runGuardQuery(sql, [entityId, ...ids], conn);
}

/**
 * True when the project (by OurId) is the parent of ≥1 contract in scope of the sync.
 *
 * WYK-1: warunek dokładnie jak w entityHasSyncedContract powyżej. Projekt idzie do FIDmana
 * tylko wtedy, gdy ma choć jedną umowę ze znacznikiem — projekt, którego wszystkie umowy są
 * wykluczone, nie tworzy wiersza w kolejce (Q-WYK-2 = A, bez własnego pola przy projekcie).
 */
export async function projectHasSyncedContract(
    projectOurId: string | undefined,
    conn?: mysql.PoolConnection
): Promise<boolean> {
    const { clause, ids } = typeIdInClause();
    if (!projectOurId || ids.length === 0) return false;
    const sql = `SELECT 1
                 FROM Contracts c
                 WHERE c.ProjectOurId = ? AND c.TypeId IN (${clause}) AND c.FidmanSyncEnabled = 1
                 LIMIT 1`;
    return runGuardQuery(sql, [projectOurId, ...ids], conn);
}

/**
 * Znacznik „Objęta synchronizacją" jednej umowy, odczytany wprost z bazy.
 *
 * WYK-2B: PS ma dwie trasy zapisu umowy i tylko formularz niesie ten znacznik — ekran
 * terminów i pulpit składają umowę z cienkiego obiektu, w którym go nie ma. Bez tego odczytu
 * bramka widzi wtedy `undefined`, czyli „wykluczona", i umowa WŁĄCZONA po cichu nie jedzie
 * do FIDmana. Rozstrzygnięcie właściciela z 2026-08-24: cisza w żądaniu ma znaczyć
 * „sprawdź w bazie".
 *
 * Zwraca `undefined`, a nie `false`, gdy umowy o tym identyfikatorze nie ma. To rozróżnienie
 * jest celowe: wołający ma wtedy zostać przy fail-closed z własnego powodu, zamiast dostać
 * „wykluczona" wyprodukowane przez ten helper i uznać je za odczyt z bazy.
 *
 * Połączenie przekazuje się jak w bramkach zakresu wyżej (zob. runGuardQuery i jej wołających
 * w ProjectsController/EntitiesController): odczyt w trakcie transakcji MUSI iść tym samym
 * `conn`. Wzięcie drugiego połączenia z puli, gdy pierwsze jest zajęte przez transakcję, to
 * gotowy scenariusz zakleszczenia na wyczerpanej puli.
 */
export async function readContractFidmanSyncEnabled(
    contractId: number | undefined,
    conn?: mysql.PoolConnection
): Promise<boolean | undefined> {
    if (contractId == null) return undefined;
    const sql = `SELECT FidmanSyncEnabled
                 FROM Contracts
                 WHERE Id = ?
                 LIMIT 1`;
    const rows = conn
        ? ((await conn.query(sql, [contractId]))[0] as any[])
        : ((await ToolsDb.getQueryCallbackAsync(sql, undefined, [
              contractId,
          ])) as any[]);
    if (!Array.isArray(rows) || rows.length === 0) return undefined;
    return !!rows[0].FidmanSyncEnabled;
}

type OutboxRow = {
    Id: number;
    Kind: FidmanKind;
    RefId: number;
    Payload: any;
    Status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
    Attempts: number;
    SkipReason: string | null;
};

function parsePayload(raw: any): any {
    // MySQL JSON columns come back already parsed by mysql2; tolerate string too.
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function markFailed(row: OutboxRow, error: string, conn?: mysql.PoolConnection): Promise<void> {
    await ToolsDb.executeSQL(
        `UPDATE ${OUTBOX_TABLE}
         SET Status = 'FAILED', Attempts = Attempts + 1, LastError = ?
         WHERE Id = ?${isSetKind(row.Kind) ? " AND Status IN ('PENDING', 'FAILED')" : ''}`,
        [error?.slice(0, 60000) ?? null, row.Id], ...(conn ? [conn] : [])
    );
}

/**
 * Attempt a single HTTP delivery for one outbox row, updating its status.
 *  200 + no skip  -> SENT
 *  200 + skip     -> SKIPPED + SkipReason (NEEDS_DATA / NO_NIP) — NOT a failure
 *  anything else / thrown -> FAILED + Attempts++ + LastError
 * Never throws — failures are recorded, not propagated.
 */
export async function deliverOutboxRow(
    row: OutboxRow
): Promise<'SENT' | 'FAILED' | 'SKIPPED' | null> {
    if (!isSetKind(row.Kind)) return deliverUnlockedOutboxRow(row);
    const lockName = `fidman:${row.Kind}:${row.RefId}`;
    let conn: mysql.PoolConnection | undefined;
    let acquired = false;
    let destroyConn = false;
    try {
        conn = await ToolsDb.getPoolConnectionWithTimeout();
        const [locks] = await conn.query('SELECT GET_LOCK(?, ?) AS Acquired',
            [lockName, FOLDERS_DELIVERY_LOCK_SECONDS]);
        acquired = (locks as any[])[0]?.Acquired === 1;
        if (!acquired) return null;
        // Komplet (folderów albo listy osób) nie wyprzedza umowy: bez SENT i z wpisem umowy jeszcze możliwym
        // do dostarczenia czeka na drainer. Umowa martwa (próby wyczerpane) albo pominięta nie wstrzymuje kompletu.
        const [rows] = await conn.query(
            `SELECT Id, Kind, RefId, Payload, Status, Attempts, SkipReason FROM ${OUTBOX_TABLE}
             WHERE Id = ? AND Status IN ('PENDING', 'FAILED')
               AND NOT EXISTS (SELECT 1 FROM ${OUTBOX_TABLE} newer
                   WHERE newer.Kind = '${row.Kind}' AND newer.RefId = ? AND newer.Id > ?)
               AND (EXISTS (SELECT 1 FROM ${OUTBOX_TABLE} sent
                       WHERE sent.Kind = 'contract.upsert' AND sent.RefId = ? AND sent.Status = 'SENT')
                    OR NOT EXISTS (SELECT 1 FROM ${OUTBOX_TABLE} pending
                       WHERE pending.Kind = 'contract.upsert' AND pending.RefId = ?
                         AND pending.Status IN ('PENDING', 'FAILED') AND pending.Attempts < ?))`,
            [row.Id, row.RefId, row.Id, row.RefId, row.RefId, FIDMAN_OUTBOX_MAX_ATTEMPTS]
        );
        const current = (rows as OutboxRow[])[0];
        return current ? await deliverUnlockedOutboxRow(current, conn) : null;
    } catch (err) {
        console.error('[FidmanSync] folder delivery lock error:', err);
        return null;
    } finally {
        if (conn) {
            try {
                if (acquired) await conn.query('SELECT RELEASE_LOCK(?)', [lockName]);
            } catch (err) {
                // Połączenie może nadal trzymać blokadę nazwaną; do puli nie wraca.
                console.error('[FidmanSync] folder delivery RELEASE_LOCK error:', err);
                destroyConn = true;
            }
            if (destroyConn) conn.destroy(); else conn.release();
        }
    }
}

async function deliverUnlockedOutboxRow(row: OutboxRow, conn?: mysql.PoolConnection): Promise<'SENT' | 'FAILED' | 'SKIPPED'> {
    let errorPrefix = '';
    try {
        const { _recipient, ...wirePayload } = parsePayload(row.Payload);
        const recipient =
            ['user.upsert', 'entity.upsert'].includes(row.Kind) && _recipient === 'fin' ? 'fin' : 'fidman';
        errorPrefix = recipient === 'fin' ? '[FIN] ' : '';
        const { baseUrl, token } =
            recipient === 'fin' ? Setup.FinSync : Setup.FidmanSync;
        if (!baseUrl) throw new Error(`${recipient.toUpperCase()}_SYNC_BASE_URL nie ustawione`);
        if (recipient === 'fin' && !token) throw new Error('FIN_SYNC_TOKEN nie ustawione');

        let payload = wirePayload;
        // PE6 / EAG_FIN-5: skrót klucza agenta (a w FIN także dostęp) czytany w chwili dostawy, nie przy kolejkowaniu -
        // ponowienie starego wiersza nie przywróci dostępu ani klucza odebranego później. Tak samo do FIN i do FIDmana.
        if (row.Kind === 'user.upsert') payload = await withCurrentUserState(recipient, payload, row.RefId, conn);
        // SRM-2b: także ponowienie i drenaż; stare migawki nie mają pola albo mają je z obiektu żądania.
        if (row.Kind === 'contract.upsert') {
            const settlementMethod = await readContractSettlementMethodForFidman(row.RefId, conn);
            if (settlementMethod !== undefined) payload = { ...payload, settlementMethod };
        }
        if (recipient === 'fin' && row.Kind === 'entity.upsert') {
            const current = await currentFinEntity(row.RefId, conn);
            if (!current) {
                await ToolsDb.executeSQL(
                    `UPDATE ${OUTBOX_TABLE} SET Status = 'SKIPPED', SkipReason = 'ENTITY_NOT_FOUND', LastError = NULL WHERE Id = ?`,
                    [row.Id], ...(conn ? [conn] : [])
                );
                return 'SKIPPED';
            }
            payload = current;
        }
        if (isSetKind(row.Kind)) {
            const versionField = SET_VERSION_FIELD[row.Kind];
            if (!Number.isSafeInteger(row.Id) || row.Id <= 0) {
                throw new Error(`Niepoprawny ${versionField}: Id wpisu kolejki musi być dodatnią liczbą całkowitą.`);
            }
            // Numer należy do dostarczanego wpisu, także dla starych migawek i ponowień.
            payload = { ...payload, [versionField]: row.Id };
        }
        const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
        const post = (p: unknown) => fetch(`${baseUrl}${PUSH_PATH}`, {
            method: 'POST',
            signal,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token ?? ''}`,
            },
            body: JSON.stringify({
                kind: row.Kind,
                payload: p,
            }),
        });
        const response = await post(payload);
        // PE6: dwie dostawy tej samej osoby mogą się wyprzedzić (stary skrót dojdzie po odebraniu). Po przyjęciu
        // czytamy stan jeszcze raz i dosyłamy bieżący, gdy zmienił się w trakcie - odbiorca kończy na stanie z bazy PS.
        for (let i = 0; row.Kind === 'user.upsert' && response.status === 200 && i < 3; i++) {
            const now = await withCurrentUserState(recipient, payload, row.RefId, conn);
            if (now.enabled === payload.enabled && now.sbAgentKeyHash === payload.sbAgentKeyHash) break;
            payload = now;
            const again = await post(payload);
            if (again.status !== 200) throw new Error(`HTTP ${again.status} przy dosłaniu bieżącego stanu klucza agenta`);
        }

        if (response.status === 200) {
            const body = (await response
                .json()
                .catch((err) => {
                    if (signal.aborted) throw err;
                    return null;
                })) as FidmanIngestResponse | null;
            const skip = body?.skipped?.[0];
            if (skip) {
                await ToolsDb.executeSQL(
                    `UPDATE ${OUTBOX_TABLE}
                     SET Status = 'SKIPPED', SkipReason = ?, LastError = NULL
                     WHERE Id = ?${isSetKind(row.Kind) ? " AND Status IN ('PENDING', 'FAILED')" : ''}`,
                    [skip.reason ?? null, row.Id], ...(conn ? [conn] : [])
                );
                return 'SKIPPED';
            }
            await ToolsDb.executeSQL(
                `UPDATE ${OUTBOX_TABLE}
                 SET Status = 'SENT', SkipReason = NULL, LastError = NULL
                 WHERE Id = ?${isSetKind(row.Kind) ? " AND Status IN ('PENDING', 'FAILED')" : ''}`,
                [row.Id], ...(conn ? [conn] : [])
            );
            // DM-L1 reverse link: persist FIDman's own contract id (PK↔PK) onto PS Contracts.
            // RefId of a contract.upsert row = PS Contracts.Id (see enqueueRow). No-clobber:
            // only fill when empty — never overwrite a non-null with a different id.
            if (row.Kind === 'contract.upsert' && typeof body?.contractId === 'number') {
                await ToolsDb.executeSQL(
                    `UPDATE Contracts SET FidmanContractId = ?
                     WHERE Id = ? AND FidmanContractId IS NULL`,
                    [body.contractId, row.RefId]
                );
            }
            return 'SENT';
        }

        const bodyText = await response.text().catch(() => '');
        await markFailed(
            row,
            `${errorPrefix}HTTP ${response.status} ${response.statusText} ${bodyText}`.trim(), conn
        );
        return 'FAILED';
    } catch (err: any) {
        await markFailed(row, errorPrefix + (err?.message ?? String(err)), conn).catch((dbErr) =>
            console.error('[FidmanSync] nie udało się zapisać FAILED:', dbErr)
        );
        return 'FAILED';
    }
}

/**
 * Post-commit best-effort delivery of a freshly enqueued row.
 * Call OUTSIDE the business transaction. Wrapped so a push failure
 * can never bubble into the business path (L8).
 *
 * Gotcha (go-live playbook): on an Eco/idling dyno the drainer interval may not
 * fire — this post-commit attempt is the primary delivery, the drainer is the
 * backstop. Same shape as AqmSync.tryDeliverAfterCommit.
 */
/**
 * PE6 (FIN): skrót osobistego klucza agenta (SbAccess.AgentKeyHash) - tylko przy wpisie SB ACTIVE, inaczej null.
 * FIN wpuszcza nim agenta pracownika tak jak PS (sbAgentKeyAuth); sam klucz zostaje na komputerze osoby.
 */
async function currentSbAgentKeyHash(personId: number, conn?: mysql.PoolConnection): Promise<string | null> {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        "SELECT AgentKeyHash AS hash FROM SbAccess WHERE PersonId = ? AND StatusCode = 'ACTIVE'",
        conn,
        [personId]
    )) as { hash: string | null }[];
    return rows?.[0]?.hash ?? null;
}

/**
 * Bieżący dostęp do FIN (PersonAccounts.FinEnabled przy aktywnym koncie PS - „zalogowany w PS = zalogowany w FIN”)
 * i skrót klucza; bez konta w PS zostaje to, co we wpisie.
 */
async function withCurrentFinState(payload: any, personId: number, conn?: mysql.PoolConnection) {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        'SELECT FinEnabled AS fin, IsActive AS active FROM PersonAccounts WHERE PersonId = ?',
        conn,
        [personId]
    )) as { fin: number; active: number }[];
    const enabled = rows?.length ? Number(rows[0].fin) === 1 && Number(rows[0].active) === 1 : payload.enabled === true;
    return { ...payload, enabled, sbAgentKeyHash: enabled ? await currentSbAgentKeyHash(personId, conn) : null };
}

/**
 * EAG_FIN-5 (FIDman): skrót klucza tylko przy koncie włączonym we wpisie i w bieżącym stanie PS (FidmanEnabled przy
 * aktywnym koncie). `enabled` zostaje z wpisu - dotychczasowa droga włączania/wyłączania konta FIDmana bez zmian.
 */
async function withCurrentFidmanKey(payload: any, personId: number, conn?: mysql.PoolConnection) {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        'SELECT FidmanEnabled AS fidman, IsActive AS active FROM PersonAccounts WHERE PersonId = ?',
        conn,
        [personId]
    )) as { fidman: number; active: number }[];
    const allowed = payload.enabled === true && Number(rows?.[0]?.fidman) === 1 && Number(rows?.[0]?.active) === 1;
    return { ...payload, sbAgentKeyHash: allowed ? await currentSbAgentKeyHash(personId, conn) : null };
}

/** Jedno miejsce bieżącego stanu konta przy dostawie `user.upsert` - do FIN i do FIDmana. */
function withCurrentUserState(recipient: UserSyncRecipient, payload: any, personId: number, conn?: mysql.PoolConnection) {
    return recipient === 'fin'
        ? withCurrentFinState(payload, personId, conn)
        : withCurrentFidmanKey(payload, personId, conn);
}

/** Flaga dostępu odbiorcy w PersonAccounts; FIDman wymaga też aktywnego konta (jak PersonsController). */
const USER_REFRESH_GATE: Record<UserSyncRecipient, string> = {
    fin: 'FinEnabled = 1',
    fidman: 'FidmanEnabled = 1 AND IsActive = 1',
};

/**
 * PE6 (FIN) / EAG_FIN-5 (FIDman): zmiana w Dostępach SB (klucz agenta, blokada, odebranie, odblokowanie) dosyła
 * odbiorcy konto osoby z aktualnym skrótem klucza - tylko gdy osoba ma u niego dostęp (PersonAccounts.FinEnabled /
 * FidmanEnabled). Ta sama transakcja co zmiana SB (L8); dostawa po commicie. Dane, których odbiorca nie przyjmie,
 * nie blokują zmiany SB - ślad w logu.
 */
export async function enqueueFinUserRefresh(
    conn: mysql.PoolConnection,
    personId: number,
    loadSource: (conn: mysql.PoolConnection, personId: number) => Promise<FidmanUserSource | undefined>,
    recipient: UserSyncRecipient = 'fin',
): Promise<number | undefined> {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        `SELECT 1 AS flag FROM PersonAccounts WHERE PersonId = ? AND ${USER_REFRESH_GATE[recipient]}`,
        conn,
        [personId]
    )) as { flag: number }[];
    if (!rows?.length) return undefined;
    const source = await loadSource(conn, personId);
    if (!source) return undefined;
    const tag = recipient.toUpperCase();
    if (validateFidmanUserSource(source, recipient).length) {
        // Odebranie klucza nie może utknąć na danych osoby (np. za długie nazwisko po zmianie w PS): przy braku
        // aktywnego klucza wysyłamy imię i nazwisko przycięte do limitów FIN. Nowego klucza z takimi danymi nie wysyłamy.
        const clipped = {
            ...source,
            name: source.name?.slice(0, FIDMAN_USER_LIMITS.name),
            surname: source.surname?.slice(0, FIDMAN_USER_LIMITS.surname),
        };
        const revoking = (await currentSbAgentKeyHash(personId, conn)) === null;
        if (!revoking || validateFidmanUserSource(clipped, recipient).length) {
            console.error(`[${tag}] nie wysłano zmiany klucza agenta dla PersonId=${personId}: dane osoby nie spełniają kontraktu ${tag}.${revoking ? ` Klucz w ${tag} trzeba odebrać ręcznie.` : ''}`);
            return undefined;
        }
        return enqueueFidmanUserPush(clipped, true, conn, recipient);
    }
    return enqueueFidmanUserPush(source, true, conn, recipient);
}

/** Rola inspektora nadana osobie z własną firmą, która ma już włączonego FIDmana: jej konto musi stać się kontem inspektora. */
export async function enqueueFidmanInspectorRefresh(
    conn: mysql.PoolConnection,
    personId: number,
    loadSource: (conn: mysql.PoolConnection, personId: number) => Promise<FidmanUserSource | undefined>,
): Promise<number | undefined> {
    const source = await loadSource(conn, personId);
    if (!source || !inspectorFlag(source)) return undefined;
    return enqueueFinUserRefresh(conn, personId, async () => source, 'fidman');
}

export async function tryDeliverAfterCommit(outboxId: number): Promise<void> {
    try {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT Id, Kind, RefId, Payload, Status, Attempts, SkipReason
             FROM ${OUTBOX_TABLE} WHERE Id = ?`,
            undefined,
            [outboxId]
        )) as OutboxRow[];
        if (!rows?.length) return;
        await deliverOutboxRow(rows[0]);
    } catch (err) {
        // Swallow — the business write is already committed; push must never break it.
        console.error('[FidmanSync] tryDeliverAfterCommit error:', err);
    }
}

export type FidmanSyncStatus = {
    contractId: number;
    kind: FidmanKind;
    status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED' | 'NONE';
    skipReason: string | null;
    skipReasonLabel: string | null;
    lastError: string | null;
    attempts: number;
    updatedAt: string | null;
};

/** Human-readable meaning of a FIDman SkipReason, for the "awizo braków" UI. */
export function fidmanSkipReasonLabel(reason: string | null): string | null {
    switch (reason) {
        case 'SUPERSEDED':
            return 'Wpis zastąpiony nowszą migawką tego samego rodzaju (foldery albo lista osób kontraktu).';
        case 'NEEDS_DATA':
            return 'FIDman potrzebuje uzupełnienia danych umowy: daty rozpoczęcia i zakończenia, a dla nowej umowy innej niż Żółta także metody rozliczenia (ryczałt albo obmiar).';
        case 'NO_NIP':
            return 'Brak numeru NIP kontrahenta — FIDman nie może dopasować/utworzyć rekordu bez NIP.';
        // GLO-P1: powody pominięcia użytkownika (D-GLO-4 + GOOGLE_EMAIL_TAKEN z GLO-F3).
        // Żaden z nich nie jest awarią — to odmowa zgadywania po stronie FIDmana.
        case 'EMAIL_AMBIGUOUS':
            return 'W FIDmanie jest więcej niż jedno konto z tym adresem — FIDman nie zgaduje, do którego dowiązać osobę z PS.';
        case 'ENTITY_NOT_IN_FIDMAN':
            return 'Podmiotu tej osoby nie ma jeszcze w FIDmanie — wchodzi tam dopiero z umową Żółtą/Czerwoną.';
        case 'LAST_STARTUP_USER':
            return 'To ostatnie włączone konto administratora FIDmana — nie zostanie wyłączone.';
        case 'GOOGLE_EMAIL_TAKEN':
            return 'Ten adres Google należy już do innego konta w FIDmanie.';
        case 'ACCOUNT_NOT_FOR_INSPECTOR':
            return 'Konto z tym adresem należy w FIDmanie do innej firmy albo do administratora — FIDman nie zamienia go na konto inspektora.';
        // LMF wariant B: FIDman ma już nowszy komplet folderów umowy — starszy nie jest stosowany.
        case 'STALE_FOLDER_SET':
            return 'FIDman ma już nowszy komplet folderów tej umowy — starszy nie został zastosowany.';
        // ZK-2/ZK-3: to samo dla listy osób kontraktu.
        case 'STALE_PERSONNEL_SET':
            return 'FIDman ma już nowszą listę osób tej umowy — starsza nie została zastosowana.';
        default:
            return reason ? `Nieznany powód pominięcia: ${reason}` : null;
    }
}

/**
 * SYNC-P2 — read the most recent `contract.upsert` outbox row for a contract, for
 * the "synchronizacja do dopchnięcia" status badge on the contract list/card.
 * Returns status 'NONE' (no LastError/Attempts/reason) when the contract was never
 * enqueued (e.g. non-synced type, or created before P1 shipped).
 */
export async function getFidmanContractSyncStatus(
    contractId: number
): Promise<FidmanSyncStatus> {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        `SELECT Id, Status, SkipReason, LastError, Attempts, UpdatedAt
         FROM ${OUTBOX_TABLE}
         WHERE Kind = 'contract.upsert' AND RefId = ?
         ORDER BY Id DESC
         LIMIT 1`,
        undefined,
        [contractId]
    )) as any[];

    const row = rows?.[0];
    if (!row) {
        return {
            contractId,
            kind: 'contract.upsert',
            status: 'NONE',
            skipReason: null,
            skipReasonLabel: null,
            lastError: null,
            attempts: 0,
            updatedAt: null,
        };
    }
    return {
        contractId,
        kind: 'contract.upsert',
        status: row.Status,
        skipReason: row.SkipReason ?? null,
        skipReasonLabel: fidmanSkipReasonLabel(row.SkipReason ?? null),
        lastError: row.LastError ?? null,
        attempts: row.Attempts ?? 0,
        updatedAt: row.UpdatedAt ?? null,
    };
}

/**
 * SYNC-P2 — manual "dopchnij synchronizację" action: re-deliver the most recent
 * FAILED/SKIPPED `contract.upsert` outbox row for a contract using the SAME
 * `deliverOutboxRow` P1 uses (no reimplementation of the HTTP/status logic).
 *
 * Ponawia migawkę umowy, ale projekt odświeża z bazy (SPR-P).
 * Przypadek „umowa nie ma czego ponawiać" obsługuje `retryOrPushFidmanContract()`
 * niżej (WYK-2, zadanie 4); ta funkcja pozostaje wąska i zwraca wtedy `NOT_FOUND`.
 *
 * Uwaga historyczna: wcześniejszy komentarz w tym miejscu odrzucał przebudowę ładunku,
 * bo „dublowałaby logikę składania umowy z kontrolera". Powód wygasł — składa ją dziś
 * `src/scripts/fidman-backfill.ts` przez `ContractsController.find()` i tą samą cegłą
 * idzie router, więc druga ścieżka składania nie powstaje.
 */
export async function retryFidmanContractSync(
    contractId: number
): Promise<
    | { ok: true; status: FidmanSyncStatus }
    | { ok: false; reason: 'NOT_FOUND' }
> {
    const rows = (await ToolsDb.getQueryCallbackAsync(
        `SELECT Id, Kind, RefId, Payload, Status, Attempts, SkipReason
         FROM ${OUTBOX_TABLE}
         WHERE Kind = 'contract.upsert' AND RefId = ? AND Status IN ('FAILED', 'SKIPPED')
         ORDER BY Id DESC
         LIMIT 1`,
        undefined,
        [contractId]
    )) as OutboxRow[];

    const row = rows?.[0];
    if (!row) return { ok: false, reason: 'NOT_FOUND' };

    const project = await new ProjectRepository().findForContract(contractId);
    // Strony też z bazy: migawka sprzed poprawki strony mogła mieć taxNumber:null (SKIPPED/NO_NIP),
    // a ponowienie jej bez odświeżenia skończyłoby się tym samym pominięciem.
    const entities = collectContractEntities(await readContractPartiesForFidman(contractId));
    const payload = typeof row.Payload === 'string' ? JSON.parse(row.Payload) : row.Payload;
    row.Payload = { ...payload, project: buildProjectRef(project), entities };
    await ToolsDb.executeSQL(`UPDATE ${OUTBOX_TABLE} SET Payload = ? WHERE Id = ?`, [JSON.stringify(row.Payload), row.Id]);
    await deliverOutboxRow(row);
    return { ok: true, status: await getFidmanContractSyncStatus(contractId) };
}

/** Powód odmowy dopchnięcia — jedno gotowe zdanie po polsku, bo front wstawia je do alertu
 *  werbatim (ENVI.ProjectSite `src/Contracts/ContractsList/Modals/fidmanSyncService.ts`,
 *  `retryFidmanSync()` czyta wyłącznie `body.error`). Mówi o obu członach bramki naraz,
 *  bo `isFidmanSyncEligible()` jest koniunkcją: typ z allowlisty ORAZ znacznik. */
export const FIDMAN_NOT_ELIGIBLE_MESSAGE =
    'Umowa nie jest objęta synchronizacją z FIDmanem: włącz znacznik „Objęta synchronizacją" albo sprawdź typ umowy.';

export type FidmanPushOutcome =
    | { ok: true; status: FidmanSyncStatus }
    | { ok: false; reason: 'NOT_ELIGIBLE'; message: string };

/**
 * WYK-2 zadanie 4 — pełna akcja „dopchnij synchronizację", czyli warunek, pod którym
 * właściciel zgodził się na „nowa umowa domyślnie wykluczona" (`Q-WYK-1`).
 *
 * Trzy przypadki, w tej kolejności:
 *  1. umowa NIE przechodzi bramki (`isFidmanSyncEligible`) -> odmowa z powodem i ANI JEDNEGO
 *     zapisu: sprawdzenie stoi PRZED odczytem kolejki, bo martwe wiersze `FAILED` zastane
 *     na produkcji należały właśnie do umów wykluczonych (pomiar 2026-08-25: pięć z sześciu)
 *     i ponowienie któregoś odtworzyłoby umowę w FIDmanie — dokładnie to, czemu ten pack
 *     zapobiega. Tamte sześć zamknięto w `WYK-3`, ale bramka nie zależy od tego sprzątania:
 *     następny nieudany wiersz powstanie tak samo;
 *  2. jest wiersz `FAILED`/`SKIPPED` -> ponawiamy migawkę umowy z projektem z bazy;
 *  3. nie ma czego ponawiać (umowa nigdy nie poszła ALBO ostatnia wysyłka się udała)
 *     -> ładunek budowany od nowa z ŻYWEJ umowy przekazanej przez wywołującego.
 *
 * Funkcja jest liściem: dostaje gotowy obiekt umowy razem ze stronami i sama nie sięga
 * po `ContractsController` — kierunek zależności kontroler -> moduł syncu zostaje
 * jednostronny (zob. `ContractsController.ts`, import `enqueueFidmanContractPush`).
 * Umowę składa wywołujący, tą samą cegłą co `src/scripts/fidman-backfill.ts`.
 */
export async function retryOrPushFidmanContract(
    contract: AnyContract
): Promise<FidmanPushOutcome> {
    if (!isFidmanSyncEligible(contract)) {
        return {
            ok: false,
            reason: 'NOT_ELIGIBLE',
            message: FIDMAN_NOT_ELIGIBLE_MESSAGE,
        };
    }

    const contractId = (contract as any).id as number;

    const retried = await retryFidmanContractSync(contractId);
    if (retried.ok) {
        // Umowa została ponowiona; personel liczymy z bieżących ról, nie z dawnej migawki.
        const folderIds = await ToolsDb.transaction<number[]>(async (conn) => {
            await lockFidmanFoldersContracts([contractId], conn);
            await enqueueFidmanPersonnelPush(contractId, conn);
            // Ręczne dopchnięcie wymusza komplet, także gdy ostatni wpis jest SENT i identyczny.
            return enqueueFidmanFoldersForContracts([contractId], conn, true);
        });
        await deliverFidmanFoldersAfterCommit(folderIds);
        return retried;
    }

    const folderIds: number[] = [];
    const outboxId = await ToolsDb.transaction<number>(async (conn) =>
        enqueueFidmanContractPush(contract, conn, folderIds, true)
    );
    await tryDeliverAfterCommit(outboxId);
    await deliverFidmanFoldersAfterCommit(folderIds);
    return { ok: true, status: await getFidmanContractSyncStatus(contractId) };
}

/**
 * Drain PENDING/FAILED rows (SKIPPED rows are left alone — they need a source-data
 * fix, not a re-send). Re-sends each with simple attempt-based backoff.
 * Intended to be called on an interval. Never throws.
 */
export async function drainFidmanOutbox(options?: {
    batchSize?: number;
    maxAttempts?: number;
}): Promise<{
    sent: number;
    failed: number;
    skipped: number;
    processed: number;
}> {
    const batchSize = options?.batchSize ?? 50;
    const maxAttempts = options?.maxAttempts ?? FIDMAN_OUTBOX_MAX_ATTEMPTS;

    const summary = { sent: 0, failed: 0, skipped: 0, processed: 0 };

    try {
        const rows = (await ToolsDb.getQueryCallbackAsync(
            `SELECT Id, Kind, RefId, Payload, Status, Attempts, SkipReason
             FROM ${OUTBOX_TABLE}
             WHERE Status IN ('PENDING', 'FAILED') AND Attempts < ?
             ORDER BY Id ASC
             LIMIT ?`,
            undefined,
            [maxAttempts, batchSize]
        )) as OutboxRow[];

        for (const row of rows ?? []) {
            const result = await deliverOutboxRow(row);
            if (result === null) continue;
            summary.processed += 1;
            if (result === 'SENT') summary.sent += 1;
            else if (result === 'SKIPPED') summary.skipped += 1;
            else summary.failed += 1;
        }
    } catch (err) {
        console.error('[FidmanSync] drainFidmanOutbox error:', err);
    }

    return summary;
}

export type FidmanNipGapEntity = {
    entityId: number;
    name: string | null;
    taxNumber: string | null;
    /** Synced-type contracts (this allowlist, non-Archiwalny) where this entity is a party. */
    contractIds: number[];
    reason: 'NO_NIP';
    reasonLabel: string | null;
};

export type FidmanNeedsDataContract = {
    contractId: number;
    number: string | null;
    name: string | null;
    reason: 'NEEDS_DATA';
    reasonLabel: string | null;
};

export type FidmanNipGapReport = {
    noNip: FidmanNipGapEntity[];
    needsData: FidmanNeedsDataContract[];
};

/**
 * SYNC-P3 — "awizowanie braków": read-only gap list for the same scope as the
 * B1 backfill (TypeId allowlist, Status <> 'Archiwalny'):
 *  - noNip: distinct entities that are a party of ≥1 synced-type contract and
 *    whose TaxNumber does not pass isValidNipChecksum (missing or malformed).
 *  - needsData: synced-type contracts missing StartDate or EndDate.
 * Reuses the type-id allowlist helper (typeIdInClause) and the P2 skip-reason
 * label (fidmanSkipReasonLabel) — no new screen, this is the data source for
 * whatever surface (badge/list) wants to render it.
 */
export async function getFidmanNipGapReport(): Promise<FidmanNipGapReport> {
    const { clause, ids } = typeIdInClause();
    if (ids.length === 0) return { noNip: [], needsData: [] };

    const entityRows = (await ToolsDb.getQueryCallbackAsync(
        `SELECT ce.EntityId AS entityId, e.Name AS name, e.TaxNumber AS taxNumber,
                ce.ContractId AS contractId
         FROM Contracts_Entities ce
         JOIN Contracts c ON c.Id = ce.ContractId
         JOIN Entities e ON e.Id = ce.EntityId
         WHERE c.TypeId IN (${clause}) AND c.Status <> 'Archiwalny'`,
        undefined,
        ids
    )) as {
        entityId: number;
        name: string | null;
        taxNumber: string | null;
        contractId: number;
    }[];

    const byEntity = new Map<number, FidmanNipGapEntity>();
    for (const row of entityRows ?? []) {
        if (isValidNipChecksum(row.taxNumber)) continue;
        const existing = byEntity.get(row.entityId);
        if (existing) {
            existing.contractIds.push(row.contractId);
        } else {
            byEntity.set(row.entityId, {
                entityId: row.entityId,
                name: row.name,
                taxNumber: row.taxNumber,
                contractIds: [row.contractId],
                reason: 'NO_NIP',
                reasonLabel: fidmanSkipReasonLabel('NO_NIP'),
            });
        }
    }

    const contractRows = (await ToolsDb.getQueryCallbackAsync(
        `SELECT Id AS contractId, Number AS number, Name AS name
         FROM Contracts
         WHERE TypeId IN (${clause}) AND Status <> 'Archiwalny'
           AND (StartDate IS NULL OR EndDate IS NULL
                OR (SettlementMethod IS NULL AND TypeId <> ${YELLOW_CONTRACT_TYPE_ID} AND FidmanContractId IS NULL))`,
        undefined,
        ids
    )) as { contractId: number; number: string | null; name: string | null }[];

    return {
        noNip: [...byEntity.values()],
        needsData: (contractRows ?? []).map((row) => ({
            ...row,
            reason: 'NEEDS_DATA' as const,
            reasonLabel: fidmanSkipReasonLabel('NEEDS_DATA'),
        })),
    };
}
