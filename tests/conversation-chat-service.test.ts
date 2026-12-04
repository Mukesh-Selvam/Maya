import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationChatService } from '../src/main/conversation/chat-service'
import { GeminiAdapter } from '../src/main/gateway/adapters/gemini'
import { OLLAMA_MODEL, OllamaAdapter } from '../src/main/gateway/adapters/ollama'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { GatewayService } from '../src/main/gateway/service'
import { GatewayRequestRegistry } from '../src/main/gateway/request-registry'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  OLLAMA_CHAT_PARAMS_SCHEMA,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
} from '../src/main/gateway/pipeline'
import { ApprovalCoordinator } from '../src/main/policy/approval-coordinator'
import { KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyEngine } from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'
import { GatewayModelSchema, type GatewayStreamEvent } from '../src/shared/gateway'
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
  let ollama: OllamaAdapter

  const safeStorage: SafeStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString()
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-conversation-chat-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
    approvals = new ApprovalCoordinator()
    vault = new GatewayKeyVault(store, safeStorage, randomUUID)
    ollama = createOllamaAdapter()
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
        provider: 'ollama',
        userMessage: 'Current request'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      (event) => {
        if (event.type !== 'stopped') events.push(event)
      }
    )

    expect(ollamaPrompt).toContain('Current conversation history')
    expect(ollamaPrompt).toContain('Previous reply')
    expect(ollamaPrompt).toContain('Current request')
    expect(ollamaPrompt).not.toContain('DO_NOT_SEND_OTHER_CONVERSATION')
    expect(ollamaPrompt).not.toContain('MEMORY_OR_FILE_CONTEXT')
    expect(gateway.lastAllowTools).toBe(false)
    expect(events.map((event) => event.type)).toEqual(['delta', 'done'])
    expect(
      store
        .listConversationMessages(conversation.id)
        .find(({ content }) => content === 'Local answer')
    ).toMatchObject({
      content: 'Local answer',
      completion: 'complete'
    })
    const auditText = JSON.stringify(store.listAuditEntries())
    for (const privateText of [
      'Current conversation history',
      'Previous reply',
      'Current request',
      'Local answer'
    ]) {
      expect(auditText).not.toContain(privateText)
    }
  })

  it('persists partial output as stopped and cancellation is sender-bound', async () => {
    const streamingOllama = createOllamaAdapter(true)
    gateway = createGatewayService(streamingOllama)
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
        provider: 'ollama',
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
        provider: 'ollama',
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
    ).toMatchObject({ content: 'Local answer', completion: 'complete' })
  })

  it('caps oversized Unicode responses without splitting a surrogate pair', async () => {
    gateway = createGatewayService(createOllamaAdapter(false, '😀'.repeat(50_001)))
    const conversation = store.createConversation(randomUUID())
    const events: GatewayStreamEvent[] = []
    const chat = new ConversationChatService(store, gateway, randomUUID)
    await chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'ollama',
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

  it('shows the exact current-conversation text and provider in cloud approval', async () => {
    const key = vault.addKey({ label: 'Temporary test key', secret: 'private-test-secret-value' })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000_000 })
    vault.setEnabled(key.id, true)

    const conversation = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      content: 'Earlier approved-context line',
      source: 'typed'
    })
    const other = store.createConversation(randomUUID())
    store.appendConversationUserMessage({
      id: randomUUID(),
      conversationId: other.id,
      content: 'OTHER_CONVERSATION_SECRET',
      source: 'typed'
    })

    const chat = new ConversationChatService(store, gateway, randomUUID)
    const send = chat.sendMessage(
      {
        conversationId: conversation.id,
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'gemini',
        keyId: key.id,
        userMessage: 'Exact outbound question'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      () => {}
    )
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(1))

    const approval = approvals.listPending()[0]
    expect(approval.actionName).toBe('Send chat to Google Gemini')
    expect(approval.details).toBe(
      'User:\nEarlier approved-context line\n\nUser:\nExact outbound question'
    )
    expect(approval.details).not.toContain('OTHER_CONVERSATION_SECRET')
    approvals.respond(approval.id, approval.actionHash, false)
    await send
  })

  it('approves compatible-provider sends with only the current conversation text', async () => {
    store.setOpenAICompatibleConfig(
      {
        endpointUrl: 'https://api.example.test/v1',
        origin: 'https://api.example.test',
        modelId: 'configured-model',
        privateAddressConfirmation: null,
        freeNotBilled: false,
        inputPriceNanoUsdPerMillion: 100_000,
        outputPriceNanoUsdPerMillion: 200_000
      },
      new Date().toISOString()
    )
    const key = vault.addCompatibleKey({
      label: 'Compatible test key',
      secret: 'private-compatible-test-secret-value'
    })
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
        keyId: key.id,
        modelId: 'configured-model',
        userMessage: 'Compatible current question'
      },
      'typed',
      new AbortController(),
      () => 'completed',
      () => {}
    )
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(1))

    const approval = approvals.listPending()[0]
    expect(approval.actionName).toBe('Send chat to the configured provider')
    expect(approval.details).toBe(
      'Provider: OpenAI-compatible\nHost: api.example.test\nModel ID: configured-model\n\n' +
        'User:\nEarlier compatible context\n\nUser:\nCompatible current question'
    )
    expect(approval.details).not.toContain('OTHER_COMPATIBLE_CONVERSATION')
    approvals.respond(approval.id, approval.actionHash, false)
    await send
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
        provider: 'ollama',
        userMessage: 'A transcript',
        source: 'voice'
      })
    ).toThrow()

    const localModels = await gateway.getModels()
    expect(localModels).toEqual([
      {
        id: 'ollama',
        provider: 'ollama',
        model: OLLAMA_MODEL,
        keyIds: [],
        localOnly: true,
        requiresApproval: false
      }
    ])

    const key = vault.addKey({ label: 'Ready', secret: 'private-test-secret-value' })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000_000 })
    vault.setEnabled(key.id, true)
    const models = await gateway.getModels()
    expect(models.map(({ provider }) => provider)).toEqual(['ollama', 'gemini'])
    expect(JSON.stringify(models)).not.toContain('private-test-secret-value')
    expect(models[1]).toMatchObject({
      provider: 'gemini',
      keyIds: [key.id],
      localOnly: false,
      requiresApproval: true
    })

    expect(() =>
      GatewayModelSchema.parse({
        id: 'ollama',
        provider: 'ollama',
        model: 'x'.repeat(129),
        keyIds: [],
        localOnly: true,
        requiresApproval: false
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
        messageCount: 0
      })
    ).toThrow()
  })

  function createGatewayService(adapter = ollama): RecordingGatewayService {
    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'gateway',
      actions: [
        {
          id: 'ollama-chat',
          name: 'Run local chat',
          description: 'Run local chat.',
          tier: 0,
          inputSchema: OLLAMA_CHAT_PARAMS_SCHEMA
        },
        {
          id: 'gemini-chat',
          name: 'Send chat to Google Gemini',
          description: 'Send the current conversation text to Google Gemini for processing.',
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
    return new RecordingGatewayService(store, vault, policy, new GeminiAdapter(), adapter)
  }
})

let ollamaPrompt = ''

class RecordingGatewayService extends GatewayService {
  lastAllowTools: boolean | undefined
  lastSource: 'typed' | 'voice' | 'test' | undefined

  override streamChat(
    rawRequest: unknown,
    emit: (event: GatewayStreamEvent) => void,
    options: {
      allowTools?: boolean
      signal?: AbortSignal
      onStart?: () => void
      source?: 'typed' | 'voice' | 'test'
    } = {}
  ): Promise<void> {
    this.lastAllowTools = options.allowTools
    this.lastSource = options.source
    return super.streamChat(rawRequest, emit, options)
  }
}

function createOllamaAdapter(waitForCancel = false, responseText = 'Local answer'): OllamaAdapter {
  const encoder = new TextEncoder()
  return new OllamaAdapter(async (input, init) => {
    if (String(input).endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [{ name: OLLAMA_MODEL }] }))
    }
    if (waitForCancel) {
      const signal = init?.signal
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const body = JSON.parse(String(init?.body)) as {
              messages: Array<{ content: string }>
            }
            ollamaPrompt = body.messages[0]?.content ?? ''
            controller.enqueue(
              encoder.encode('{"message":{"content":"Partial answer"},"done":false}\n')
            )
            signal?.addEventListener('abort', () => controller.error(new Error('aborted')), {
              once: true
            })
          },
          pull() {
            if (init?.signal?.aborted) throw init.signal.reason
          }
        })
      )
    }
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
    ollamaPrompt = body.messages[0]?.content ?? ''
    return new Response(
      [
        JSON.stringify({ message: { content: responseText }, done: false }),
        JSON.stringify({ done: true, prompt_eval_count: 4, eval_count: 2 })
      ].join('\n') + '\n'
    )
  })
}
