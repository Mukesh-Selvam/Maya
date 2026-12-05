import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationChatService } from '../src/main/conversation/chat-service'
import { GeminiAdapter } from '../src/main/gateway/adapters/gemini'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { GatewayService } from '../src/main/gateway/service'
import { GatewayRequestRegistry } from '../src/main/gateway/request-registry'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
} from '../src/main/gateway/pipeline'
import { ApprovalCoordinator } from '../src/main/policy/approval-coordinator'
import { KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyEngine } from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'
import {
  GatewayChatRequestSchema,
  GatewayModelSchema,
  type GatewayStreamEvent
} from '../src/shared/gateway'
import {
  CONVERSATION_LIMITS,
  ConversationChatRequestSchema,
  ConversationSummarySchema,
  type ConversationStreamEvent
} from '../src/shared/conversation'

describe('ConversationChatService', () => {
  let directory: string
  let store: LocalStore
  let approvals: ApprovalCoordinator
  let vault: GatewayKeyVault
  let gateway: RecordingGatewayService
  let compatibleKeyId: string

  const safeStorage: SafeStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString()
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-conversation-chat-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
    store.setOpenAICompatibleConfig(
      {
        endpointUrl: 'https://api.example.test/v1',
        origin: 'https://api.example.test',
        modelId: 'configured-model',
        privateAddressConfirmation: null,
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      },
      new Date().toISOString()
    )
    approvals = new ApprovalCoordinator()
    vault = new GatewayKeyVault(store, safeStorage, randomUUID)
    const key = vault.addCompatibleKey({
      label: 'Compatible test key',
      secret: 'private-compatible-test-secret-value'
    })
    compatibleKeyId = key.id
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(key.id, true)
    gateway = createGatewayService()
  })

  afterEach(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('sends only this conversation, keeps model output chat-only, and persists completion', async () => {
    const conversation = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Current conversation history',
      source: 'typed'
    })
    const priorAnswer = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    expect(priorAnswer).not.toBeNull()
    store.appendConversationAssistantText(priorAnswer!.id, conversation.id, 'Previous reply')
    store.finishConversationAssistantMessage(priorAnswer!.id, conversation.id, 'complete')

    const other = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: other.id,
      content: 'DO_NOT_SEND_OTHER_CONVERSATION',
      source: 'typed'
    })

    const events: GatewayStreamEvent[] = []
    const chat = new ConversationChatService(store, gateway, randomUUID)
    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Current request'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => {
        if (event.type !== 'stopped') events.push(event)
      }
    )

    expect(recordedPrompt).toContain('Current conversation history')
    expect(recordedPrompt).toContain('Previous reply')
    expect(recordedPrompt).toContain('Current request')
    expect(recordedPrompt).not.toContain('DO_NOT_SEND_OTHER_CONVERSATION')
    expect(recordedPrompt).not.toContain('MEMORY_OR_FILE_CONTEXT')
    expect(gateway.lastAllowTools).toBe(false)
    expect(events.map((event) => event.type)).toEqual(['delta', 'done'])
    expect(
      store
        .listConversationMessages(conversation.id)
        .find(({ content }) => content === 'Free compatible answer')
    ).toMatchObject({
      content: 'Free compatible answer',
      completion: 'complete'
    })
    const auditText = JSON.stringify(store.listAuditEntries())
    for (const privateText of [
      'Current conversation history',
      'Previous reply',
      'Current request',
      'Free compatible answer'
    ]) {
      expect(auditText).not.toContain(privateText)
    }
  })

  it('regenerates only clean branch context and requests fresh approval for untrusted source data', async () => {
    const conversation = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Verified clean context',
      source: 'typed'
    })
    const cleanAnswer = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    store.appendConversationAssistantText(cleanAnswer!.id, conversation.id, 'Clean earlier answer')
    store.finishConversationAssistantMessage(cleanAnswer!.id, conversation.id, 'complete')
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'PREVIOUS_CLIPBOARD_SECRET',
      source: 'typed',
      untrustedSources: ['clipboard_string']
    })
    const clipboardAnswer = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    store.appendConversationAssistantText(
      clipboardAnswer!.id,
      conversation.id,
      'PREVIOUS_CLIPBOARD_RESPONSE'
    )
    store.finishConversationAssistantMessage(clipboardAnswer!.id, conversation.id, 'complete')

    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'CURRENT_FILE_TEXT',
      source: 'typed',
      untrustedSources: ['file_content']
    })
    const fileAnswer = store.startConversationAssistantMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      source: 'typed'
    })
    store.appendConversationAssistantText(fileAnswer!.id, conversation.id, 'File-based answer')
    store.finishConversationAssistantMessage(fileAnswer!.id, conversation.id, 'complete')

    const requestId = randomUUID()
    const events: ConversationStreamEvent[] = []
    const chat = new ConversationChatService(store, gateway, randomUUID)
    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId,
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'UNTRUSTED_RENDERER_REPLACEMENT',
        untrustedSources: [],
        branch: { kind: 'regenerate', sourceMessageId: fileAnswer!.id }
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => events.push(event)
    )

    const branchEvent = events.find((event) => event.type === 'branch-created')
    expect(branchEvent).toEqual({
      requestId,
      type: 'branch-created',
      conversationId: expect.any(String)
    })
    expect(recordedPrompt).toContain('Verified clean context')
    expect(recordedPrompt).toContain('Clean earlier answer')
    expect(recordedPrompt).toContain('CURRENT_FILE_TEXT')
    expect(recordedPrompt).not.toContain('PREVIOUS_CLIPBOARD_SECRET')
    expect(recordedPrompt).not.toContain('PREVIOUS_CLIPBOARD_RESPONSE')
    expect(recordedPrompt).not.toContain('UNTRUSTED_RENDERER_REPLACEMENT')
    expect(gateway.lastContentApproval).toEqual({ sourceTypes: ['file_content'] })
    expect(gateway.lastProvider).toBe('openai-compatible')

    if (branchEvent?.type !== 'branch-created') throw new Error('Expected a branch-created event.')
    expect(
      store.listConversationMessages(branchEvent.conversationId).map(({ content }) => content)
    ).toEqual([
      'Verified clean context',
      'Clean earlier answer',
      'CURRENT_FILE_TEXT',
      'Free compatible answer'
    ])
    expect(store.listConversationMessages(conversation.id).map(({ content }) => content)).toContain(
      'PREVIOUS_CLIPBOARD_SECRET'
    )
  })

  it('marks a cancelled branch assistant response stopped without changing the source conversation', async () => {
    gateway = createGatewayService({ waitForCancel: true })
    const conversation = store.createConversation(randomUUID())
    const sourceMessage = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Original request to branch',
      source: 'typed'
    })
    const controller = new AbortController()
    const events: ConversationStreamEvent[] = []
    let branchId: string | null = null
    const send = new ConversationChatService(store, gateway, randomUUID).sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Edited request',
        branch: { kind: 'edit', sourceMessageId: sourceMessage!.id }
      },
      'typed',
      controller,
      () => (controller.signal.aborted ? 'cancelled' : 'completed'),
      (event) => {
        events.push(event)
        if (event.type === 'branch-created') branchId = event.conversationId
        if (event.type === 'delta') controller.abort()
      }
    )
    await send

    expect(branchId).not.toBeNull()
    expect(events.map(({ type }) => type)).toContain('stopped')
    expect(
      store.listConversationMessages(branchId!).map(({ role, completion }) => [role, completion])
    ).toEqual([
      ['user', 'complete'],
      ['assistant', 'stopped']
    ])
    expect(store.listConversationMessages(conversation.id).map(({ content }) => content)).toEqual([
      'Original request to branch'
    ])
  })

  it('resets retry output in the branch conversation rather than the source conversation', async () => {
    gateway = createGatewayService({
      resetBeforeResponse: true,
      responseText: 'Final retry answer'
    })
    const conversation = store.createConversation(randomUUID())
    const sourceMessage = store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Original request',
      source: 'typed'
    })
    const events: ConversationStreamEvent[] = []
    await new ConversationChatService(store, gateway, randomUUID).sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Edited request',
        branch: { kind: 'edit', sourceMessageId: sourceMessage!.id }
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => events.push(event)
    )

    const branchEvent = events.find((event) => event.type === 'branch-created')
    if (branchEvent?.type !== 'branch-created') throw new Error('Expected a branch-created event.')
    expect(
      store.listConversationMessages(branchEvent.conversationId).map(({ content }) => content)
    ).toEqual(['Edited request', 'Final retry answer'])
    expect(store.listConversationMessages(conversation.id).map(({ content }) => content)).toEqual([
      'Original request'
    ])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('persists partial output as stopped and cancellation is sender-bound', async () => {
    gateway = createGatewayService({ waitForCancel: true })
    const conversation = store.createConversation(randomUUID())
    const requestId = randomUUID()
    const taskId = randomUUID()
    const registry = new GatewayRequestRegistry()
    const active = registry.register({
      requestId,
      taskId,
      ownerId: 5,
      conversationId: conversation.id
    })
    const chat = new ConversationChatService(store, gateway, randomUUID)
    const events: Array<{ type: string }> = []
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const send = chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId,
        taskId,
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Stop this response'
      },
      'typed',
      active.controller,
      () => registry.finish(requestId, 5),
      (event) => {
        events.push(event)
        if (event.type === 'delta') markStarted()
      }
    )

    await started
    expect(registry.cancel(requestId, 6).cancelled).toBe(false)
    expect(registry.cancel(requestId, 5).cancelled).toBe(true)
    expect(registry.cancel(requestId, 5).cancelled).toBe(false)
    await send

    expect(events.at(-1)?.type).toBe('stopped')
    expect(
      store
        .listConversationMessages(conversation.id)
        .find(({ content }) => content === 'Partial answer')
    ).toMatchObject({
      content: 'Partial answer',
      completion: 'stopped'
    })
  })

  it('keeps a completed response when Stop arrives just after request completion', async () => {
    const conversation = store.createConversation(randomUUID())
    const requestId = randomUUID()
    const taskId = randomUUID()
    const ownerId = 12
    const registry = new GatewayRequestRegistry()
    const active = registry.register({
      requestId,
      taskId,
      ownerId,
      conversationId: conversation.id
    })
    const chat = new ConversationChatService(store, gateway, randomUUID)
    const events: ConversationStreamEvent[] = []
    let cancellationResult = true

    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId,
        taskId,
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Finish before Stop'
      },
      'typed',
      active.controller,
      () => {
        const result = registry.finish(requestId, ownerId)
        cancellationResult = registry.cancel(requestId, ownerId).cancelled
        return result
      },
      (event) => events.push(event)
    )

    expect(cancellationResult).toBe(false)
    expect(events.at(-1)).toMatchObject({ requestId, type: 'done' })
    expect(
      store.listConversationMessages(conversation.id).find(({ role }) => role === 'assistant')
    ).toMatchObject({ content: 'Free compatible answer', completion: 'complete' })
  })

  it('caps oversized Unicode responses without splitting a surrogate pair', async () => {
    gateway = createGatewayService({ responseText: '😀'.repeat(50_001) })
    const conversation = store.createConversation(randomUUID())
    const events: GatewayStreamEvent[] = []
    const chat = new ConversationChatService(store, gateway, randomUUID)
    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Return a long answer'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => {
        if (event.type !== 'stopped') events.push(event)
      }
    )

    const saved = store
      .listConversationMessages(conversation.id)
      .find(({ role }) => role === 'assistant')
    expect(saved?.content).toBe('😀'.repeat(50_000))
    expect(saved?.content.length).toBe(CONVERSATION_LIMITS.messageChars)
    expect(saved?.completion).toBe('incomplete')
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'response_too_large'
    })
  })

  it('supports Gemini conversation sends alongside the compatible provider', async () => {
    const conversation = store.createConversation(randomUUID())
    const geminiKey = vault.addKey({
      label: 'Gemini test key',
      secret: 'private-gemini-test-secret'
    })
    const chat = new ConversationChatService(store, gateway, randomUUID)
    const events: ConversationStreamEvent[] = []
    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'gemini',
        keyId: geminiKey.id,
        userMessage: 'Send this through Gemini.'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => events.push(event)
    )
    expect(gateway.lastProvider).toBe('gemini')
    expect(gateway.lastSource).toBe('typed')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('sends only the current conversation text to the configured free provider', async () => {
    const conversation = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Earlier compatible context',
      source: 'typed'
    })
    const other = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: other.id,
      content: 'OTHER_COMPATIBLE_CONVERSATION',
      source: 'typed'
    })

    const chat = new ConversationChatService(store, gateway, randomUUID)
    const send = chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'Compatible current question'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      () => {}
    )
    await send
    expect(recordedPrompt).toContain('Earlier compatible context')
    expect(recordedPrompt).toContain('Compatible current question')
    expect(recordedPrompt).not.toContain('OTHER_COMPATIBLE_CONVERSATION')
  })

  it('blocks voice-originated compatible-provider requests before saving or calling the gateway', async () => {
    const conversation = store.createConversation(randomUUID())
    const chat = new ConversationChatService(store, gateway, randomUUID)
    const events: ConversationStreamEvent[] = []

    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: randomUUID(),
        modelId: 'configured-model',
        userMessage: 'Voice transcript'
      },
      'voice',
      new AbortController(),
      () => 'completed',
      (event) => events.push(event)
    )

    expect(store.listConversationMessages(conversation.id)).toEqual([])
    expect(gateway.lastSource).toBeUndefined()
    expect(events).toMatchObject([
      {
        type: 'error',
        code: 'voice_not_allowed'
      }
    ])
  })

  it('lists only currently usable configured models and caps model names', async () => {
    expect(() =>
      ConversationChatRequestSchema.parse({
        conversationId: randomUUID(),
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: compatibleKeyId,
        modelId: 'configured-model',
        userMessage: 'A transcript',
        source: 'voice'
      })
    ).toThrow()

    const models = await gateway.getModels()
    expect(models.map(({ provider }) => provider)).toEqual(['openai-compatible'])
    expect(JSON.stringify(models)).not.toContain('private-compatible-test-secret-value')
    expect(models[0]).toMatchObject({
      provider: 'openai-compatible',
      keyIds: [compatibleKeyId]
    })

    expect(() =>
      GatewayModelSchema.parse({
        id: 'openai-compatible:configured-model',
        provider: 'openai-compatible',
        model: 'x'.repeat(129),
        keyIds: []
      })
    ).toThrow()
    expect(() =>
      ConversationSummarySchema.parse({
        id: randomUUID(),
        title: 'x'.repeat(CONVERSATION_LIMITS.titleChars + 1),
        preview: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        archivedAt: null,
        pinned: false,
        messageCount: 0
      })
    ).toThrow()
  })

  function createGatewayService(
    options: { waitForCancel?: boolean; responseText?: string; resetBeforeResponse?: boolean } = {}
  ): RecordingGatewayService {
    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'gateway',
      actions: [
        {
          id: 'gemini-chat',
          name: 'Send chat to Gemini',
          description: 'Send the current conversation text to Gemini.',
          tier: 3,
          inputSchema: GEMINI_CHAT_PARAMS_SCHEMA
        },
        {
          id: 'openai-compatible-chat',
          name: 'Send chat to the configured provider',
          description: 'Send the current conversation text to the configured provider.',
          tier: 3,
          inputSchema: OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
        }
      ]
    })
    manifests.seal()
    const policy = new PolicyEngine({
      approvals,
      audit: {
        record: (entry) =>
          store.appendAuditEntry('policy.action', {
            toolId: entry.toolId,
            actionId: entry.actionId,
            taskId: entry.taskId,
            outcome: entry.outcome
          })
      },
      undoJournal: new InMemoryUndoJournal(),
      killSwitch: new KillSwitch(),
      manifests,
      createId: randomUUID
    })
    return new RecordingGatewayService(store, vault, policy, new GeminiAdapter(), options)
  }
})

let recordedPrompt = ''

class RecordingGatewayService extends GatewayService {
  lastAllowTools: boolean | undefined
  lastSource: 'typed' | 'voice' | 'test' | undefined
  lastProvider: 'gemini' | 'openai-compatible' | undefined
  lastContentApproval: unknown
  private readonly waitForCancel: boolean
  private readonly responseText: string
  private readonly resetBeforeResponse: boolean

  constructor(
    store: LocalStore,
    vault: GatewayKeyVault,
    policy: PolicyEngine,
    gemini: GeminiAdapter,
    options: { waitForCancel?: boolean; responseText?: string; resetBeforeResponse?: boolean }
  ) {
    super(
      store,
      vault,
      policy,
      gemini,
      () => {},
      () => new Date()
    )
    this.waitForCancel = options.waitForCancel ?? false
    this.responseText = options.responseText ?? 'Free compatible answer'
    this.resetBeforeResponse = options.resetBeforeResponse ?? false
  }

  override async streamChat(
    rawRequest: unknown,
    emit: (event: GatewayStreamEvent) => void,
    options: {
      allowTools?: boolean
      signal?: AbortSignal
      onStart?: () => void
      source?: 'typed' | 'voice' | 'test'
      contentApproval?: unknown
    } = {}
  ): Promise<void> {
    this.lastAllowTools = options.allowTools
    this.lastSource = options.source
    this.lastContentApproval = options.contentApproval
    const request = GatewayChatRequestSchema.parse(rawRequest)
    this.lastProvider = request.provider
    recordedPrompt = request.prompt
    options.onStart?.()
    if (this.waitForCancel) {
      emit({ requestId: request.requestId, type: 'delta', text: 'Partial answer' })
      if (!options.signal) throw new Error('The streaming test requires an abort signal.')
      if (!options.signal.aborted) {
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      return
    }
    if (this.resetBeforeResponse) {
      emit({ requestId: request.requestId, type: 'delta', text: 'Discarded retry output' })
      emit({ requestId: request.requestId, type: 'reset' })
    }
    emit({ requestId: request.requestId, type: 'delta', text: this.responseText })
    emit({ requestId: request.requestId, type: 'done' })
  }
}
