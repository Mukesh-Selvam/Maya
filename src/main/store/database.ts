import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import {
  AuditVerificationSchema,
  SettingsSchema,
  type AuditVerification,
  type Settings
} from '../../shared/settings'

const GENESIS_HASH = '0'.repeat(64)

const migrations = [
  {
    version: 1,
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX messages_conversation_created_at
        ON messages(conversation_id, created_at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE audit_log (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        previous_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL UNIQUE
      );

      CREATE TRIGGER audit_log_prevent_update
        BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit_log is append-only');
        END;

      CREATE TRIGGER audit_log_prevent_delete
        BEFORE DELETE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit_log is append-only');
        END;
    `
  }
] as const

interface SettingRow {
  value_json: string
}

interface LastEntryRow {
  sequence: number
  entry_hash: string
}

interface AuditRow {
  sequence: number
  created_at: string
  action: string
  payload_json: string
  previous_hash: string
  entry_hash: string
}

export type AuditPayload = Record<string, string | number | boolean | null>

function hashEntry(entry: Omit<AuditRow, 'entry_hash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.sequence,
        entry.created_at,
        entry.action,
        entry.payload_json,
        entry.previous_hash
      ])
    )
    .digest('hex')
}

function appendAuditEntry(
  database: Database.Database,
  action: string,
  payload: AuditPayload
): void {
  const lastEntry = database
    .prepare('SELECT sequence, entry_hash FROM audit_log ORDER BY sequence DESC LIMIT 1')
    .get() as LastEntryRow | undefined
  const entry = {
    sequence: (lastEntry?.sequence ?? 0) + 1,
    created_at: new Date().toISOString(),
    action,
    payload_json: JSON.stringify(payload),
    previous_hash: lastEntry?.entry_hash ?? GENESIS_HASH
  }

  database
    .prepare(
      `INSERT INTO audit_log
        (sequence, created_at, action, payload_json, previous_hash, entry_hash)
       VALUES (@sequence, @created_at, @action, @payload_json, @previous_hash, @entry_hash)`
    )
    .run({ ...entry, entry_hash: hashEntry(entry) })
}

function runMigrations(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)

  for (const migration of migrations) {
    const applied = database
      .prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(migration.version)

    if (applied) continue

    database.transaction(() => {
      database.exec(migration.sql)
      database
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, new Date().toISOString())
    })()
  }
}

export class LocalStore {
  private readonly database: Database.Database

  constructor(databasePath: string) {
    const database = new Database(databasePath)
    try {
      database.pragma('foreign_keys = ON')
      database.pragma('journal_mode = WAL')
      runMigrations(database)
    } catch (error) {
      database.close()
      throw error
    }

    this.database = database
  }

  initializeSettings(defaults: Settings): Settings {
    const settings = SettingsSchema.parse(defaults)
    this.database
      .prepare('INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('startWithWindows', JSON.stringify(settings.startWithWindows), new Date().toISOString())

    return this.getSettings()
  }

  getSettings(): Settings {
    const row = this.database
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('startWithWindows') as SettingRow | undefined
    const startWithWindows: unknown = row ? JSON.parse(row.value_json) : false

    return SettingsSchema.parse({ startWithWindows })
  }

  saveSettings(settings: Settings): Settings {
    const validatedSettings = SettingsSchema.parse(settings)
    const currentSettings = this.getSettings()

    if (currentSettings.startWithWindows === validatedSettings.startWithWindows) {
      return currentSettings
    }

    const save = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO settings (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(
          'startWithWindows',
          JSON.stringify(validatedSettings.startWithWindows),
          new Date().toISOString()
        )
      appendAuditEntry(this.database, 'settings.updated', {
        startWithWindows: validatedSettings.startWithWindows
      })
    })

    save()
    return this.getSettings()
  }

  verifyAuditLog(): AuditVerification {
    const entries = this.database
      .prepare(
        `SELECT sequence, created_at, action, payload_json, previous_hash, entry_hash
         FROM audit_log ORDER BY sequence`
      )
      .all() as AuditRow[]
    let previousHash = GENESIS_HASH

    for (const [index, entry] of entries.entries()) {
      const { entry_hash: storedHash, ...hashInput } = entry
      if (
        entry.sequence !== index + 1 ||
        entry.previous_hash !== previousHash ||
        hashEntry(hashInput) !== storedHash
      ) {
        return AuditVerificationSchema.parse({
          valid: false,
          entries: entries.length,
          firstInvalidSequence: entry.sequence
        })
      }

      previousHash = storedHash
    }

    return AuditVerificationSchema.parse({
      valid: true,
      entries: entries.length,
      firstInvalidSequence: null
    })
  }

  appendAuditEntry(action: string, payload: AuditPayload): void {
    appendAuditEntry(this.database, action, payload)
  }

  close(): void {
    this.database.close()
  }
}
