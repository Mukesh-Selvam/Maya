import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GatewayService } from '../src/main/gateway/service'
import { GeminiAdapter } from '../src/main/gateway/adapters/gemini'
import { OllamaAdapter } from '../src/main/gateway/adapters/ollama'
import { GatewayKeyVault } from '../src/main/gateway/key-vault'
import { ApprovalCoordinator } from '../src/main/policy/approval-coordinator'
import { KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyEngine } from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import type { SafeStorageAdapter } from '../src/main/gateway/key-vault'
import type { GatewayStreamEvent } from '../src/shared/gateway'
import { z } from 'zod'

describe('GatewayService cancellation', () => {
  let directory: string
  let store: LocalStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-gateway-service-cancel-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
  })

  afterEach(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('emits neither done nor error after cancellation while a response is streaming', async () => {
    const controller = new AbortController()
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const ollama = new OllamaAdapter(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Gateway did not pass the cancellation signal.')
      return new Response(
        new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(
              new TextEncoder().encode('{"message":{"content":"partial"},"done":false}\n')
            )
            signal.addEventListener('abort', () => streamController.error(new Error('aborted')), {
              once: true
            })
          },
          pull() {
            if (signal.aborted) throw new Error('Streaming continued after abort.')
          }
        })
      )
    })
    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'gateway',
      actions: [
        {
          id: 'ollama-chat',
          name: 'Local chat',
          description: 'Run chat with local Ollama.',
          tier: 0,
          inputSchema: z.object({ prompt: z.string() }).strict()
        }
      ]
    })
    manifests.seal()
    const policy = new PolicyEngine({
      approvals: new ApprovalCoordinator(),
      audit: { record: () => undefined },
      undoJournal: new InMemoryUndoJournal(),
      killSwitch: new KillSwitch(),
      manifests,
      createId: randomUUID
    })
    const safeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value),
      decryptString: (value) => value.toString()
    }
    const service = new GatewayService(
      store,
      new GatewayKeyVault(store, safeStorage),
      policy,
      new GeminiAdapter(),
      ollama
    )
    const events: GatewayStreamEvent[] = []
    const request = service.streamChat(
      {
        requestId: randomUUID(),
        taskId: randomUUID(),
        provider: 'ollama',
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
    await request
    expect(events.map((event) => event.type)).toEqual(['delta'])
    expect(events.some((event) => event.type === 'done' || event.type === 'error')).toBe(false)
    expect(store.listGatewayRequests()[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'cancelled'
    })
  })
})
