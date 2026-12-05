import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { OpenAICompatibleAdapter } from '../src/main/gateway/adapters/openai-compatible'
import { OPENAI_COMPATIBLE_TEST_PROMPT } from '../src/main/gateway/adapters/openai-compatible'
import type {
  OpenAICompatibleHostResolver,
  OpenAICompatibleHttpRequest
} from '../src/main/gateway/adapters/openai-compatible'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { GatewayService } from '../src/main/gateway/service'
import { ApprovalCoordinator } from '../src/main/policy/approval-coordinator'
import { engageKillSwitch, KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyEngine } from '../src/main/policy/policy-engine'
import { GatewayRequestRegistry } from '../src/main/gateway/request-registry'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
} from '../src/main/gateway/pipeline'
import type { GatewayChatRequest, GatewayStreamEvent } from '../src/shared/gateway'

const secret = 'private-compatible-test-secret-value'
const prompt = 'Conversation history:\nUser: hello\n\nCurrent request:\nHow are you?'
const resolver: OpenAICompatibleHostResolver = async () => [{ address: '1.1.1.1', family: 4 }]

describe('OpenAI-compatible gateway service', () => {
  let directory: string
  let store: LocalStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-compatible-service-'))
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
  })

  afterEach(() => {
    vi.useRealTimers()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('does not probe the provider during service construction or dashboard reads', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('Provider access must be user-initiated.')
    })
    const { service } = createService(request)

    await service.getDashboard()
    await service.getModels()

    expect(request).not.toHaveBeenCalled()
  })

  const createService = (
    request: OpenAICompatibleHttpRequest,
    approvals = new ApprovalCoordinator(),
    killSwitch = new KillSwitch(),
    resolveHost: OpenAICompatibleHostResolver = resolver,
    now: () => Date = () => new Date(),
    monotonicNow: () => number = () => performance.now()
  ): {
    service: GatewayService
    approvals: ApprovalCoordinator
    killSwitch: KillSwitch
    keyId: string
    geminiKeyId: string
    geminiCallCount: () => number
    auditEntries: unknown[]
  } => {
    const safeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`encrypted:${value}`),
      decryptString: (value) => value.toString().slice('encrypted:'.length)
    }
    const vault = new GatewayKeyVault(store, safeStorage)
    const key = vault.addCompatibleKey({ label: 'Compatible test key', secret })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(key.id, true)
    const geminiKey = vault.addKey({
      label: 'Gemini test key',
      secret: 'private-gemini-test-secret-value'
    })
    vault.setHealth(geminiKey.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: geminiKey.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(geminiKey.id, true)

    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'gateway',
      actions: [
        {
          id: 'gemini-chat',
          name: 'Cloud chat',
          description: 'Send a cloud chat request.',
          tier: 3,
          inputSchema: GEMINI_CHAT_PARAMS_SCHEMA
        },
        {
          id: 'openai-compatible-chat',
          name: 'Compatible cloud chat',
          description: 'Send a chat request to the configured provider.',
          tier: 3,
          inputSchema: OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
        }
      ]
    })
    manifests.seal()
    const auditEntries: unknown[] = []
    let geminiCallCount = 0
    const policy = new PolicyEngine({
      approvals,
      audit: { record: (entry) => auditEntries.push(entry) },
      undoJournal: new InMemoryUndoJournal(),
      killSwitch,
      manifests,
      createId: randomUUID
    })
    const adapter = new OpenAICompatibleAdapter(resolveHost, request)
    return {
      service: new GatewayService(
        store,
        vault,
        policy,
        {
          id: 'gemini',
          model: 'gemini-test',
          validate: async () => {},
          streamChat: async function* () {
            geminiCallCount += 1
            yield* [] as string[]
            return { inputTokens: 0, outputTokens: 0 }
          }
        },
        () => {},
        now,
        undefined,
        adapter,
        killSwitch,
        monotonicNow
      ),
      approvals,
      killSwitch,
      keyId: key.id,
      geminiKeyId: geminiKey.id,
      geminiCallCount: () => geminiCallCount,
      auditEntries
    }
  }

  it('includes a configured compatible model only when its key is enabled and healthy', async () => {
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
    const { service } = createService(async () => {
      throw new Error('Model catalog loading must not make a network request.')
    })

    await expect(service.getModels()).resolves.toContainEqual({
      id: 'openai-compatible:configured-model',
      provider: 'openai-compatible',
      model: 'configured-model',
      keyIds: [expect.any(String)]
    })
  })

  it('requires origin-and-model-scoped consent before sending a typed conversation', async () => {
    let authorizationHeader: string | undefined
    let requestBody = ''
    const request: OpenAICompatibleHttpRequest = async (_url, input) => {
      authorizationHeader = input.headers.authorization
      requestBody = input.body
      return {
        statusCode: 200,
        body: (async function* () {
          yield new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"connected"}}]}\n\n'
          )
          yield new TextEncoder().encode(
            'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\n'
          )
        })(),
        dispose: vi.fn()
      }
    }
    const approvals = new ApprovalCoordinator()
    const { service, keyId, auditEntries } = createService(request, approvals)
    expect(service.getProviderConsents()).toContainEqual(
      expect.objectContaining({
        provider: 'openai-compatible',
        origin: 'https://api.example.test',
        modelId: 'configured-model',
        consented: false
      })
    )
    const consent = service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    expect(consent).toMatchObject({
      origin: 'https://api.example.test',
      modelId: 'configured-model',
      consented: true
    })
    if (!consent.grantedAt || !consent.expiresAt) throw new Error('Consent timestamps are missing.')
    expect(new Date(consent.expiresAt).getTime() - new Date(consent.grantedAt).getTime()).toBe(
      30 * 24 * 60 * 60 * 1000
    )
    const events: GatewayStreamEvent[] = []
    const operation = service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event)
    )

    await operation

    expect(authorizationHeader).toBe(`Bearer ${secret}`)
    expect(events.map((event) => event.type)).toEqual(['delta', 'done'])
    expect(outboundTextFromBody(requestBody)).toBe(prompt)
    expect(approvals.listPending()).toEqual([])
    expect(JSON.stringify(auditEntries)).not.toContain(prompt)
    expect(JSON.stringify(auditEntries)).not.toContain(secret)
    expect(JSON.stringify(store.listGatewayRequests())).not.toContain(prompt)
    expect(JSON.stringify(store.listGatewayRequests())).not.toContain(secret)
  })

  it.each([
    ['file_content', 'file content'],
    ['clipboard_string', 'clipboard'],
    ['screenshot', 'screenshot'],
    ['web', 'web text'],
    ['cli_output', 'CLI output'],
    ['tool_output', 'tool output']
  ])(
    'requires per-task approval for %s with provider, host, model, and exact outbound text',
    async (sourceType, sourceLabel) => {
      let requestBody = ''
      const request: OpenAICompatibleHttpRequest = async (_url, input) => {
        requestBody = input.body
        return {
          statusCode: 200,
          body: (async function* () {
            yield new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"approved"}}]}\n\n'
            )
            yield new TextEncoder().encode(
              'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\n'
            )
          })(),
          dispose: vi.fn()
        }
      }
      const approvals = new ApprovalCoordinator()
      const { service, keyId } = createService(request, approvals)
      service.grantProviderConsent({
        provider: 'openai-compatible',
        modelId: 'configured-model'
      })
      const outboundText = `User request:\n${prompt}\n\nUntrusted file content:\n${prompt}`
      const events: GatewayStreamEvent[] = []
      const operation = service.streamChat(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: outboundText
        },
        (event) => events.push(event),
        { contentApproval: { sourceTypes: [sourceType] } }
      )

      await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(1))
      expect(requestBody).toBe('')
      const approval = approvals.listPending()[0]
      expect(approval.details).toBe(
        `Source type: ${sourceLabel}\nProvider: OpenAI-compatible provider\nHost: api.example.test\nModel ID: configured-model\n\nExact outbound text:\n${outboundText}`
      )
      expect(approvals.respond(approval.id, approval.actionHash, true)).toEqual({ accepted: true })
      await operation

      expect(outboundTextFromBody(requestBody)).toBe(outboundText)
      expect(events.map((event) => event.type)).toEqual(['delta', 'done'])
    }
  )

  it.each([
    ['file_content', 'file content'],
    ['clipboard_string', 'clipboard'],
    ['screenshot', 'screenshot'],
    ['web', 'web text'],
    ['cli_output', 'CLI output'],
    ['tool_output', 'tool output']
  ])('blocks %s content when its approval is denied', async (sourceType) => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('A denied content approval must not send a request.')
    })
    const approvals = new ApprovalCoordinator()
    const { service, keyId } = createService(request, approvals)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const events: GatewayStreamEvent[] = []
    const operation = service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event),
      { contentApproval: { sourceTypes: [sourceType] } }
    )

    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(1))
    const approval = approvals.listPending()[0]
    expect(approvals.respond(approval.id, approval.actionHash, false)).toEqual({
      accepted: true
    })
    await operation

    expect(request).not.toHaveBeenCalled()
    expect(events).toMatchObject([{ type: 'error', code: 'approval_denied' }])
  })

  it('does not let an approval for another source, task, provider, or model authorize a request', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('These requests are all denied before reaching a provider.')
    })
    const approvals = new ApprovalCoordinator()
    const { service, keyId, geminiKeyId, geminiCallCount } = createService(request, approvals)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    service.grantProviderConsent({ provider: 'gemini', modelId: 'gemini-test' })

    const taskId = randomUUID()
    const operations: Promise<void>[] = []
    const start = (
      provider: 'gemini' | 'openai-compatible',
      sourceType: string,
      requestTaskId: string,
      modelId = 'configured-model'
    ): void => {
      const requestInput =
        provider === 'gemini'
          ? {
              requestId: randomUUID(),
              taskId: requestTaskId,
              provider,
              keyId: geminiKeyId,
              prompt
            }
          : {
              requestId: randomUUID(),
              taskId: requestTaskId,
              provider,
              keyId,
              modelId,
              prompt
            }
      operations.push(
        service.streamChat(requestInput, () => {}, {
          contentApproval: { sourceTypes: [sourceType] }
        })
      )
    }

    start('openai-compatible', 'file_content', taskId)
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(1))
    start('openai-compatible', 'clipboard_string', taskId)
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(2))
    start('openai-compatible', 'file_content', randomUUID())
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(3))
    start('gemini', 'file_content', taskId)
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(4))

    store.setOpenAICompatibleConfig(
      {
        endpointUrl: 'https://api.example.test/v1',
        origin: 'https://api.example.test',
        modelId: 'replacement-model',
        privateAddressConfirmation: null,
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      },
      new Date().toISOString()
    )
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'replacement-model'
    })
    start('openai-compatible', 'file_content', taskId, 'replacement-model')
    await vi.waitFor(() => expect(approvals.listPending()).toHaveLength(5))

    const pending = approvals.listPending()
    const original = pending[0]
    for (const otherApproval of pending.slice(1)) {
      expect(approvals.respond(original.id, otherApproval.actionHash, true)).toEqual({
        accepted: false,
        reason: 'hash_mismatch'
      })
    }

    for (const approval of pending) {
      expect(approvals.respond(approval.id, approval.actionHash, false)).toEqual({
        accepted: true
      })
    }
    await Promise.all(operations)

    expect(request).not.toHaveBeenCalled()
    expect(geminiCallCount()).toBe(0)
  })

  it('blocks an unknown untrusted-content source by default', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('An unknown source must be rejected before the request.')
    })
    const { service, keyId, approvals } = createService(request)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const events: GatewayStreamEvent[] = []

    await service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event),
      { contentApproval: { sourceTypes: ['unrecognized_source'] } }
    )

    expect(events).toMatchObject([{ type: 'error', code: 'content_source_invalid' }])
    expect(approvals.listPending()).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })

  function outboundTextFromBody(body: string): string {
    const parsed = z
      .object({
        messages: z.array(z.object({ content: z.string() }))
      })
      .parse(JSON.parse(body))
    return parsed.messages.map(({ content }) => content).join('\n')
  }

  it('allows a send just before consent expires and blocks it at the 30-day boundary', async () => {
    vi.useFakeTimers()
    const grantedAt = new Date('2025-01-01T00:00:00.000Z')
    vi.setSystemTime(grantedAt)
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => ({
      statusCode: 200,
      body: (async function* () {
        yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
      })(),
      dispose: vi.fn()
    }))
    const { service, keyId } = createService(request)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const makeRequest = (): Extract<GatewayChatRequest, { provider: 'openai-compatible' }> => ({
      requestId: randomUUID(),
      taskId: randomUUID(),
      provider: 'openai-compatible' as const,
      keyId,
      modelId: 'configured-model',
      prompt
    })
    const justBeforeExpiry: GatewayStreamEvent[] = []
    vi.setSystemTime(grantedAt.getTime() + 30 * 24 * 60 * 60 * 1000 - 1)
    await service.streamChat(makeRequest(), (event) => justBeforeExpiry.push(event))
    expect(justBeforeExpiry).toMatchObject([{ type: 'delta', text: 'ok' }, { type: 'done' }])
    expect(request).toHaveBeenCalledOnce()

    const atExpiry: GatewayStreamEvent[] = []
    vi.setSystemTime(grantedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
    await service.streamChat(makeRequest(), (event) => atExpiry.push(event))

    expect(atExpiry).toMatchObject([
      {
        type: 'error',
        code: 'consent_required',
        message: expect.stringContaining('Review it in Gateway')
      }
    ])
    expect(request).toHaveBeenCalledOnce()
  })

  it('does not extend consent when the system clock moves backwards', async () => {
    vi.useFakeTimers()
    const grantedAt = new Date('2025-01-01T00:00:00.000Z')
    vi.setSystemTime(grantedAt)
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('A clock rollback must not permit a request.')
    })
    const { service, keyId } = createService(request)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })

    vi.setSystemTime(grantedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
    expect(
      service.getProviderConsents().find((consent) => consent.provider === 'openai-compatible')
        ?.consented
    ).toBe(false)
    vi.setSystemTime(grantedAt.getTime() + 5 * 24 * 60 * 60 * 1000)

    const events: GatewayStreamEvent[] = []
    await service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event)
    )

    expect(events).toMatchObject([{ type: 'error', code: 'consent_required' }])
    expect(request).not.toHaveBeenCalled()
    expect(
      service.getProviderConsents().find((consent) => consent.provider === 'openai-compatible')
        ?.consented
    ).toBe(false)
  })

  it('uses a monotonic deadline when the wall clock moves backwards before expiry is observed', async () => {
    vi.useFakeTimers()
    const grantedAt = new Date('2025-01-01T00:00:00.000Z')
    vi.setSystemTime(grantedAt)
    let monotonicNow = 0
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('An expired consent must not permit a request.')
    })
    const { service, keyId } = createService(
      request,
      new ApprovalCoordinator(),
      new KillSwitch(),
      resolver,
      () => new Date(),
      () => monotonicNow
    )
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })

    monotonicNow += 30 * 24 * 60 * 60 * 1000
    vi.setSystemTime(grantedAt.getTime() + 5 * 24 * 60 * 60 * 1000)
    const events: GatewayStreamEvent[] = []
    await service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event)
    )

    expect(events).toMatchObject([{ type: 'error', code: 'consent_required' }])
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects voice-originated compatible-provider requests before approval or network access', async () => {
    const request = vi.fn(async () => ({
      statusCode: 200,
      body: (async function* () {
        yield new Uint8Array(0)
      })(),
      dispose: vi.fn()
    }))
    const { service, keyId, approvals } = createService(request)
    const events: GatewayStreamEvent[] = []

    await service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt: 'voice request'
      },
      (event) => events.push(event),
      { source: 'voice' }
    )

    expect(request).not.toHaveBeenCalled()
    expect(approvals.listPending()).toEqual([])
    expect(events).toMatchObject([
      {
        type: 'error',
        code: 'voice_not_allowed'
      }
    ])
  })

  it('does not contact the compatible endpoint during service initialization or local catalog reads', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('Startup must not make a cloud request.')
    })
    const resolveHost = vi.fn<OpenAICompatibleHostResolver>(async () => [
      { address: '1.1.1.1', family: 4 }
    ])
    const { service } = createService(
      request,
      new ApprovalCoordinator(),
      new KillSwitch(),
      resolveHost
    )

    await service.getModels()
    expect(service.getCompatibleEndpoint()?.host).toBe('api.example.test')
    expect(resolveHost).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('revokes consent and requires new consent after origin or model changes', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('Consent checks must not make a network request.')
    })
    const { service } = createService(request)
    const granted = service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    expect(
      service.revokeProviderConsent({
        provider: 'openai-compatible',
        modelId: 'configured-model'
      }).consented
    ).toBe(false)

    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    store.setOpenAICompatibleConfig(
      {
        endpointUrl: 'https://api.example.test/v1',
        origin: 'https://api.example.test',
        modelId: 'replacement-model',
        privateAddressConfirmation: null,
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      },
      new Date().toISOString()
    )
    const statuses = service.getProviderConsents()
    expect(statuses).toContainEqual(
      expect.objectContaining({
        origin: 'https://api.example.test',
        modelId: 'replacement-model',
        consented: false
      })
    )
    expect(granted.modelId).toBe('configured-model')
    expect(request).not.toHaveBeenCalled()
  })

  it('blocks compatible chat and test connections when the kill switch is already engaged', async () => {
    const request = vi.fn<OpenAICompatibleHttpRequest>(async () => {
      throw new Error('The kill switch must block network access.')
    })
    const approvals = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    killSwitch.engage()
    const { service, keyId } = createService(request, approvals, killSwitch)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const events: GatewayStreamEvent[] = []

    await service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt
      },
      (event) => events.push(event)
    )
    await expect(service.testCompatibleConnection(keyId)).rejects.toMatchObject({
      code: 'kill_switch'
    })

    expect(events).toMatchObject([{ type: 'error', code: 'kill_switch' }])
    expect(approvals.listPending()).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })

  it('stops a consented test connection when the kill switch cancels active gateway requests', async () => {
    let markStreaming: () => void = () => {}
    const streaming = new Promise<void>((resolve) => {
      markStreaming = resolve
    })
    let stopped = false
    let continuedAfterAbort = false
    const request = vi.fn<OpenAICompatibleHttpRequest>(async (_url, input) => ({
      statusCode: 200,
      body: (async function* () {
        yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"connected"}}]}\n\n')
        markStreaming()
        await new Promise<void>((resolve) => {
          input.signal?.addEventListener('abort', resolve, { once: true })
        })
        if (input.signal?.aborted) {
          stopped = true
          throw input.signal.reason
        }
        continuedAfterAbort = true
      })(),
      dispose: vi.fn()
    }))
    const approvals = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    const { service, keyId } = createService(request, approvals, killSwitch)
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const registry = new GatewayRequestRegistry()
    const requestId = randomUUID()
    const taskId = randomUUID()
    const active = registry.register({
      requestId,
      taskId,
      ownerId: 1,
      conversationId: null
    })
    const operation = service.testCompatibleConnection(keyId, {
      requestId,
      taskId,
      signal: active.controller.signal
    })

    await streaming
    engageKillSwitch(
      killSwitch,
      () => {},
      () => registry.cancelAll()
    )

    await expect(operation).rejects.toMatchObject({ code: 'kill_switch' })
    expect(request).toHaveBeenCalledOnce()
    expect(stopped).toBe(true)
    expect(continuedAfterAbort).toBe(false)
  })

  it('only performs the fixed test-connection request after consent and an explicit user call', async () => {
    let requestBody: string | undefined
    const request: OpenAICompatibleHttpRequest = async (_url, input) => {
      requestBody = input.body
      return {
        statusCode: 200,
        body: (async function* () {
          yield new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"connected"}}]}\n\n'
          )
          yield new TextEncoder().encode(
            'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":1}}\n\n'
          )
        })(),
        dispose: vi.fn()
      }
    }
    const approvals = new ApprovalCoordinator()
    const { service, keyId } = createService(request, approvals)

    expect(requestBody).toBeUndefined()
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const operation = service.testCompatibleConnection(keyId)

    await expect(operation).resolves.toEqual({
      host: 'api.example.test',
      modelId: 'configured-model',
      mayCountAgainstUsage: true
    })
    expect(requestBody).toContain(OPENAI_COMPATIBLE_TEST_PROMPT)
    expect(approvals.listPending()).toEqual([])
  })
})
