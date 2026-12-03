import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { GatewayPipeline, GatewayPipelineError } from '../src/main/gateway/pipeline'
import { GatewayProviderError } from '../src/main/gateway/provider'
import type {
  GatewayConversationMessage,
  GatewayProvider,
  GatewayProviderChunk,
  GatewayUsage
} from '../src/main/gateway/provider'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'

describe('Gateway key vault and pipeline', () => {
  let directory: string
  let store: LocalStore
  let vault: GatewayKeyVault

  const safeStorage: SafeStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${Buffer.from(value).toString('base64')}`),
    decryptString: (encrypted) =>
      Buffer.from(encrypted.toString().slice('encrypted:'.length), 'base64').toString()
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-gateway-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
    vault = new GatewayKeyVault(store, safeStorage)
  })

  afterEach(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const createReadyKey = (): string => {
    const key = vault.addKey({ label: 'Test key', secret: 'private-test-secret-value' })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(key.id, true)
    return key.id
  }

  it('encrypts the stored value and only returns masked key metadata', () => {
    const key = vault.addKey({ label: 'Personal', secret: 'private-test-secret-value' })
    const stored = store.getGatewayKey(key.id)

    expect(key.maskedKey).toBe('••••••••')
    expect(JSON.stringify(key)).not.toContain('private-test-secret-value')
    expect(stored?.encryptedSecret?.toString()).not.toContain('private-test-secret-value')
    expect(vault.getSecretForValidation(key.id)).toBe('private-test-secret-value')
  })

  it('fails closed without safeStorage and rejects unknown key input fields', () => {
    const unavailableVault = new GatewayKeyVault(store, {
      ...safeStorage,
      isEncryptionAvailable: () => false
    })

    expect(() =>
      unavailableVault.addKey({
        label: 'Personal',
        secret: 'private-test-secret-value',
        unexpected: true
      })
    ).toThrow()
    expect(() =>
      unavailableVault.addKey({ label: 'Personal', secret: 'private-test-secret-value' })
    ).toThrow('Secure key storage is unavailable')
    expect(store.listGatewayKeys()).toHaveLength(0)
  })

  it('blocks cloud calls before contacting a provider when the budget is insufficient', async () => {
    const key = vault.addKey({ label: 'Budgeted', secret: 'private-test-secret-value' })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1 })
    vault.setEnabled(key.id, true)

    const gemini = createProvider('gemini', async function* () {
      yield 'unexpected'
      throw new Error('Provider must not be called.')
    })
    const ollama = createProvider('ollama', async function* () {
      yield 'unexpected'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama })

    await expect(
      pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'gemini',
          keyId: key.id,
          prompt: 'hello'
        },
        () => {}
      )
    ).rejects.toMatchObject<Partial<GatewayPipelineError>>({ code: 'budget_exceeded' })
    expect(gemini.calls).toBe(0)
    expect(store.listGatewayRequests()[0]?.status).toBe('blocked')
  })

  it('retries Gemini and falls back to local Ollama after repeated provider failure', async () => {
    const keyId = createReadyKey()
    const gemini = createProvider('gemini', async function* () {
      yield 'unexpected'
      throw new GatewayProviderError('provider_unavailable', true, 'Unavailable.')
    })
    const ollama = createProvider('ollama', async function* () {
      yield 'local '
      yield 'reply'
      return { inputTokens: 5, outputTokens: 2 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama }, () => {}, {
      sleep: async () => {}
    })
    let emitted = ''

    await pipeline.run(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'gemini',
        keyId,
        prompt: 'hello'
      },
      (event) => {
        if (event.type === 'delta') emitted += event.text
        if (event.type === 'reset') emitted = ''
      }
    )

    expect(gemini.calls).toBe(2)
    expect(ollama.calls).toBe(1)
    expect(emitted).toBe('local reply')
    const records = store.listGatewayRequests()
    expect(records.map((request) => request.status).sort()).toEqual(['failed', 'failed', 'success'])
    expect(
      records.some((request) => request.provider === 'ollama' && request.status === 'success')
    ).toBe(true)
  })

  it('serves a cached response without a second provider call', async () => {
    const ollama = createProvider('ollama', async function* () {
      yield 'cached'
      return { inputTokens: 2, outputTokens: 1 }
    })
    const gemini = createProvider('gemini', async function* () {
      yield 'unused'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama })
    const firstRequest = {
      taskId: randomUUID(),
      provider: 'ollama' as const,
      prompt: 'same question'
    }

    await pipeline.run({ ...firstRequest, requestId: randomUUID() }, () => {})
    await pipeline.run({ ...firstRequest, requestId: randomUUID() }, () => {})

    expect(ollama.calls).toBe(1)
    expect(
      store
        .listGatewayRequests()
        .map((request) => request.status)
        .sort()
    ).toEqual(['cached', 'success'])
  })

  it('executes a model tool call and sends its result back for a final answer', async () => {
    let toolHandlerCalls = 0
    let providerCalls = 0
    const ollama: GatewayProvider = {
      id: 'ollama',
      model: 'test-ollama',
      validate: async () => {},
      streamChat: async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      },
      streamToolChat: async function* (
        messages: GatewayConversationMessage[]
      ): AsyncGenerator<GatewayProviderChunk, GatewayUsage, void> {
        providerCalls += 1
        if (messages.some((message) => message.role === 'tool')) {
          expect(messages.at(-1)?.text).toContain('found.txt')
          yield { type: 'text', text: 'I found the file.' }
        } else {
          yield {
            type: 'tool-call',
            id: 'call-1',
            name: 'files__search',
            arguments: { path: 'C:\\approved', query: 'found' }
          }
        }
        return { inputTokens: 4, outputTokens: 2 }
      }
    }
    const gemini = createProvider('gemini', async function* () {
      yield 'unused'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama })
    let response = ''

    await pipeline.run(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'ollama',
        prompt: 'Find my notes'
      },
      (event) => {
        if (event.type === 'delta') response += event.text
      },
      {
        tools: [
          {
            name: 'files__search',
            description: 'Search approved files',
            parameters: { type: 'object', additionalProperties: false }
          }
        ],
        execute: async (name, args) => {
          toolHandlerCalls += 1
          expect(name).toBe('files__search')
          expect(args).toEqual({ path: 'C:\\approved', query: 'found' })
          return ['C:\\approved\\found.txt']
        }
      }
    )

    expect(toolHandlerCalls).toBe(1)
    expect(providerCalls).toBe(2)
    expect(response).toBe('I found the file.')
    expect(store.listGatewayRequests()[0]?.status).toBe('success')
  })

  it('records cancellation and does not retry or stream again after abort', async () => {
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let streamContinuedAfterAbort = false
    const sleep = vi.fn(async () => {})
    const ollama = createProvider('ollama', async function* (signal) {
      markStarted()
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      if (signal?.aborted) {
        throw signal.reason
      }
      streamContinuedAfterAbort = true
      yield 'must never be emitted'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const gemini = createProvider('gemini', async function* () {
      yield 'must not be called'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama }, () => {}, {
      sleep,
      maxAttempts: 3
    })
    const controller = new AbortController()
    const emitted: string[] = []
    const request = pipeline.run(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'ollama',
        prompt: 'cancel this'
      },
      (event) => {
        if (event.type === 'delta') emitted.push(event.text)
      },
      undefined,
      controller.signal
    )

    await started
    controller.abort(new Error('cancelled by voice stop'))
    await expect(request).rejects.toThrow('cancelled by voice stop')

    expect(ollama.calls).toBe(1)
    expect(gemini.calls).toBe(0)
    expect(sleep).not.toHaveBeenCalled()
    expect(streamContinuedAfterAbort).toBe(false)
    expect(emitted).toEqual([])
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'cancelled'
    })
  })
})

function createProvider(
  id: GatewayProvider['id'],
  streamChat: (signal?: AbortSignal) => AsyncGenerator<string, GatewayUsage, void>
): GatewayProvider & { calls: number } {
  let calls = 0
  const provider: GatewayProvider & { calls: number } = {
    id,
    model: `test-${id}`,
    validate: async () => {},
    get calls() {
      return calls
    },
    streamChat: async function* (_prompt, _secret, signal) {
      calls += 1
      return yield* streamChat(signal)
    }
  }
  return provider
}
