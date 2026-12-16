import ToolsDb from '../tools/ToolsDb';
import mysql from 'mysql2/promise';
import { MailboxAssigneeRow, mailboxAssigneeRows, MailboxOwnerRow } from './mailboxAccessPolicy';
import ProjectAssignmentRepository from '../persons/projectAssignments/ProjectAssignmentRepository';
import SbAccessValidator from '../sbAccess/SbAccessValidator';

export type AddressChangeStatus = 'IN_PROGRESS' | 'UNCLEAR' | 'DONE';
/** Ostatni zakończony krok zmiany adresu (kolejność = kolejność wykonania). */
export const ADDRESS_CHANGE_STEPS = ['REQUESTED', 'CREATING', 'ACCOUNT_CREATED', 'REDIRECTED', 'COPIED', 'VERIFIED',
    'SWITCHED', 'OLD_LOCKED', 'OLD_DELETED'] as const;
export type CleanupStatus = 'IN_PROGRESS' | 'UNCLEAR' | 'DONE';
export type AddressChangeStep = typeof ADDRESS_CHANGE_STEPS[number];

/** Jedna zmiana adresu skrzynki (historia adresów). */
export interface AddressChange {
    id: number;
    mailboxId: number;
    oldAddress: string;
    newAddress: string;
    statusCode: AddressChangeStatus;
    step: AddressChangeStep;
    /** Wersja hasła zarządzanego w chwili zlecenia; zmiana w trakcie = do wyjaśnienia. */
    passwordVersion: number | null;
    /** JSON: UIDVALIDITY folderów starego konta z chwili kopiowania. */
    copyState: string | null;
    /** Usunięcie starego konta to osobna czynność po przełączeniu: NULL = nie zlecono. */
    cleanupStatus: CleanupStatus | null;
    cleanupDetail: string | null;
    detail: string | null;
    requestedByPersonId: number | null;
    startedAt: Date;
    updatedAt: Date;
    finishedAt: Date | null;
}

const CHANGE_COLUMNS = `Id AS id, MailboxId AS mailboxId, OldAddress AS oldAddress, NewAddress AS newAddress, StatusCode AS statusCode,
    Step AS step, PasswordVersion AS passwordVersion, CopyState AS copyState, CleanupStatus AS cleanupStatus, CleanupDetail AS cleanupDetail, Detail AS detail, RequestedByPersonId AS requestedByPersonId, StartedAt AS startedAt, UpdatedAt AS updatedAt, FinishedAt AS finishedAt`;

export type AgentCopyStatus = 'PENDING' | 'SET' | 'NONE';

/** Posiadacz hasła zarządzanego z faktami do reguły dostępu (bez haseł). */
export interface MailboxHolderRow {
    mailboxId: number;
    personId: number;
    version: number;
    statusCode: string | null;
    isActive: boolean;
    systemRoleName: string | null;
    manualCodes: string[];
}

/** Skrzynka poczty ze spisu PS (plan MBX); bez haseł. */
export interface MailboxRecord {
    id?: number;
    code: string;
    address: string;
    projectId: number | null;
    contractId: number | null;
    createdByPersonId?: number | null;
    statusCode: string;
    lastError?: string | null;
    agentCopyStatus: AgentCopyStatus;
    agentCopyLastError: string | null;
    /** null albo brak = PS nie zna hasła tej skrzynki (SKO-2). */
    passwordVersion?: number | null;
    /** Wersja hasła, której zmiana jest w toku (zapisana przed zmianą na serwerze); NULL = brak rotacji w toku. */
    passwordRotationTarget?: number | null;
    allEmployees?: boolean;
}

const COLUMNS = `Id AS id, Code AS code, Address AS address, ProjectId AS projectId,
    ContractId AS contractId, CreatedByPersonId AS createdByPersonId, StatusCode AS statusCode, LastError AS lastError,
    AgentCopyStatus AS agentCopyStatus, AgentCopyLastError AS agentCopyLastError,
    PasswordVersion AS passwordVersion, PasswordRotationTarget AS passwordRotationTarget, AllEmployees AS allEmployees`;

const record = (row: any): MailboxRecord => ({ ...row, allEmployees: !!row.allEmployees });

export default class MailboxRepository {
    /**
     * Skrzynki z osobami przypisanymi według reguły projectMembership (mailboxAssigneeRows).
     * Kto z tego ma dostęp, rozstrzyga `personMailboxes` - tu tylko odczyt.
     */
    async findWithAssignees(includePending = false): Promise<MailboxAssigneeRow[]> {
        const [mailboxes, edges] = await Promise.all([
            this.findOwners(includePending),
            ProjectAssignmentRepository.findMembership(),
        ]);
        return mailboxAssigneeRows(mailboxes, edges);
    }

    /** Skrzynki z właścicielem (projekt albo kontrakt) - wejście reguły mailboxAssigneeRows. */
    async findOwners(includePending = false): Promise<MailboxOwnerRow[]> {
        return ((await ToolsDb.getQueryCallbackAsync(
            `SELECT m.Code AS code, m.Address AS address, m.ContractId AS contractId,
                COALESCE(c.ProjectOurId, p.OurId) AS projectOurId, m.AllEmployees AS allEmployees,
                m.PasswordVersion AS passwordVersion
            FROM Mailboxes m
            LEFT JOIN Contracts c ON c.Id = m.ContractId
            LEFT JOIN Projects p ON p.Id = m.ProjectId
            WHERE m.StatusCode IN (${includePending ? "'ACTIVE', 'PENDING'" : "'ACTIVE'"})`,
        )) as any[]).map((row): MailboxOwnerRow => ({ ...row, allEmployees: !!row.allEmployees }));
    }

    async find(): Promise<MailboxRecord[]> {
        return ((await ToolsDb.getQueryCallbackAsync(
            `SELECT ${COLUMNS}
            FROM Mailboxes ORDER BY Code`,
        )) as any[]).map(record);
    }

    async get(id: number, conn?: mysql.PoolConnection, lock = false): Promise<MailboxRecord | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${COLUMNS} FROM Mailboxes WHERE Id = ?${lock ? ' FOR UPDATE' : ''}`, conn, [id],
        ) as any[];
        return rows[0] && record(rows[0]);
    }

    async forOwner(projectId: number | null, contractId: number | null): Promise<MailboxRecord | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${COLUMNS} FROM Mailboxes WHERE ${contractId ? 'ContractId' : 'ProjectId'} = ?`,
            undefined, [contractId ?? projectId],
        ) as any[];
        return rows[0] && record(rows[0]);
    }

    /** Jedna reguła zajętości adresu: aktualny adres, kod (gdy podany), dawne i oczekujące adresy ze zmian adresu. */
    async addressExists(address: string, code: string | null, conn?: mysql.PoolConnection): Promise<boolean> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT Id FROM Mailboxes WHERE Address = ? OR Code = ?
             UNION ALL SELECT Id FROM MailboxAddressChanges WHERE OldAddress = ? OR NewAddress = ?`,
            conn, [address, code ?? '', address, address],
        ) as any[];
        return rows.length > 0;
    }

    async reserve(address: string, code: string, projectId: number | null, contractId: number | null, createdByPersonId: number | null, conn?: mysql.PoolConnection): Promise<MailboxRecord> {
        const result = await ToolsDb.executeSQL(
            `INSERT INTO Mailboxes (Code, Address, ProjectId, ContractId, CreatedByPersonId, StatusCode)
             VALUES (?, ?, ?, ?, ?, 'PENDING')`, [code, address, projectId, contractId, createdByPersonId], conn,
        );
        return { id: result.insertId, code, address, projectId, contractId, createdByPersonId, statusCode: 'PENDING', lastError: null,
            agentCopyStatus: 'PENDING', agentCopyLastError: null, passwordVersion: null, allEmployees: false };
    }

    /** Istniejąca skrzynka ogólnofirmowa dopisana do spisu: od razu ACTIVE, bez kopii, hasła PS nie zna. */
    async addGeneral(address: string, code: string, createdByPersonId: number | null): Promise<MailboxRecord> {
        const result = await ToolsDb.executeSQL(
            `INSERT INTO Mailboxes (Code, Address, CreatedByPersonId, StatusCode, AgentCopyStatus)
             VALUES (?, ?, ?, 'ACTIVE', 'NONE')`, [code, address, createdByPersonId],
        );
        return { id: result.insertId, code, address, projectId: null, contractId: null, createdByPersonId, statusCode: 'ACTIVE', lastError: null,
            agentCopyStatus: 'NONE', agentCopyLastError: null, passwordVersion: null, allEmployees: false };
    }

    async setAllEmployees(id: number, allEmployees: boolean): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET AllEmployees = ? WHERE Id = ?', [allEmployees ? 1 : 0, id]);
    }

    /** Rotacja hasła do wersji `target` w toku (zapis przed zmianą na serwerze poczty). */
    async startRotation(id: number, target: number, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET PasswordRotationTarget = ? WHERE Id = ?', [target, id], conn);
    }

    /** Nowa wersja hasła (zamyka rotację w toku); posiadacze starszych wersji przestają być posiadaczami. */
    async setPasswordVersion(id: number, version: number, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET PasswordVersion = ?, PasswordRotationTarget = NULL WHERE Id = ?', [version, id], conn);
        await ToolsDb.executeSQL('DELETE FROM MailboxPasswordHolders WHERE MailboxId = ? AND Version < ?', [id, version], conn);
    }

    async setHolder(conn: mysql.PoolConnection, mailboxId: number, personId: number, version: number): Promise<void> {
        await ToolsDb.executeSQL(
            `INSERT INTO MailboxPasswordHolders (MailboxId, PersonId, Version) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE Version = VALUES(Version)`, [mailboxId, personId, version], conn);
    }

    async holderVersions(personId: number): Promise<Map<number, number>> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            'SELECT MailboxId AS mailboxId, Version AS version FROM MailboxPasswordHolders WHERE PersonId = ?', undefined, [personId],
        ) as { mailboxId: number; version: number }[];
        return new Map(rows.map(row => [row.mailboxId, row.version]));
    }

    /** Wszyscy posiadacze z tym, co rozstrzyga ich dostęp dziś: wpis SB, konto PS, rola, wyjątki ręczne. */
    async holders(): Promise<MailboxHolderRow[]> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT h.MailboxId AS mailboxId, h.PersonId AS personId, h.Version AS version,
                s.StatusCode AS statusCode, s.Levels AS levels, pa.IsActive AS isActive, sr.Name AS systemRoleName
            FROM MailboxPasswordHolders h
            LEFT JOIN SbAccess s ON s.PersonId = h.PersonId
            LEFT JOIN PersonAccounts pa ON pa.PersonId = h.PersonId
            LEFT JOIN SystemRoles sr ON sr.Id = pa.SystemRoleId`,
        ) as any[];
        return rows.map(({ levels, isActive, ...row }) => ({
            ...row, isActive: !!isActive, manualCodes: SbAccessValidator.levelsFromDb(levels).mail,
        }));
    }

    async setState(id: number, status: string, lastError: string | null, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET StatusCode = ?, LastError = ? WHERE Id = ?',
            [status, lastError, id], conn);
    }

    async setAgentCopyState(id: number, status: AgentCopyStatus, lastError: string | null, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET AgentCopyStatus = ?, AgentCopyLastError = ? WHERE Id = ?',
            [status, lastError, id], conn);
    }

    async project(ourId: string): Promise<{ id: number; ourId: string } | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            'SELECT Id AS id, OurId AS ourId FROM Projects WHERE OurId = ?', undefined, [ourId],
        ) as any[];
        return rows[0];
    }

    async contract(id: number, conn?: mysql.PoolConnection): Promise<{ id: number; projectId: number; projectOurId: string; ourId: string } | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT c.Id AS id, p.Id AS projectId, p.OurId AS projectOurId, o.OurId AS ourId
             FROM Contracts c JOIN Projects p ON p.OurId = c.ProjectOurId
             LEFT JOIN OurContractsData o ON o.Id = c.Id WHERE c.Id = ?`, conn, [id],
        ) as any[];
        return rows[0];
    }

    async moveToProject(id: number, projectId: number, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL('UPDATE Mailboxes SET ContractId = NULL, ProjectId = ? WHERE Id = ?', [projectId, id], conn);
    }

    async openChange(mailboxId: number, conn?: mysql.PoolConnection): Promise<AddressChange | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${CHANGE_COLUMNS} FROM MailboxAddressChanges WHERE MailboxId = ? AND StatusCode <> 'DONE' ORDER BY Id DESC LIMIT 1`,
            conn, [mailboxId]) as AddressChange[];
        return rows[0];
    }

    /**
     * Stare konta zachowane po zmianach adresu (zmiana zakończona, konto nigdy nie usunięte): każde z nich ma to samo hasło
     * zarządzane co skrzynka, więc zmiana hasła musi objąć także je.
     */
    async keptOldAddresses(mailboxId: number, conn?: mysql.PoolConnection): Promise<string[]> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT DISTINCT OldAddress AS oldAddress FROM MailboxAddressChanges
             WHERE MailboxId = ? AND StatusCode = 'DONE' AND (CleanupStatus IS NULL OR CleanupStatus <> 'DONE') ORDER BY OldAddress`,
            conn, [mailboxId]) as { oldAddress: string }[];
        return rows.map(row => row.oldAddress);
    }

    async change(id: number, conn?: mysql.PoolConnection): Promise<AddressChange | undefined> {
        const rows = await ToolsDb.getQueryCallbackAsync(
            `SELECT ${CHANGE_COLUMNS} FROM MailboxAddressChanges WHERE Id = ?`, conn, [id]) as AddressChange[];
        return rows[0];
    }

    async history(mailboxId: number): Promise<AddressChange[]> {
        return await ToolsDb.getQueryCallbackAsync(
            `SELECT ${CHANGE_COLUMNS} FROM MailboxAddressChanges WHERE MailboxId = ? ORDER BY Id DESC`, undefined, [mailboxId]) as AddressChange[];
    }

    /** Unikalny indeks na NewAddress rezerwuje adres docelowy; kolizja = ER_DUP_ENTRY. */
    async insertChange(mailboxId: number, oldAddress: string, newAddress: string, personId: number | null,
        passwordVersion: number | null, conn: mysql.PoolConnection): Promise<number> {
        const result = await ToolsDb.executeSQL(
            `INSERT INTO MailboxAddressChanges (MailboxId, OldAddress, NewAddress, RequestedByPersonId, PasswordVersion) VALUES (?, ?, ?, ?, ?)`,
            [mailboxId, oldAddress, newAddress, personId, passwordVersion], conn);
        return result.insertId;
    }

    /** Zapis kroku, stanu, opisu albo stanu kopii; każdy zapis odnawia czas postępu. */
    async updateChange(id: number, patch: { step?: AddressChangeStep; statusCode?: AddressChangeStatus; detail?: string | null;
        copyState?: string | null; finished?: boolean; cleanupStatus?: CleanupStatus | null;
        cleanupDetail?: string | null; cleanupRequestedByPersonId?: number | null; unlessDone?: boolean }, conn?: mysql.PoolConnection): Promise<void> {
        const sets = ['UpdatedAt = NOW()'];
        const values: any[] = [];
        for (const [column, value] of [['Step', patch.step], ['StatusCode', patch.statusCode], ['Detail', patch.detail], ['CopyState', patch.copyState],
            ['CleanupStatus', patch.cleanupStatus], ['CleanupDetail', patch.cleanupDetail], ['CleanupRequestedByPersonId', patch.cleanupRequestedByPersonId]] as const)
            if (value !== undefined) { sets.push(`${column} = ?`); values.push(value); }
        if (patch.finished) sets.push('FinishedAt = NOW()');
        // unlessDone: zapis błędu nie może zmienić rekordu, który w bazie ma już DONE (np. po utracie potwierdzenia COMMIT).
        await ToolsDb.executeSQL(`UPDATE MailboxAddressChanges SET ${sets.join(', ')} WHERE Id = ?${patch.unlessDone ? " AND StatusCode <> 'DONE'" : ''}`, [...values, id], conn);
    }

    /** Nowy adres skrzynki; Id, Code i wersja hasła bez zmian; skrzynka zarządzana nie ma kopii dla agenta. */
    async setAddress(id: number, address: string, conn: mysql.PoolConnection): Promise<void> {
        await ToolsDb.executeSQL(`UPDATE Mailboxes SET Address = ?, AgentCopyStatus = 'NONE', AgentCopyLastError = NULL WHERE Id = ?`,
            [address, id], conn);
    }

    /** Blokada nazwana `mailbox-address:<id>` trzymana na osobnym połączeniu do czasu releaseRunLock (albo jego zerwania). */
    async acquireRunLock(mailboxId: number): Promise<mysql.PoolConnection | null> {
        const conn = await ToolsDb.pool.getConnection();
        try {
            const [rows] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [`mailbox-address:${mailboxId}`]) as any;
            if (rows[0].got === 1) return conn;
        } catch (error) { conn.release(); throw error; }
        conn.release();
        return null;
    }

    /**
     * Wspólna rezerwacja adresu (zakładanie skrzynki, dopisanie ogólnofirmowej, zmiana adresu): blokada nazwana na OSOBNYM połączeniu,
     * zdejmowana dopiero po zatwierdzeniu (albo wycofaniu) transakcji wywołującego - zob. withAddressLock. null = zajęta ponad 10 s.
     */
    async acquireAddressLock(address: string): Promise<mysql.PoolConnection | null> {
        const conn = await ToolsDb.pool.getConnection();
        try {
            const [rows] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [`mailbox-addr:${address}`]) as any;
            if (rows[0].got === 1) return conn;
        } catch (error) { conn.release(); throw error; }
        conn.release();
        return null;
    }

    async releaseAddressLock(conn: mysql.PoolConnection, address: string): Promise<void> {
        try { await conn.query('SELECT RELEASE_LOCK(?)', [`mailbox-addr:${address}`]); }
        finally { conn.release(); }
    }

    async releaseRunLock(conn: mysql.PoolConnection, mailboxId: number): Promise<void> {
        try { await conn.query('SELECT RELEASE_LOCK(?)', [`mailbox-address:${mailboxId}`]); }
        finally { conn.release(); }
    }

    async isRunning(mailboxId: number): Promise<boolean> {
        const rows = await ToolsDb.getQueryCallbackAsync('SELECT IS_USED_LOCK(?) AS used', undefined, [`mailbox-address:${mailboxId}`]) as any[];
        return rows[0].used !== null;
    }

    /** Świadomy wybór "kontrakt bez własnej skrzynki". */
    async optOutContract(contractId: number, personId: number | null): Promise<void> {
        await ToolsDb.executeSQL('INSERT IGNORE INTO ContractMailboxOptOuts (ContractId, PersonId) VALUES (?, ?)', [contractId, personId]);
    }

    async contractOptedOut(contractId: number): Promise<boolean> {
        const rows = await ToolsDb.getQueryCallbackAsync('SELECT ContractId FROM ContractMailboxOptOuts WHERE ContractId = ?', undefined, [contractId]) as any[];
        return rows.length > 0;
    }
}
