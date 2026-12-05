import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayService } from '../src/main/gateway/service'
import { GeminiAdapter } from '../src/main/gateway/adapters/gemini'
import { OpenAICompatibleAdapter } from '../src/main/gateway/adapters/openai-compatible'
import type { OpenAICompatibleHttpRequest } from '../src/main/gateway/adapters/openai-compatible'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { ApprovalCoordinator } from '../src/main/policy/approval-coordinator'
import { KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyEngine } from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'
import {
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
} from '../src/main/gateway/pipeline'
import type { GatewayStreamEvent } from '../src/shared/gateway'

describe('GatewayService cancellation', () => {
  let directory: string
  let store: LocalStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-gateway-service-cancel-'))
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
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('stops the consented compatible-provider response and emits no completion event', async () => {
    const approvals = new ApprovalCoordinator()
    const safeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString()
    }
    const vault = new GatewayKeyVault(store, safeStorage)
    const key = vault.addCompatibleKey({
      label: 'Compatible test key',
      secret: 'private-compatible-test-secret-value'
    })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(key.id, true)

    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'gateway',
      actions: [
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
    const policy = new PolicyEngine({
      approvals,
      audit: { record: () => undefined },
      undoJournal: new InMemoryUndoJournal(),
      killSwitch: new KillSwitch(),
      manifests,
      createId: randomUUID
    })

    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let responseStopped = false
    const request: OpenAICompatibleHttpRequest = async (_url, input) => ({
      statusCode: 200,
      body: (async function* () {
        yield new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
        )
        await new Promise<void>((resolve) => {
          input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        responseStopped = true
      })(),
      dispose: vi.fn()
    })
    const service = new GatewayService(
      store,
      vault,
      policy,
      new GeminiAdapter(),
      () => undefined,
      () => new Date(),
      undefined,
      new OpenAICompatibleAdapter(
        async () => [{ address: '1.1.1.1', family: 4 }],
        request
      )
    )
    service.grantProviderConsent({
      provider: 'openai-compatible',
      modelId: 'configured-model'
    })
    const controller = new AbortController()
    const events: GatewayStreamEvent[] = []
    const operation = service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId: key.id,
        modelId: 'configured-model',
        prompt: 'stop this response'
      },
      (event) => {
        events.push(event)
        if (event.type === 'delta') markStarted()
      },
      { signal: controller.signal }
    )

    await started
    controller.abort(new Error('stopped'))
    await operation

    expect(responseStopped).toBe(true)
    expect(events.map((event) => event.type)).toEqual(['delta'])
    expect(events.some((event) => event.type === 'done' || event.type === 'error')).toBe(false)
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'cancelled'
    })
  })
})
