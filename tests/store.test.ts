import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalStore } from '../src/main/store/database'

describe('LocalStore', () => {
  let directory: string
  let databasePath: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'maya-store-'))
    databasePath = join(directory, 'maya.sqlite')
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('persists settings and verifies the audit chain after reopening', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.saveSettings({ startWithWindows: true })
    store.saveSettings({ startWithWindows: false })
    store.saveSettings({ startWithWindows: true })
    store.close()

    const reopenedStore = new LocalStore(databasePath)
    expect(reopenedStore.getSettings()).toEqual({ startWithWindows: true })
    expect(reopenedStore.verifyAuditLog()).toEqual({
      valid: true,
      entries: 3,
      firstInvalidSequence: null
    })
    reopenedStore.close()
  })

  it('reports the first modified audit entry as invalid', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.saveSettings({ startWithWindows: true })
    store.close()

    const database = new Database(databasePath)
    database.exec('DROP TRIGGER audit_log_prevent_update')
    database
      .prepare('UPDATE audit_log SET payload_json = ? WHERE sequence = 1')
      .run('{"startWithWindows":false}')
    database.close()

    const reopenedStore = new LocalStore(databasePath)
    expect(reopenedStore.verifyAuditLog()).toEqual({
      valid: false,
      entries: 1,
      firstInvalidSequence: 1
    })
    reopenedStore.close()
  })

  it('lists recent audit records with validated structured payloads', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.appendAuditEntry('policy.action', {
      toolId: 'system',
      actionId: 'open-app',
      taskId: 'task-1',
      tier: 1,
      outcome: 'succeeded',
      actionName: 'Open an app',
      denialReason: null,
      actionHash: 'abc123'
    })

    expect(store.listAuditEntries(1)).toMatchObject([
      {
        id: '1',
        action: 'policy.action',
        payload: {
          toolId: 'system',
          actionId: 'open-app',
          outcome: 'succeeded',
          actionHash: 'abc123'
        }
      }
    ])
    expect(store.verifyAuditLog().valid).toBe(true)
    store.close()
  })
})
