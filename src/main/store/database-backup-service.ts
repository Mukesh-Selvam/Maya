import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { CURRENT_SCHEMA_VERSION, migrateDatabaseFile } from './database'

const BACKUP_NAME_PATTERN =
  /^orbit-backup-(?:pre-restore-)?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f-]{36}\.sqlite$/
const RETENTION_DAYS_SCHEMA = { min: 1, max: 3650 }

export type DatabaseBackupCheckpoint =
  | 'restore-confirmed'
  | 'services-quiesced'
  | 'pre-restore-backup-created'
  | 'restore-source-validated'
  | 'restore-stage-created'
  | 'restore-stage-migrated'
  | 'live-database-ready'
  | 'live-files-parked'
  | 'restored-file-installed'
  | 'services-reopened'
  | 'restored-database-validated'

export interface DatabaseBackupEntry {
  name: string
  sizeBytes: number
  modifiedAt: string
  retentionDate: string
  retentionEligible: boolean
  schemaVersion: number | null
}

export interface DatabaseRestoreResult {
  backupName: string
  preRestoreBackupName: string
}

export interface DatabaseBackupServiceOptions {
  databasePath: string
  backupDirectory: string
  confirmRestore: (backupName: string) => Promise<boolean>
  quiesceAndClose: () => Promise<void>
  reopenAndResume: () => Promise<void>
  now?: () => Date
  applyCurrentUserOnlyAcl?: (path: string, directory: boolean) => Promise<void>
  onCheckpoint?: (checkpoint: DatabaseBackupCheckpoint) => void | Promise<void>
}

interface ParkedFiles {
  livePath: string
  previousPath: string
  walPath: string
  previousWalPath: string
  shmPath: string
  previousShmPath: string
}

export class DatabaseBackupService {
  private readonly now: () => Date
  private readonly applyAcl: (path: string, directory: boolean) => Promise<void>
  private readonly databasePath: string
  private readonly backupDirectory: string

  constructor(private readonly options: DatabaseBackupServiceOptions) {
    this.now = options.now ?? (() => new Date())
    this.applyAcl = options.applyCurrentUserOnlyAcl ?? applyCurrentUserOnlyAcl
    this.databasePath = resolve(options.databasePath)
    this.backupDirectory = resolve(options.backupDirectory)
  }

  async createBackup(): Promise<DatabaseBackupEntry> {
    return this.createBackupFile(false)
  }

  private async createBackupFile(preRestore: boolean): Promise<DatabaseBackupEntry> {
    await this.ensureBackupDirectory()
    const destination = this.newBackupPath(preRestore)
    const staging = join(this.backupDirectory, `.backup-stage-${randomUUID()}.sqlite`)

    try {
      await createSqliteBackup(this.databasePath, staging)
      await sanitizeAndValidateDatabase(staging)
      await this.applyAcl(staging, false)
      await rename(staging, destination)
      await this.applyAcl(destination, false)
      return this.toEntry(destination, RETENTION_DAYS_SCHEMA.max)
    } catch (error) {
      try {
        await removeSqliteFiles(staging)
        await removeSqliteFiles(destination)
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Backup failed and staging cleanup failed.',
          {
            cause: cleanupError
          }
        )
      }
      const causeMessage = error instanceof Error ? error.message : 'Unknown backup failure.'
      throw new Error(`Database backup failed: ${causeMessage}`, { cause: error })
    }
  }

  async listBackups(retentionDays: number): Promise<DatabaseBackupEntry[]> {
    if (
      !Number.isInteger(retentionDays) ||
      retentionDays < RETENTION_DAYS_SCHEMA.min ||
      retentionDays > RETENTION_DAYS_SCHEMA.max
    ) {
      throw new Error(
        `Backup retention must be between ${RETENTION_DAYS_SCHEMA.min} and ${RETENTION_DAYS_SCHEMA.max} days.`
      )
    }

    await this.ensureBackupDirectory()
    const entries = await readdir(this.backupDirectory, { withFileTypes: true })
    const backups: DatabaseBackupEntry[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !BACKUP_NAME_PATTERN.test(entry.name)) continue
      backups.push(await this.toEntry(join(this.backupDirectory, entry.name), retentionDays))
    }
    return backups.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
  }

  async deleteBackup(name: string): Promise<void> {
    const path = this.resolveBackupPath(name)
    await assertRegularFile(path)
    await removeSqliteFiles(path)
  }

  async restoreBackup(backupName: string): Promise<DatabaseRestoreResult> {
    const sourcePath = this.resolveBackupPath(backupName)
    await assertRegularFile(sourcePath)
    const sourceVersion = await validateDatabase(sourcePath)
    if (sourceVersion > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `This backup uses database schema ${sourceVersion}, newer than this app supports (${CURRENT_SCHEMA_VERSION}).`
      )
    }
    if (!(await this.options.confirmRestore(backupName))) {
      throw new Error('Database restore was not confirmed.')
    }
    await this.checkpoint('restore-confirmed')

    let servicesClosed = false
    let lifecycleQuiesced = false
    let installed = false
    let parked: ParkedFiles | null = null
    let stagedPath: string | null = null
    const operationId = randomUUID()
    const previousPath = `${this.databasePath}.restore-previous-${operationId}`
    const previousWalPath = `${previousPath}-wal`
    const previousShmPath = `${previousPath}-shm`
    const failedPath = `${this.databasePath}.restore-failed-${operationId}`
    const failedWalPath = `${failedPath}-wal`
    const failedShmPath = `${failedPath}-shm`
    let preRestoreBackupName = ''

    try {
      await this.options.quiesceAndClose()
      servicesClosed = true
      lifecycleQuiesced = true
      await this.checkpoint('services-quiesced')

      const preRestoreBackup = await this.createBackupFile(true)
      preRestoreBackupName = preRestoreBackup.name
      await this.checkpoint('pre-restore-backup-created')

      const validatedVersion = await validateDatabase(sourcePath)
      if (validatedVersion !== sourceVersion) {
        throw new Error('The selected backup changed while restore was being prepared.')
      }
      await this.checkpoint('restore-source-validated')

      stagedPath = join(this.backupDirectory, `.restore-stage-${operationId}.sqlite`)
      await createSqliteBackup(sourcePath, stagedPath)
      await sanitizeAndValidateDatabase(stagedPath)
      await this.checkpoint('restore-stage-created')

      migrateDatabaseFile(stagedPath)
      await prepareDatabaseForReplacement(stagedPath)
      const stagedVersion = await validateDatabase(stagedPath)
      if (stagedVersion !== CURRENT_SCHEMA_VERSION) {
        throw new Error('The staged database did not reach the current schema version.')
      }
      await this.applyAcl(stagedPath, false)
      await this.checkpoint('restore-stage-migrated')

      await prepareDatabaseForReplacement(this.databasePath)
      await this.checkpoint('live-database-ready')
      parked = {
        livePath: this.databasePath,
        previousPath,
        walPath: `${this.databasePath}-wal`,
        previousWalPath,
        shmPath: `${this.databasePath}-shm`,
        previousShmPath
      }
      await parkExistingFiles(parked, this.applyAcl)
      await this.checkpoint('live-files-parked')

      await rename(stagedPath, this.databasePath)
      stagedPath = null
      installed = true
      await this.checkpoint('restored-file-installed')

      servicesClosed = false
      await this.options.reopenAndResume()
      await this.checkpoint('services-reopened')

      const installedVersion = await validateDatabase(this.databasePath)
      if (installedVersion !== CURRENT_SCHEMA_VERSION) {
        throw new Error('The restored live database has an unexpected schema version.')
      }
      await this.checkpoint('restored-database-validated')

      await removeParkedFiles(parked)
      return { backupName, preRestoreBackupName }
    } catch (error) {
      const rollbackErrors: unknown[] = []
      if (!servicesClosed) {
        try {
          await this.options.quiesceAndClose()
          servicesClosed = true
          lifecycleQuiesced = true
        } catch (closeError) {
          rollbackErrors.push(closeError)
        }
      }

      if (installed && servicesClosed) {
        try {
          await moveExistingFilesToFailedLocation(
            this.databasePath,
            failedPath,
            failedWalPath,
            failedShmPath
          )
        } catch (parkError) {
          rollbackErrors.push(parkError)
        }
      }

      if (parked && servicesClosed) {
        try {
          await restoreParkedFiles(parked)
        } catch (restoreError) {
          rollbackErrors.push(restoreError)
        }
      }

      if (lifecycleQuiesced && servicesClosed) {
        try {
          servicesClosed = false
          await this.options.reopenAndResume()
          await validateDatabase(this.databasePath)
        } catch (reopenError) {
          rollbackErrors.push(reopenError)
        }
      }

      if (stagedPath) {
        try {
          await removeSqliteFiles(stagedPath)
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError)
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Database restore failed and rollback was incomplete. A pre-restore backup was created${preRestoreBackupName ? ` (${preRestoreBackupName})` : ''}.`,
          { cause: error }
        )
      }
      const causeMessage = error instanceof Error ? error.message : 'Unknown restore failure.'
      throw new Error(
        `Database restore failed: ${causeMessage}${preRestoreBackupName ? `. A pre-restore backup was created (${preRestoreBackupName})` : ''}.`,
        { cause: error }
      )
    }
  }

  private async ensureBackupDirectory(): Promise<void> {
    await mkdir(this.backupDirectory, { recursive: true })
    const info = await lstat(this.backupDirectory)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('The backup location must be a real directory.')
    }
    await this.applyAcl(this.backupDirectory, true)
  }

  private newBackupPath(preRestore: boolean): string {
    const timestamp = this.now().toISOString().replace(/[:.]/g, '-')
    const prefix = preRestore ? 'orbit-backup-pre-restore' : 'orbit-backup'
    return join(this.backupDirectory, `${prefix}-${timestamp}-${randomUUID()}.sqlite`)
  }

  private resolveBackupPath(name: string): string {
    if (basename(name) !== name || !BACKUP_NAME_PATTERN.test(name)) {
      throw new Error('The selected backup name is invalid.')
    }
    const path = resolve(this.backupDirectory, name)
    if (dirname(path) !== this.backupDirectory) {
      throw new Error('The selected backup is outside the backup directory.')
    }
    return path
  }

  private async toEntry(path: string, retentionDays: number): Promise<DatabaseBackupEntry> {
    const details = await stat(path)
    const retentionDate = new Date(details.mtimeMs + retentionDays * 24 * 60 * 60 * 1000)
    const database = new Database(path, { readonly: true, fileMustExist: true })
    let schemaVersion: number | null
    try {
      schemaVersion = readSchemaVersion(database) || null
    } finally {
      database.close()
    }
    return {
      name: basename(path),
      sizeBytes: details.size,
      modifiedAt: details.mtime.toISOString(),
      retentionDate: retentionDate.toISOString(),
      retentionEligible: this.now().getTime() >= retentionDate.getTime(),
      schemaVersion
    }
  }

  private async checkpoint(checkpoint: DatabaseBackupCheckpoint): Promise<void> {
    await this.options.onCheckpoint?.(checkpoint)
  }
}

export async function applyCurrentUserOnlyAcl(path: string, directory: boolean): Promise<void> {
  if (process.platform !== 'win32') {
    await chmod(path, directory ? 0o700 : 0o600)
    return
  }

  const sid = getCurrentWindowsUserSid()
  const icacls = getWindowsSystemToolPath('icacls.exe')
  execFileSync(icacls, [path, '/reset'], { stdio: 'ignore', windowsHide: true })
  execFileSync(icacls, [path, '/inheritance:r'], { stdio: 'ignore', windowsHide: true })
  const permission = directory ? '(OI)(CI)F' : 'F'
  execFileSync(icacls, [path, '/grant:r', `*${sid}:${permission}`], {
    stdio: 'ignore',
    windowsHide: true
  })
}

function getCurrentWindowsUserSid(): string {
  const output = execFileSync(
    getWindowsSystemToolPath('whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true }
  )
  const sid = output.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('Could not resolve the current Windows user SID.')
  return sid
}

function getWindowsSystemToolPath(name: string): string {
  const systemRoot = process.env['SystemRoot']
  if (!systemRoot) throw new Error('Windows system root is unavailable.')
  return join(systemRoot, 'System32', name)
}

async function createSqliteBackup(sourcePath: string, destinationPath: string): Promise<void> {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true })
  try {
    await source.backup(destinationPath)
  } finally {
    source.close()
  }
}

async function sanitizeAndValidateDatabase(path: string): Promise<void> {
  const database = new Database(path)
  try {
    database.pragma('secure_delete = ON')
    const keyTable = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_keys'")
      .get()
    if (keyTable) {
      const columns = database.pragma('table_info(gateway_keys)') as Array<{ name: string }>
      if (columns.some(({ name }) => name === 'encrypted_secret')) {
        database
          .prepare(
            `UPDATE gateway_keys
             SET encrypted_secret = NULL, status = 'disabled', health = 'unknown',
                 last_validated_at = NULL`
          )
          .run()
      }
    }
    database.exec('VACUUM')
    assertNoEncryptedKeys(database)
  } finally {
    database.close()
  }
  await validateDatabase(path)
}

async function validateDatabase(path: string): Promise<number> {
  await assertRegularFile(path)
  const database = new Database(path, { readonly: true, fileMustExist: true })
  try {
    const integrity = database.pragma('integrity_check') as Array<{
      integrity_check: string
    }>
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error('SQLite integrity_check failed for the selected database.')
    }
    const violations = database.pragma('foreign_key_check') as unknown[]
    if (violations.length > 0) {
      throw new Error('SQLite foreign_key_check found invalid references.')
    }
    const version = readSchemaVersion(database)
    if (version < 1) throw new Error('The selected database has no supported schema version.')
    return version
  } finally {
    database.close()
  }
}

function readSchemaVersion(database: Database.Database): number {
  const exists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get()
  if (!exists) return 0
  const row = database.prepare('SELECT max(version) AS version FROM schema_migrations').get() as
    { version: number | null } | undefined
  return row?.version ?? 0
}

function assertNoEncryptedKeys(database: Database.Database): void {
  const table = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_keys'")
    .get()
  if (!table) return
  const columns = database.pragma('table_info(gateway_keys)') as Array<{ name: string }>
  if (!columns.some(({ name }) => name === 'encrypted_secret')) return
  const remaining = database
    .prepare('SELECT count(*) AS count FROM gateway_keys WHERE encrypted_secret IS NOT NULL')
    .get() as { count: number }
  if (remaining.count > 0) {
    throw new Error('The database backup still contains encrypted API key material.')
  }
}

async function prepareDatabaseForReplacement(path: string): Promise<void> {
  if (!existsSync(path)) return
  const database = new Database(path)
  try {
    const checkpoint = database.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
    if (!checkpoint.length || checkpoint.some(({ busy }) => busy !== 0)) {
      throw new Error('SQLite could not checkpoint the database before replacement.')
    }
    database.pragma('journal_mode = DELETE')
  } finally {
    database.close()
  }
}

async function parkExistingFiles(
  paths: ParkedFiles,
  applyAcl: (path: string, directory: boolean) => Promise<void>
): Promise<void> {
  const files = [
    [paths.livePath, paths.previousPath],
    [paths.walPath, paths.previousWalPath],
    [paths.shmPath, paths.previousShmPath]
  ] as const
  for (const [source, destination] of files) {
    if (!existsSync(source)) continue
    await rename(source, destination)
    await applyAcl(destination, false)
  }
}

async function restoreParkedFiles(paths: ParkedFiles): Promise<void> {
  const files = [
    [paths.previousPath, paths.livePath],
    [paths.previousWalPath, paths.walPath],
    [paths.previousShmPath, paths.shmPath]
  ] as const
  for (const [source, destination] of files) {
    if (existsSync(source)) {
      if (existsSync(destination)) await unlink(destination)
      await rename(source, destination)
    }
  }
}

async function moveExistingFilesToFailedLocation(
  livePath: string,
  failedPath: string,
  failedWalPath: string,
  failedShmPath: string
): Promise<void> {
  for (const [source, destination] of [
    [livePath, failedPath],
    [`${livePath}-wal`, failedWalPath],
    [`${livePath}-shm`, failedShmPath]
  ] as const) {
    if (!existsSync(source)) continue
    if (existsSync(destination)) await unlink(destination)
    await rename(source, destination)
  }
}

async function removeParkedFiles(paths: ParkedFiles): Promise<void> {
  for (const path of [paths.previousWalPath, paths.previousShmPath, paths.previousPath]) {
    if (existsSync(path)) await unlink(path)
  }
}

async function removeSqliteFiles(path: string): Promise<void> {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) await unlink(file)
  }
}

async function assertRegularFile(path: string): Promise<void> {
  const details = await lstat(path)
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error('The selected database must be a regular file.')
  }
}
