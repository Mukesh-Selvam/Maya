import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalStore } from '../src/main/store/database'
import type { CodeAgentTask } from '../src/shared/code-agent'

describe('LocalStore', () => {
  let directory: string
  let databasePath: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-store-'))
    databasePath = join(directory, 'orbit.sqlite')
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('persists settings and verifies the audit chain after reopening', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.saveSettings({ ...store.getSettings(), startWithWindows: true })
    store.saveSettings({ ...store.getSettings(), startWithWindows: false })
    store.saveSettings({ ...store.getSettings(), startWithWindows: true })
    store.close()

    const reopenedStore = new LocalStore(databasePath)
    expect(reopenedStore.getSettings()).toEqual({
      startWithWindows: true,
      killSwitchHotkey: 'Alt+M',
      muteHotkey: 'Alt+Shift+M',
      microphoneDeviceId: null,
      rememberVoiceChatInMemory: false
    })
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

  it('persists voice-chat memory consent and defaults it off for existing settings', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    expect(store.getSettings().rememberVoiceChatInMemory).toBe(false)
    store.saveSettings({ ...store.getSettings(), rememberVoiceChatInMemory: true })
    store.close()

    const reopenedStore = new LocalStore(databasePath)
    expect(reopenedStore.getSettings().rememberVoiceChatInMemory).toBe(true)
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

  it('stores Code Agent metadata only unless redacted-output persistence is opted in', () => {
    const store = new LocalStore(databasePath)
    const task: CodeAgentTask = {
      id: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
      adapterId: 'offline-fake',
      cliName: 'Offline test CLI',
      workspaceName: 'task-1',
      workspacePath: 'C:\\Orbit\\code-agent\\tasks\\task-1',
      executablePath: 'C:\\Orbit\\offline-fake.exe',
      status: 'finished',
      startedAt: '2026-12-03T00:00:00.000Z',
      endedAt: '2026-12-03T00:00:01.000Z',
      exitCode: 0,
      timeoutMs: 600_000,
      maxOutputBytes: 1024 * 1024,
      maxMemoryBytes: 512 * 1024 * 1024,
      isolationVerified: true,
      outputTruncated: false,
      saveRedactedOutput: false
    }
    let database: Database.Database | undefined
    let storeClosed = false
    try {
      store.recordCodeAgentTask(task)
      expect(store.listCodeAgentTasks()).toEqual([task])
      expect(() => store.recordCodeAgentTask(task, 'raw output')).toThrow(
        'Output persistence requires explicit user opt-in.'
      )

      const optedInTask = {
        ...task,
        id: 'b6322a0a-1ff7-4af3-b76e-98ebf263f982',
        saveRedactedOutput: true
      }
      store.recordCodeAgentTask(
        optedInTask,
        '\u001b]0;title\u0007api_key=secret_value_1234567890 PERSIST_OUTPUT_MARKER_019f1caa7d9a'
      )
      database = new Database(databasePath)
      const saved = database
        .prepare('SELECT redacted_output FROM code_agent_task_history WHERE id = ?')
        .get(optedInTask.id) as { redacted_output: string | null }
      expect(saved.redacted_output).toBe('api_key=[REDACTED] PERSIST_OUTPUT_MARKER_019f1caa7d9a')
      database.close()
      database = undefined

      store.recordCodeAgentTask({ ...optedInTask, saveRedactedOutput: false })
      database = new Database(databasePath)
      const optedOut = database
        .prepare(
          'SELECT save_redacted_output, redacted_output FROM code_agent_task_history WHERE id = ?'
        )
        .get(optedInTask.id) as {
        save_redacted_output: number
        redacted_output: string | null
      }
      expect(optedOut).toEqual({ save_redacted_output: 0, redacted_output: null })
      database.close()
      database = undefined

      store.close()
      storeClosed = true
      const persistedBytes = readdirSync(directory)
        .map((file) => readFileSync(join(directory, file)))
        .reduce((all, bytes) => Buffer.concat([all, bytes]), Buffer.alloc(0))
      expect(persistedBytes.includes(Buffer.from('PERSIST_OUTPUT_MARKER_019f1caa7d9a'))).toBe(false)
    } finally {
      database?.close()
      if (!storeClosed) store.close()
    }
  })

  it('deletes saved output from SQLite storage and clears all task history', () => {
    const store = new LocalStore(databasePath)
    const task: CodeAgentTask = {
      id: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
      adapterId: 'offline-fake',
      cliName: 'Offline test CLI',
      workspaceName: 'task-1',
      workspacePath: 'C:\\Orbit\\code-agent\\tasks\\task-1',
      executablePath: 'C:\\Orbit\\offline-fake.exe',
      status: 'finished',
      startedAt: '2026-12-03T00:00:00.000Z',
      endedAt: '2026-12-03T00:00:01.000Z',
      exitCode: 0,
      timeoutMs: 600_000,
      maxOutputBytes: 1024 * 1024,
      maxMemoryBytes: 512 * 1024 * 1024,
      isolationVerified: true,
      outputTruncated: false,
      saveRedactedOutput: true
    }
    const marker = 'DELETE_OUTPUT_MARKER_019f1caa7d9a'
    let storeClosed = false
    try {
      store.recordCodeAgentTask(task, marker)
      store.deleteCodeAgentSavedOutput(task.id)
      expect(store.listCodeAgentTasks()[0]?.saveRedactedOutput).toBe(false)
      store.close()
      storeClosed = true

      const persistedBytes = readdirSync(directory)
        .map((file) => readFileSync(join(directory, file)))
        .reduce((all, bytes) => Buffer.concat([all, bytes]), Buffer.alloc(0))
      expect(persistedBytes.includes(Buffer.from(marker))).toBe(false)

      const reopenedStore = new LocalStore(databasePath)
      reopenedStore.clearCodeAgentTaskHistory()
      expect(reopenedStore.listCodeAgentTasks()).toEqual([])
      reopenedStore.close()
    } finally {
      if (!storeClosed) store.close()
    }
  })
})
