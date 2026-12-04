import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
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

  const configureCompatible = (
    origin = 'https://api.example.test',
    prices: { input: number | null; output: number | null } = {
      input: 100_000,
      output: 200_000
    },
    freeNotBilled = false
  ): void => {
    store.setOpenAICompatibleConfig(
      {
        endpointUrl: `${origin}/v1`,
        origin,
        modelId: 'configured-model',
        privateAddressConfirmation: null,
        freeNotBilled,
        inputPriceNanoUsdPerMillion: prices.input,
        outputPriceNanoUsdPerMillion: prices.output
      },
      new Date().toISOString()
    )
  }

  const createReadyCompatibleKey = (): string => {
    const key = vault.addCompatibleKey({
      label: 'Compatible test key',
      secret: 'private-compatible-test-secret'
    })
    vault.setHealth(key.id, 'healthy', true)
    vault.setMonthlyBudget({ keyId: key.id, monthlyBudgetNanoUsd: 1_000_000_000 })
    vault.setEnabled(key.id, true)
    return key.id
  }

  it('migrates legacy zero prices to the explicit not-billed setting', () => {
    const legacyPath = join(directory, 'legacy.sqlite')
    new LocalStore(legacyPath).close()
    const legacyDatabase = new Database(legacyPath)
    legacyDatabase.exec(`
      ALTER TABLE gateway_requests DROP COLUMN not_billed_by_provider;
      ALTER TABLE gateway_provider_config RENAME TO gateway_provider_config_current;
      CREATE TABLE gateway_provider_config (
        provider TEXT PRIMARY KEY NOT NULL CHECK (provider = 'openai-compatible'),
        endpoint_url TEXT NOT NULL CHECK (length(endpoint_url) <= 2048),
        origin TEXT NOT NULL CHECK (length(origin) <= 512),
        model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
        private_address_confirmation TEXT,
        input_price_nano_usd_per_million INTEGER
          CHECK (input_price_nano_usd_per_million IS NULL OR input_price_nano_usd_per_million >= 0),
        output_price_nano_usd_per_million INTEGER
          CHECK (output_price_nano_usd_per_million IS NULL OR output_price_nano_usd_per_million >= 0),
        updated_at TEXT NOT NULL
      );
      INSERT INTO gateway_provider_config VALUES (
        'openai-compatible', 'https://api.example.test/v1', 'https://api.example.test',
        'configured-model', NULL, 0, 0, '2026-01-01T00:00:00.000Z'
      );
      DROP TABLE gateway_provider_config_current;
      DELETE FROM schema_migrations WHERE version = 12;
    `)
    legacyDatabase.close()

    const upgradedStore = new LocalStore(legacyPath)
    try {
      expect(upgradedStore.getOpenAICompatibleConfig()).toMatchObject({
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      })
    } finally {
      upgradedStore.close()
    }
  })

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

  it('requires configured user-entered rates before a compatible cloud request', async () => {
    configureCompatible('https://api.example.test', { input: null, output: null })
    const keyId = createReadyCompatibleKey()
    const compatible = createProvider('openai-compatible', async function* () {
      yield* [] as string[]
      throw new Error('The provider must not be called.')
    })
    const pipeline = new GatewayPipeline(store, vault, {
      gemini: createProvider('gemini', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      ollama: createProvider('ollama', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      openaiCompatible: compatible
    })

    await expect(
      pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: 'hello'
        },
        () => {}
      )
    ).rejects.toMatchObject({ code: 'pricing_required' })
    expect(compatible.calls).toBe(0)
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'blocked',
      errorCode: 'pricing_required'
    })
  })

  it('enforces the compatible-provider budget using a non-zero estimate before sending', async () => {
    configureCompatible()
    const keyId = createReadyCompatibleKey()
    vault.setMonthlyBudget({ keyId, monthlyBudgetNanoUsd: 1 })
    const compatible = createProvider('openai-compatible', async function* () {
      yield 'must not run'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(store, vault, {
      gemini: createProvider('gemini', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      ollama: createProvider('ollama', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      openaiCompatible: compatible
    })

    await expect(
      pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: 'hello'
        },
        () => {}
      )
    ).rejects.toMatchObject({ code: 'budget_exceeded' })
    expect(compatible.calls).toBe(0)
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'blocked',
      inputTokens: 0,
      outputTokens: 0,
      costNanoUsd: 0,
      errorCode: 'budget_exceeded'
    })
  })

  it('records an explicit not-billed call without cost metering or a paid budget', async () => {
    configureCompatible('https://api.example.test', { input: null, output: null }, true)
    expect(store.getOpenAICompatibleConfig()).toMatchObject({
      freeNotBilled: true,
      inputPriceNanoUsdPerMillion: null,
      outputPriceNanoUsdPerMillion: null
    })
    const keyId = createReadyCompatibleKey()
    vault.setMonthlyBudget({ keyId, monthlyBudgetNanoUsd: 0 })
    vault.setEnabled(keyId, true)
    expect(vault.getKey(keyId).status).toBe('enabled')
    const compatible = createProvider('openai-compatible', async function* () {
      yield 'No-charge response'
      return { inputTokens: 10, outputTokens: 4, source: 'reported' }
    })
    const pipeline = new GatewayPipeline(store, vault, {
      gemini: createProvider('gemini', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      ollama: createProvider('ollama', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      openaiCompatible: compatible
    })

    await pipeline.run(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt: 'hello'
      },
      () => {}
    )

    expect(compatible.calls).toBe(1)
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'success',
      usageSource: 'reported',
      costNanoUsd: 0,
      notBilledByProvider: true
    })
    expect(
      store.getGatewayCostGroups(new Date().toISOString().slice(0, 7) + '-01').byProvider
    ).toContainEqual(
      expect.objectContaining({
        label: 'openai-compatible',
        costNanoUsd: 0,
        notBilledByProvider: true
      })
    )
  })

  it('keeps request caps active for not-billed compatible requests', async () => {
    configureCompatible('https://api.example.test', { input: null, output: null }, true)
    const keyId = createReadyCompatibleKey()
    vault.setMonthlyBudget({ keyId, monthlyBudgetNanoUsd: 0 })
    vault.setEnabled(keyId, true)
    const compatible = createProvider('openai-compatible', async function* () {
      yield 'Not billed'
      return { inputTokens: 2, outputTokens: 2, source: 'reported' }
    })
    const pipeline = new GatewayPipeline(
      store,
      vault,
      {
        gemini: createProvider('gemini', async function* () {
          yield 'unused'
          return { inputTokens: 0, outputTokens: 0 }
        }),
        ollama: createProvider('ollama', async function* () {
          yield 'unused'
          return { inputTokens: 0, outputTokens: 0 }
        }),
        openaiCompatible: compatible
      },
      () => {},
      { now: () => 1_000 }
    )

    for (let index = 0; index < 6; index += 1) {
      const request = pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: `request ${index}`
        },
        () => {}
      )
      if (index < 5) await request
      else {
        await expect(request).rejects.toMatchObject({ code: 'rate_limited' })
      }
    }

    expect(compatible.calls).toBe(5)
    expect(store.listGatewayRequests().filter((request) => request.status === 'blocked')).toEqual([
      expect.objectContaining({ errorCode: 'rate_limited', notBilledByProvider: true })
    ])
  })

  it('revokes an origin-bound key and never calls the provider after the endpoint origin changes', async () => {
    configureCompatible()
    const keyId = createReadyCompatibleKey()
    configureCompatible('https://other.example.test')
    const compatible = createProvider('openai-compatible', async function* () {
      yield 'must not run'
      return { inputTokens: 1, outputTokens: 1 }
    })
    const pipeline = new GatewayPipeline(store, vault, {
      gemini: createProvider('gemini', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      ollama: createProvider('ollama', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      openaiCompatible: compatible
    })

    await expect(
      pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: 'hello'
        },
        () => {}
      )
    ).rejects.toMatchObject({ code: 'key_origin_mismatch' })
    expect(compatible.calls).toBe(0)
    expect(vault.getKey(keyId).status).toBe('revoked')
    expect(store.getGatewayKey(keyId)?.encryptedSecret).toBeNull()
  })

  it('retries a compatible-provider network failure once without failing over', async () => {
    configureCompatible()
    const keyId = createReadyCompatibleKey()
    let compatibleCalls = 0
    const compatible = createProvider('openai-compatible', async function* () {
      compatibleCalls += 1
      if (compatibleCalls === 1) {
        throw new GatewayProviderError('network_error', true, 'Unavailable.')
      }
      yield 'success'
      return { inputTokens: 2, outputTokens: 1, source: 'estimate' }
    })
    const ollama = createProvider('ollama', async function* () {
      yield 'must not run'
      return { inputTokens: 0, outputTokens: 0 }
    })
    const pipeline = new GatewayPipeline(
      store,
      vault,
      {
        gemini: createProvider('gemini', async function* () {
          yield 'unused'
          return { inputTokens: 0, outputTokens: 0 }
        }),
        ollama,
        openaiCompatible: compatible
      },
      () => {},
      { sleep: async () => {} }
    )

    await pipeline.run(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: 'configured-model',
        prompt: 'hello'
      },
      () => {}
    )
    expect(compatibleCalls).toBe(2)
    expect(ollama.calls).toBe(0)
    expect(
      store.listGatewayRequests().filter((entry) => entry.provider === 'openai-compatible')
    ).toHaveLength(2)
  })

  it('does not retry after response bytes have been received', async () => {
    configureCompatible()
    const keyId = createReadyCompatibleKey()
    const compatible = createProvider('openai-compatible', async function* () {
      yield 'partial'
      throw new GatewayProviderError(
        'invalid_response',
        true,
        'The response ended unexpectedly.',
        true
      )
    })
    const pipeline = new GatewayPipeline(store, vault, {
      gemini: createProvider('gemini', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      ollama: createProvider('ollama', async function* () {
        yield 'unused'
        return { inputTokens: 0, outputTokens: 0 }
      }),
      openaiCompatible: compatible
    })
    let emitted = ''

    await expect(
      pipeline.run(
        {
          requestId: randomUUID(),
          taskId: randomUUID(),
          provider: 'openai-compatible',
          keyId,
          modelId: 'configured-model',
          prompt: 'hello'
        },
        (event) => {
          if (event.type === 'delta') emitted += event.text
        }
      )
    ).rejects.toMatchObject({ code: 'invalid_response' })
    expect(compatible.calls).toBe(1)
    expect(emitted).toBe('partial')
  })

  it('retries the same cloud provider without automatically switching to local', async () => {
    const keyId = createReadyKey()
    const gemini = createProvider('gemini', async function* () {
      yield* [] as string[]
      throw new GatewayProviderError('provider_unavailable', true, 'Unavailable.')
    })
    const ollama = createProvider('ollama', async function* () {
      yield 'must not run'
      return { inputTokens: 5, outputTokens: 2 }
    })
    const pipeline = new GatewayPipeline(store, vault, { gemini, ollama }, () => {}, {
      sleep: async () => {}
    })
    let emitted = ''

    await expect(
      pipeline.run(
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
    ).rejects.toMatchObject({ code: 'provider_unavailable' })

    expect(gemini.calls).toBe(2)
    expect(ollama.calls).toBe(0)
    expect(emitted).toBe('')
    const records = store.listGatewayRequests()
    expect(records.map((request) => request.status)).toEqual(['failed', 'failed'])
    expect(records.every((request) => request.provider === 'gemini')).toBe(true)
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
      maxAttempts: 2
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
