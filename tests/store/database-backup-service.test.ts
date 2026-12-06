import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyCurrentUserOnlyAcl,
  DatabaseBackupService,
  type DatabaseBackupEntry,
  type DatabaseBackupCheckpoint,
  type DatabaseBackupServiceOptions
} from '../../src/main/store/database-backup-service'
import { CURRENT_SCHEMA_VERSION, LocalStore } from '../../src/main/store/database'

describe('DatabaseBackupService', () => {
  let directory: string
  let databasePath: string
  let backupDirectory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-database-backup-'))
    databasePath = join(directory, 'orbit.sqlite')
    backupDirectory = join(directory, 'backups')
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
  })

  it('backs up committed WAL data through SQLite backup and scrubs API key blobs', async () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.close()

    const secret = Buffer.from('unique-encrypted-key-backup-canary')
    const source = new Database(databasePath)
    source.pragma('journal_mode = WAL')
    source.pragma('wal_autocheckpoint = 0')
    source
      .prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('wal-only-row', JSON.stringify('wal-only-data'), new Date().toISOString())
    source
      .prepare(
        `INSERT INTO gateway_keys
          (id, provider, origin, label, encrypted_secret, masked_key, status, health,
           monthly_budget_nano_usd, created_at, updated_at)
         VALUES (?, 'gemini', NULL, 'backup test', ?, '••••', 'enabled', 'healthy', 0, ?, ?)`
      )
      .run(randomUUID(), secret, new Date().toISOString(), new Date().toISOString())
    expect(existsSync(`${databasePath}-wal`)).toBe(true)

    const aclCalls: Array<{ path: string; directory: boolean }> = []
    const service = createService(databasePath, backupDirectory, {
      applyCurrentUserOnlyAcl: async (path, directory) => {
        aclCalls.push({ path, directory })
      }
    })
    let backup: DatabaseBackupEntry
    try {
      backup = await service.createBackup()
    } finally {
      source.close()
    }

    const backupPath = join(backupDirectory, backup.name)
    const saved = new Database(backupPath, { readonly: true })
    expect(
      saved.prepare('SELECT value_json FROM settings WHERE key = ?').get('wal-only-row')
    ).toEqual({ value_json: '"wal-only-data"' })
    expect(
      saved.prepare('SELECT encrypted_secret, status, health FROM gateway_keys').get()
    ).toEqual({ encrypted_secret: null, status: 'disabled', health: 'unknown' })
    saved.close()
    expect(readFileSync(backupPath).includes(secret)).toBe(false)
    expect(aclCalls).toContainEqual({ path: backupDirectory, directory: true })
    expect(aclCalls).toContainEqual({ path: backupPath, directory: false })
  })

  it('lists retention candidates and sizes without deleting old backups', async () => {
    const store = new LocalStore(databasePath)
    store.close()
    const service = createService(databasePath, backupDirectory, {
      now: () => new Date('2026-01-01T00:00:00.000Z')
    })
    const backup = await service.createBackup()
    const backupPath = join(backupDirectory, backup.name)
    const oldTime = new Date('2020-01-01T00:00:00.000Z')
    utimesSync(backupPath, oldTime, oldTime)

    const entries = await service.listBackups(30)
    expect(entries).toMatchObject([
      {
        name: backup.name,
        sizeBytes: expect.any(Number),
        retentionEligible: true
      }
    ])
    expect(existsSync(backupPath)).toBe(true)
  })

  it('refuses corrupt and newer-schema backups before confirmation or live mutation', async () => {
    const store = new LocalStore(databasePath)
    const conversation = store.createConversation(randomUUID(), 'Keep live data')
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'live database remains unchanged',
      source: 'typed'
    })
    store.close()

    const confirmRestore = vi.fn(async () => true)
    const service = createService(databasePath, backupDirectory, { confirmRestore })
    const backup = await service.createBackup()
    const backupPath = join(backupDirectory, backup.name)
    writeFileSync(backupPath, Buffer.from('not a SQLite database'))
    await expect(service.restoreBackup(backup.name)).rejects.toThrow()
    expect(confirmRestore).not.toHaveBeenCalled()

    const validBackup = await service.createBackup()
    const newerPath = join(backupDirectory, validBackup.name)
    const newer = new Database(newerPath)
    newer
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(CURRENT_SCHEMA_VERSION + 1, new Date().toISOString())
    newer.close()
    await expect(service.restoreBackup(validBackup.name)).rejects.toThrow(
      'newer than this app supports'
    )
    expect(confirmRestore).not.toHaveBeenCalled()

    const live = new Database(databasePath, { readonly: true })
    expect(
      live
        .prepare("SELECT content FROM messages WHERE content = 'live database remains unchanged'")
        .get()
    ).toEqual({ content: 'live database remains unchanged' })
    live.close()
  })

  it('requires explicit confirmation and restores an older database through migrations', async () => {
    const current = new LocalStore(databasePath)
    const preserved = current.createConversation(randomUUID(), 'Current live conversation')
    current.close()

    const oldPath = join(directory, 'old.sqlite')
    const oldStore = new LocalStore(oldPath)
    const oldConversation = oldStore.createConversation(randomUUID(), 'Restored v16 conversation')
    oldStore.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: oldConversation.id,
      content: 'restored from old schema',
      source: 'typed'
    })
    oldStore.close()
    const secret = Buffer.from('old-backup-api-key-canary')
    const oldDatabase = new Database(oldPath)
    oldDatabase
      .prepare(
        `INSERT INTO gateway_keys
          (id, provider, origin, label, encrypted_secret, masked_key, status, health,
           monthly_budget_nano_usd, created_at, updated_at)
         VALUES (?, 'gemini', NULL, 'old key', ?, '••••', 'enabled', 'healthy', 0, ?, ?)`
      )
      .run(randomUUID(), secret, new Date().toISOString(), new Date().toISOString())
    oldDatabase.exec(`
      DROP TRIGGER delete_conversation_branches_on_anchor_delete;
      DROP TRIGGER delete_conversation_branches_on_parent_delete;
      DROP TABLE conversation_branches;
      DROP TABLE conversation_message_provenance;
    `)
    oldDatabase.prepare('DELETE FROM schema_migrations WHERE version > 16').run()
    oldDatabase.close()

    mkdirSync(backupDirectory, { recursive: true })
    const oldBackupName = `orbit-backup-2025-01-01T00-00-00-000Z-${randomUUID()}.sqlite`
    const oldBackupPath = join(backupDirectory, oldBackupName)
    const oldSource = new Database(oldPath, { readonly: true })
    await oldSource.backup(oldBackupPath)
    oldSource.close()

    let activeStore: LocalStore | null = null
    const service = createService(databasePath, backupDirectory, {
      confirmRestore: async () => false,
      quiesceAndClose: async () => {
        activeStore?.close()
        activeStore = null
      },
      reopenAndResume: async () => {
        activeStore = new LocalStore(databasePath)
      }
    })
    await expect(service.restoreBackup(oldBackupName)).rejects.toThrow('not confirmed')

    const approvedService = createService(databasePath, backupDirectory, {
      confirmRestore: async () => true,
      quiesceAndClose: async () => {
        activeStore?.close()
        activeStore = null
      },
      reopenAndResume: async () => {
        activeStore = new LocalStore(databasePath)
      }
    })
    const result = await approvedService.restoreBackup(oldBackupName)
    expect(result.backupName).toBe(oldBackupName)
    expect(result.preRestoreBackupName).toContain('orbit-backup-pre-restore-')
    try {
      expect(
        activeStore
          ?.listConversationMessages(oldConversation.id)
          .some((message) => message.content === 'restored from old schema')
      ).toBe(true)
      const restored = new Database(databasePath, { readonly: true })
      expect(restored.prepare('SELECT encrypted_secret, status FROM gateway_keys').get()).toEqual({
        encrypted_secret: null,
        status: 'disabled'
      })
      restored.close()
      expect(readFileSync(databasePath).includes(secret)).toBe(false)
      expect(activeStore?.getConversation(preserved.id)).toBeUndefined()

      const migrationBackups = readdirSync(backupDirectory).filter((name) =>
        name.includes('.pre-v17-')
      )
      expect(migrationBackups).toHaveLength(1)
    } finally {
      activeStore?.close()
    }
  })

  it('rolls back live data when any restore checkpoint fails', async () => {
    const checkpoints: DatabaseBackupCheckpoint[] = [
      'restore-confirmed',
      'services-quiesced',
      'pre-restore-backup-created',
      'restore-source-validated',
      'restore-stage-created',
      'restore-stage-migrated',
      'live-database-ready',
      'live-files-parked',
      'restored-file-installed',
      'services-reopened',
      'restored-database-validated'
    ]

    for (const failingCheckpoint of checkpoints) {
      const testRoot = join(directory, failingCheckpoint)
      const testDatabasePath = join(testRoot, 'orbit.sqlite')
      const testBackupDirectory = join(testRoot, 'backups')
      mkdirSync(testRoot, { recursive: true })
      const initialStore = new LocalStore(testDatabasePath)
      const liveConversation = initialStore.createConversation(
        randomUUID(),
        `live-${failingCheckpoint}`
      )
      initialStore.appendConversationUserMessage(
        {
          id: randomUUID(),
          conversationId: liveConversation.id,
          content: `live-content-${failingCheckpoint}`,
          source: 'typed'
        },
        60_000
      )
      initialStore.close()

      const seedService = createService(testDatabasePath, testBackupDirectory)
      const selectedBackup = await seedService.createBackup()

      const changedStore = new LocalStore(testDatabasePath)
      changedStore.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: liveConversation.id,
        content: `changed-after-backup-${failingCheckpoint}`,
        source: 'typed'
      })
      changedStore.close()

      let activeStore: LocalStore | null = null
      const failingService = createService(testDatabasePath, testBackupDirectory, {
        quiesceAndClose: async () => {
          activeStore?.close()
          activeStore = null
        },
        reopenAndResume: async () => {
          activeStore = new LocalStore(testDatabasePath)
        },
        onCheckpoint: (checkpoint) => {
          if (checkpoint === failingCheckpoint) throw new Error(`injected ${checkpoint}`)
        }
      })

      await expect(failingService.restoreBackup(selectedBackup.name)).rejects.toThrow(
        `injected ${failingCheckpoint}`
      )
      try {
        const reopened = new Database(testDatabasePath, { readonly: true })
        expect(
          reopened
            .prepare('SELECT content FROM messages WHERE content = ?')
            .get(`live-content-${failingCheckpoint}`)
        ).toEqual({ content: `live-content-${failingCheckpoint}` })
        expect(
          reopened
            .prepare('SELECT content FROM messages WHERE content = ?')
            .get(`changed-after-backup-${failingCheckpoint}`)
        ).toEqual({ content: `changed-after-backup-${failingCheckpoint}` })
        reopened.close()
      } finally {
        activeStore?.close()
      }
    }
  })

  it('moves stale WAL and SHM sidecars aside before installing a restored database', async () => {
    const seed = new LocalStore(databasePath)
    const originalConversation = seed.createConversation(randomUUID(), 'Backup snapshot')
    seed.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: originalConversation.id,
      content: 'backup snapshot content',
      source: 'typed'
    })
    seed.close()

    const seedService = createService(databasePath, backupDirectory)
    const selectedBackup = await seedService.createBackup()
    let activeStore: LocalStore | null = null
    const service = createService(databasePath, backupDirectory, {
      quiesceAndClose: async () => {
        activeStore?.close()
        activeStore = null
      },
      reopenAndResume: async () => {
        activeStore = new LocalStore(databasePath)
      },
      onCheckpoint: (checkpoint) => {
        if (checkpoint === 'live-database-ready') {
          writeFileSync(`${databasePath}-wal`, 'stale-wal-marker')
          writeFileSync(`${databasePath}-shm`, 'stale-shm-marker')
        }
      }
    })

    try {
      await service.restoreBackup(selectedBackup.name)
      activeStore?.close()
      activeStore = null
      expect(existsSync(`${databasePath}-wal`)).toBe(false)
      expect(existsSync(`${databasePath}-shm`)).toBe(false)
      expect(readdirSync(directory).some((name) => name.includes('restore-previous'))).toBe(false)
      expect(readFileSync(databasePath).includes(Buffer.from('stale-wal-marker'))).toBe(false)
    } finally {
      activeStore?.close()
    }
  })

  it('applies a current-user-only Windows ACL to backup directories and files', async () => {
    if (process.platform !== 'win32') return

    const store = new LocalStore(databasePath)
    store.close()
    const service = createService(databasePath, backupDirectory)
    const backup = await service.createBackup()
    const backupPath = join(backupDirectory, backup.name)
    const systemRoot = process.env['SystemRoot']
    if (!systemRoot) throw new Error('Windows system root is unavailable.')
    const whoamiPath = join(systemRoot, 'System32', 'whoami.exe')
    const sid = execFileSync(whoamiPath, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true
    }).match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!sid) throw new Error('Could not resolve current Windows user SID for ACL test.')

    const aclFile = join(directory, 'backup-acl.txt')
    const icaclsPath = join(systemRoot, 'System32', 'icacls.exe')
    for (const path of [backupDirectory, backupPath]) {
      await applyCurrentUserOnlyAcl(path, path === backupDirectory)
      execFileSync(icaclsPath, [path, '/save', aclFile], {
        stdio: 'ignore',
        windowsHide: true
      })
      const savedAcl = readFileSync(aclFile, 'utf16le')
      expect([...savedAcl.matchAll(/;;;(S-1-\d+(?:-\d+)+)/g)].map((match) => match[1])).toEqual([
        sid
      ])
    }
  })
})

function createService(
  databasePath: string,
  backupDirectory: string,
  overrides: Partial<DatabaseBackupServiceOptions> = {}
): DatabaseBackupService {
  return new DatabaseBackupService({
    databasePath,
    backupDirectory,
    confirmRestore: async () => true,
    quiesceAndClose: async () => undefined,
    reopenAndResume: async () => undefined,
    applyCurrentUserOnlyAcl: async () => undefined,
    ...overrides
  })
}
