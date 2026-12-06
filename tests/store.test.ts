import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalStore } from '../src/main/store/database'
import type { CodeAgentTask } from '../src/shared/code-agent'
import { CONVERSATION_LIMITS } from '../src/shared/conversation'

describe('LocalStore', () => {
  let directory: string
  let databasePath: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-store-'))
    databasePath = join(directory, 'orbit.sqlite')
  })

  afterEach(() => {
    vi.useRealTimers()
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

  it('reopens the same store instance after its database connection is closed', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    store.close()
    expect(store.isOpen).toBe(false)

    store.reopen()
    expect(store.isOpen).toBe(true)
    expect(store.getSettings().startWithWindows).toBe(false)
    store.close()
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

  it('stores bounded conversation history, searches with parameters, and supports archive undo', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const first = store.createConversation(randomUUID())
    const firstMessage = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: first.id,
      content: '  Find the percent % marker \u202e safely  ',
      source: 'typed'
    })
    expect(firstMessage?.content).toBe('Find the percent % marker \u202e safely')
    expect(store.getConversation(first.id)?.title).toBe('Find the percent % marker safely')
    expect(store.getConversation(first.id)?.preview).toBe('Find the percent % marker safely')

    vi.setSystemTime(new Date('2026-01-01T00:00:00.001Z'))
    const assistant = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: first.id,
      source: 'typed'
    })
    expect(assistant?.completion).toBe('streaming')
    store.appendConversationAssistantText(assistant!.id, first.id, 'Partial answer')
    store.finishConversationAssistantMessage(assistant!.id, first.id, 'complete')

    const second = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: second.id,
      content: 'An unrelated message',
      source: 'typed'
    })
    vi.setSystemTime(new Date('2026-01-01T00:00:00.002Z'))
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: second.id,
      content: 'x'.repeat(CONVERSATION_LIMITS.previewChars + 10),
      source: 'typed'
    })
    expect(store.getConversation(second.id)?.preview).toBe(
      'x'.repeat(CONVERSATION_LIMITS.previewChars)
    )
    expect(store.searchConversations('%').map(({ id }) => id)).toEqual([first.id])
    expect(store.searchConversations('%')[0]?.preview).toBe('Partial answer')
    expect(store.searchConversations("%' OR 1=1 --")).toEqual([])
    expect(store.listConversationMessages(first.id, undefined, 2).map(({ role }) => role)).toEqual([
      'user',
      'assistant'
    ])

    store.archiveConversation(first.id)
    expect(store.listConversations().map(({ id }) => id)).toEqual([second.id])
    expect(
      store.listConversations(true).find(({ id }) => id === first.id)?.archivedAt
    ).not.toBeNull()
    store.restoreConversation(first.id)
    expect(store.listConversations().map(({ id }) => id)).toContain(first.id)

    store.close()
  })

  it('migrates a copy of the pre-pin schema transactionally and idempotently', () => {
    const originalStore = new LocalStore(databasePath)
    const originalConversation = originalStore.createConversation(randomUUID())
    originalStore.close()

    const legacyPath = join(directory, 'orbit-v15-copy.sqlite')
    copyFileSync(databasePath, legacyPath)
    const legacyDatabase = demoteDatabaseToVersion(legacyPath, 15)
    expect(
      legacyDatabase.prepare('SELECT max(version) AS version FROM schema_migrations').get()
    ).toEqual({
      version: 15
    })
    legacyDatabase.close()

    const upgradedStore = new LocalStore(legacyPath)
    expect(upgradedStore.getConversation(originalConversation.id)?.pinned).toBe(false)
    expect(upgradedStore.setConversationPinned(originalConversation.id, true).pinned).toBe(true)
    upgradedStore.close()

    const reopenedStore = new LocalStore(legacyPath)
    expect(reopenedStore.getConversation(originalConversation.id)?.pinned).toBe(true)
    const database = new Database(legacyPath)
    expect(database.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(
      database.prepare('SELECT count(*) AS count FROM schema_migrations WHERE version = 16').get()
    ).toEqual({ count: 1 })
    database.close()
    reopenedStore.close()
  })

  it('pins idempotently without changing archive, restore, or delete behavior', () => {
    const store = new LocalStore(databasePath)
    const pinned = store.createConversation(randomUUID())
    const unpinned = store.createConversation(randomUUID())

    expect(store.setConversationPinned(pinned.id, true).pinned).toBe(true)
    expect(store.setConversationPinned(pinned.id, true).pinned).toBe(true)
    expect(store.listConversations().map(({ id }) => id)).toEqual([pinned.id, unpinned.id])
    expect(
      store.listAuditEntries().filter(({ action }) => action === 'conversation.pinned')
    ).toHaveLength(1)

    store.archiveConversation(pinned.id)
    expect(store.getConversation(pinned.id)).toMatchObject({
      archivedAt: expect.any(String),
      pinned: true
    })
    expect(store.listConversations().map(({ id }) => id)).toEqual([unpinned.id])
    expect(store.listConversations(true).find(({ id }) => id === pinned.id)?.pinned).toBe(true)

    store.restoreConversation(pinned.id)
    expect(store.listConversations()[0]?.id).toBe(pinned.id)
    store.deleteConversation(pinned.id)
    expect(store.getConversation(pinned.id)).toBeUndefined()
    expect(store.listConversations().map(({ id }) => id)).toEqual([unpinned.id])
    store.close()
    const database = new Database(databasePath)
    expect(database.prepare('SELECT count(*) AS count FROM conversation_pins').get()).toEqual({
      count: 0
    })
    expect(database.pragma('foreign_key_check')).toEqual([])
    database.close()
  })

  it('backs up the previous schema before the additive branch migration and preserves its data', () => {
    const original = new LocalStore(databasePath)
    const conversation = original.createConversation(randomUUID())
    const userMessage = original.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Keep this conversation during migration',
      source: 'typed'
    })
    expect(userMessage).not.toBeNull()
    original.close()

    const previousSchemaPath = join(directory, 'orbit-v16-with-data.sqlite')
    copyFileSync(databasePath, previousSchemaPath)
    const previousDatabase = demoteDatabaseToVersion(previousSchemaPath, 16)
    expect(
      previousDatabase.prepare('SELECT max(version) AS version FROM schema_migrations').get()
    ).toEqual({ version: 16 })
    previousDatabase.close()

    const migrated = new LocalStore(previousSchemaPath)
    expect(migrated.getConversation(conversation.id)).toMatchObject({
      title: 'Keep this conversation during migration',
      messageCount: 1
    })
    expect(migrated.listConversationMessages(conversation.id)).toMatchObject([
      { id: userMessage?.id, content: 'Keep this conversation during migration' }
    ])
    expect(migrated.getConversationMessageProvenance(userMessage!.id)).toEqual({
      known: false,
      sourceTypes: []
    })
    migrated.close()

    const backups = readdirSync(directory).filter((file) =>
      file.startsWith('orbit-v16-with-data.sqlite.pre-v17-')
    )
    expect(backups).toHaveLength(1)
    const backupDatabase = new Database(join(directory, backups[0]!))
    expect(
      backupDatabase.prepare('SELECT content FROM messages WHERE id = ?').get(userMessage!.id)
    ).toEqual({ content: 'Keep this conversation during migration' })
    expect(
      backupDatabase.prepare('SELECT max(version) AS version FROM schema_migrations').get()
    ).toEqual({ version: 16 })
    expect(
      backupDatabase
        .prepare("SELECT count(*) AS count FROM sqlite_master WHERE name = 'conversation_branches'")
        .get()
    ).toEqual({ count: 0 })
    backupDatabase.close()

    const reopened = new LocalStore(previousSchemaPath)
    expect(reopened.getConversation(conversation.id)?.messageCount).toBe(1)
    reopened.close()
    expect(
      readdirSync(directory).filter((file) =>
        file.startsWith('orbit-v16-with-data.sqlite.pre-v17-')
      )
    ).toHaveLength(1)
  })

  it('backs up committed WAL rows before the v17 migration without a prior checkpoint', () => {
    const seed = new LocalStore(databasePath)
    const conversation = seed.createConversation(randomUUID())
    seed.close()

    const legacyPath = join(directory, 'orbit-wal-v16.sqlite')
    copyFileSync(databasePath, legacyPath)
    const legacyDatabase = demoteDatabaseToVersion(legacyPath, 16)
    legacyDatabase.close()

    const marker = 'uncheckpointed-wal-backup-marker'
    const writer = new Database(legacyPath)
    expect(writer.pragma('journal_mode = WAL')).toEqual([{ journal_mode: 'wal' }])
    insertLegacyUserMessage(writer, conversation.id, marker)
    const walPath = `${legacyPath}-wal`
    expect(existsSync(walPath)).toBe(true)
    expect(readFileSync(walPath).includes(Buffer.from(marker))).toBe(true)
    expect(readFileSync(legacyPath).includes(Buffer.from(marker))).toBe(false)

    const migrated = new LocalStore(legacyPath)
    migrated.close()
    writer.close()

    const backupPath = readdirSync(directory).find((file) =>
      file.startsWith('orbit-wal-v16.sqlite.pre-v17-')
    )
    expect(backupPath).toBeDefined()
    const backup = new Database(join(directory, backupPath!))
    expect(backup.prepare('SELECT content FROM messages WHERE content = ?').get(marker)).toEqual({
      content: marker
    })
    expect(backup.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({
      version: 16
    })
    backup.close()
  })

  it('fails closed on a busy v17 backup checkpoint without applying the migration', () => {
    const seed = new LocalStore(databasePath)
    const conversation = seed.createConversation(randomUUID())
    seed.close()

    const legacyPath = join(directory, 'orbit-busy-checkpoint-v16.sqlite')
    copyFileSync(databasePath, legacyPath)
    const legacyDatabase = demoteDatabaseToVersion(legacyPath, 16)
    legacyDatabase.close()

    const reader = new Database(legacyPath)
    reader.pragma('journal_mode = WAL')
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) AS count FROM messages').get()

    const writer = new Database(legacyPath)
    writer.pragma('journal_mode = WAL')
    const marker = 'busy-checkpoint-live-row'
    insertLegacyUserMessage(writer, conversation.id, marker)
    expect(() => new LocalStore(legacyPath)).toThrow(
      'SQLite could not checkpoint the conversation database before migration.'
    )

    const live = new Database(legacyPath)
    expect(live.prepare('SELECT content FROM messages WHERE content = ?').get(marker)).toEqual({
      content: marker
    })
    expect(live.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({
      version: 16
    })
    expect(
      live
        .prepare("SELECT count(*) AS count FROM sqlite_master WHERE name = 'conversation_branches'")
        .get()
    ).toEqual({ count: 0 })
    live.close()

    reader.exec('ROLLBACK')
    reader.close()
    writer.close()
  }, 15_000)

  it('purges deleted conversation text from the database and WAL bytes', () => {
    const store = new LocalStore(databasePath)
    const conversation = store.createConversation(randomUUID())
    const marker = 'deleted-conversation-secure-purge-marker'
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: marker,
      source: 'typed'
    })
    const walPath = `${databasePath}-wal`
    expect(
      readFileSync(databasePath).includes(Buffer.from(marker)) ||
        (existsSync(walPath) && readFileSync(walPath).includes(Buffer.from(marker)))
    ).toBe(true)

    store.deleteConversation(conversation.id)

    expect(readFileSync(databasePath).includes(Buffer.from(marker))).toBe(false)
    expect(existsSync(walPath) && readFileSync(walPath).includes(Buffer.from(marker))).toBe(false)
    store.close()
  })

  it('creates persistent branches with parent ancestry and preserves original message history', () => {
    const store = new LocalStore(databasePath)
    const root = store.createConversation(randomUUID())
    const originalUser = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: root.id,
      content: 'Original request',
      source: 'typed'
    })
    const originalAssistant = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: root.id,
      source: 'typed'
    })
    store.appendConversationAssistantText(originalAssistant!.id, root.id, 'Original answer')
    store.finishConversationAssistantMessage(originalAssistant!.id, root.id, 'complete')

    const edit = store.createConversationBranch({
      parentConversationId: root.id,
      sourceMessageId: originalUser!.id,
      kind: 'edit'
    })
    expect(edit.conversation.id).not.toBe(root.id)
    expect(edit.untrustedSources).toEqual([])
    expect(
      store.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: edit.conversation.id,
        content: 'Edited request',
        source: 'typed'
      })?.content
    ).toBe('Edited request')
    const editAssistant = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: edit.conversation.id,
      source: 'typed'
    })
    store.appendConversationAssistantText(editAssistant!.id, edit.conversation.id, 'Edited answer')
    store.finishConversationAssistantMessage(editAssistant!.id, edit.conversation.id, 'complete')

    const editBranch = store
      .listConversationBranches(edit.conversation.id)
      .find(({ conversation }) => conversation.id === edit.conversation.id)
    expect(editBranch).toMatchObject({
      rootConversationId: root.id,
      parentConversationId: root.id,
      anchorMessageId: originalUser!.id,
      kind: 'edit',
      depth: 1
    })
    expect(store.listConversationMessages(root.id).map(({ content }) => content)).toEqual([
      'Original request',
      'Original answer'
    ])
    expect(
      store.listConversationMessages(edit.conversation.id).map(({ content }) => content)
    ).toEqual(['Edited request', 'Edited answer'])
    store.close()

    const reopened = new LocalStore(databasePath)
    expect(reopened.listConversationBranches(root.id)).toHaveLength(2)
    expect(
      reopened.listConversationMessages(edit.conversation.id).map(({ content }) => content)
    ).toEqual(['Edited request', 'Edited answer'])
    reopened.close()
  })

  it('enforces branch count and ancestry depth caps', () => {
    const store = new LocalStore(databasePath)
    const root = store.createConversation(randomUUID())
    const rootUser = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: root.id,
      content: 'Branch source',
      source: 'typed'
    })

    let parentConversationId = root.id
    let sourceMessageId = rootUser!.id
    for (let depth = 1; depth <= CONVERSATION_LIMITS.maxBranchDepth; depth += 1) {
      const branch = store.createConversationBranch({
        parentConversationId,
        sourceMessageId,
        kind: 'edit'
      })
      expect(
        store
          .listConversationBranches(branch.conversation.id)
          .find(({ conversation }) => conversation.id === branch.conversation.id)?.depth
      ).toBe(depth)
      const user = store.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: branch.conversation.id,
        content: `Branch depth ${depth}`,
        source: 'typed'
      })
      parentConversationId = branch.conversation.id
      sourceMessageId = user!.id
    }
    expect(() =>
      store.createConversationBranch({
        parentConversationId,
        sourceMessageId,
        kind: 'edit'
      })
    ).toThrow(/maximum conversation branch depth/)
    store.close()

    const countStore = new LocalStore(join(directory, 'branch-cap.sqlite'))
    const countRoot = countStore.createConversation(randomUUID())
    const countAnchor = countStore.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: countRoot.id,
      content: 'Shared branch anchor',
      source: 'typed'
    })
    for (let index = 0; index < CONVERSATION_LIMITS.maxBranchesPerConversation; index += 1) {
      countStore.createConversationBranch({
        parentConversationId: countRoot.id,
        sourceMessageId: countAnchor!.id,
        kind: 'edit'
      })
    }
    expect(() =>
      countStore.createConversationBranch({
        parentConversationId: countRoot.id,
        sourceMessageId: countAnchor!.id,
        kind: 'edit'
      })
    ).toThrow(/maximum number of branches/)
    countStore.close()
  })

  it('deletes anchored branch trees with their source message or source conversation', () => {
    const store = new LocalStore(databasePath)
    const root = store.createConversation(randomUUID())
    const rootUser = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: root.id,
      content: 'Root message',
      source: 'typed'
    })
    const firstBranch = store.createConversationBranch({
      parentConversationId: root.id,
      sourceMessageId: rootUser!.id,
      kind: 'edit'
    })
    const branchUser = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: firstBranch.conversation.id,
      content: 'Branch message',
      source: 'typed'
    })
    const secondBranch = store.createConversationBranch({
      parentConversationId: firstBranch.conversation.id,
      sourceMessageId: branchUser!.id,
      kind: 'edit'
    })

    store.deleteConversationMessage(root.id, rootUser!.id)
    expect(store.getConversation(root.id)).toBeDefined()
    expect(store.getConversation(firstBranch.conversation.id)).toBeUndefined()
    expect(store.getConversation(secondBranch.conversation.id)).toBeUndefined()

    const survivingSource = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: root.id,
      content: 'Conversation deletion source',
      source: 'typed'
    })
    const thirdBranch = store.createConversationBranch({
      parentConversationId: root.id,
      sourceMessageId: survivingSource!.id,
      kind: 'edit'
    })
    store.deleteConversation(root.id)
    expect(store.getConversation(root.id)).toBeUndefined()
    expect(store.getConversation(thirdBranch.conversation.id)).toBeUndefined()
    store.close()
  })

  it('renames conversations while keeping the audit entry free of title text', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const created = store.createConversation(randomUUID())
    const updated = store.renameConversation(created.id, '  A private title  ')

    expect(updated.title).toBe('A private title')
    const auditText = JSON.stringify(store.listAuditEntries())
    expect(auditText).toContain(created.id)
    expect(auditText).not.toContain('A private title')
    store.close()
  })

  it('limits conversation fields and message pages', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const conversation = store.createConversation(
      randomUUID(),
      'x'.repeat(CONVERSATION_LIMITS.titleChars + 10)
    )
    expect(conversation.title).toHaveLength(CONVERSATION_LIMITS.titleChars)
    expect(store.createConversation(randomUUID(), '😀'.repeat(130)).title).toBe('😀'.repeat(60))
    expect(() => store.listConversationMessages(conversation.id, undefined, 21)).toThrow(
      'Conversation message page size'
    )
    expect(() =>
      store.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        content: 'x'.repeat(CONVERSATION_LIMITS.messageChars + 1),
        source: 'typed'
      })
    ).toThrow()

    const assistant = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    expect(assistant).not.toBeNull()
    store.appendConversationAssistantText(assistant!.id, conversation.id, '😀'.repeat(30_000))
    expect(() =>
      store.appendConversationAssistantText(assistant!.id, conversation.id, '😀'.repeat(20_001))
    ).toThrow('The assistant response exceeded the saved message limit.')
    store.close()
  })

  it('enforces the conversation-count ceiling', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    for (let index = 0; index < CONVERSATION_LIMITS.maxConversations; index += 1) {
      store.createConversation(randomUUID())
    }

    expect(() => store.createConversation(randomUUID())).toThrow()
    expect(store.listConversations()).toHaveLength(CONVERSATION_LIMITS.maxConversations)
    store.close()
  })

  it('persists voice transcript messages only after consent is enabled', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const conversation = store.createConversation(randomUUID())
    expect(
      store.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        content: 'A private voice transcript',
        source: 'voice'
      })
    ).toBeNull()
    expect(store.listConversationMessages(conversation.id)).toEqual([])

    store.saveSettings({ ...store.getSettings(), rememberVoiceChatInMemory: true })
    expect(
      store.appendConversationUserMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        content: 'A consented voice transcript',
        source: 'voice'
      })
    ).toMatchObject({ source: 'voice', role: 'user' })
    store.close()
  })

  it('marks interrupted assistant streams incomplete after reopening', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const conversation = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Continue after restart',
      source: 'typed'
    })
    const assistant = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    expect(assistant).not.toBeNull()
    store.appendConversationAssistantText(assistant!.id, conversation.id, 'Saved partial output')
    store.close()

    const reopenedStore = new LocalStore(databasePath)
    expect(
      reopenedStore
        .listConversationMessages(conversation.id)
        .find(({ role }) => role === 'assistant')
    ).toMatchObject({
      content: 'Saved partial output',
      completion: 'incomplete'
    })
    expect(reopenedStore.listAuditEntries().map(({ action }) => action)).toContain(
      'conversation.responses_recovered'
    )
    reopenedStore.close()
  })

  it('securely clears message content without copying it into audit entries', () => {
    const store = new LocalStore(databasePath)
    store.initializeSettings({ startWithWindows: false })
    const marker = 'CHAT_PRIVATE_MARKER_6db0a040-93a4-4d86-b9b4-c7f227ad3a18'
    const first = store.createConversation(randomUUID())
    const second = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: first.id,
      content: marker,
      source: 'typed'
    })
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: second.id,
      content: 'Second private message',
      source: 'typed'
    })
    expect(store.clearConversations([first.id, second.id])).toBe(2)
    expect(JSON.stringify(store.listAuditEntries())).not.toContain(marker)
    store.close()

    const persistedBytes = readdirSync(directory)
      .map((file) => readFileSync(join(directory, file)))
      .reduce((all, bytes) => Buffer.concat([all, bytes]), Buffer.alloc(0))
    expect(persistedBytes.includes(Buffer.from(marker))).toBe(false)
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

function demoteDatabaseToVersion(path: string, version: 15 | 16): Database.Database {
  const database = new Database(path)
  database.exec(`
    DROP TRIGGER delete_conversation_branches_on_anchor_delete;
    DROP TRIGGER delete_conversation_branches_on_parent_delete;
    DROP TABLE conversation_branches;
    DROP TABLE conversation_message_provenance;
  `)
  if (version === 15) database.exec('DROP TABLE conversation_pins')
  database.prepare('DELETE FROM schema_migrations WHERE version > ?').run(version)
  return database
}

function insertLegacyUserMessage(
  database: Database.Database,
  conversationId: string,
  content: string
): void {
  database
    .prepare(
      `INSERT INTO messages
        (id, conversation_id, role, content, created_at, source, completion_state)
       VALUES (?, ?, 'user', ?, ?, 'typed', 'complete')`
    )
    .run(randomUUID(), conversationId, content, new Date().toISOString())
}
