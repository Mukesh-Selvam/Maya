import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatOrbitalMicrophoneLabel,
  formatOrbitalProviderAvailability,
  formatOrbitalProviderLabel,
  OrbitalStatusReceiver,
  OrbitalStatusSnapshotSchema,
  formatOrbitalStatusText,
  ORBITAL_STATUS_HEARTBEAT_MS,
  ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS,
  ORBITAL_STATUS_UNAVAILABLE_TEXT
} from '../src/shared/orbital-status'
import { OrbitalStatusService } from '../src/main/orbital/orbital-status-service'

const thinkingOperation = '60f3fd5e-dcbc-43da-9443-54890b6fe25e'
const actingOperation = 'eabbd261-cd4c-44d2-a0bc-28dc1965df3a'

afterEach(() => {
  vi.useRealTimers()
})

describe('Orbital status service', () => {
  it('uses the total precedence order and lists every other active state', () => {
    const service = new OrbitalStatusService()
    service.setVoiceState({ muted: false, status: 'listening', message: null })
    service.startOperation(thinkingOperation, 'thinking')
    service.startOperation(actingOperation, 'acting')
    service.recordError()
    service.setPendingApprovalCount(1)
    service.setKillSwitchEnabled(true)

    expect(service.getSnapshot()).toMatchObject({
      state: 'kill-switch-engaged',
      alsoActive: ['needs-approval', 'error', 'acting', 'thinking', 'listening']
    })

    service.setKillSwitchEnabled(false)
    expect(service.getSnapshot()).toMatchObject({
      state: 'needs-approval',
      alsoActive: ['error', 'acting', 'thinking', 'listening']
    })

    service.setPendingApprovalCount(0)
    expect(service.getSnapshot()).toMatchObject({
      state: 'error',
      alsoActive: ['acting', 'thinking', 'listening']
    })

    service.dismissError()
    expect(service.getSnapshot()).toMatchObject({
      state: 'acting',
      alsoActive: ['thinking', 'listening']
    })

    service.finishOperation(actingOperation)
    expect(service.getSnapshot()).toMatchObject({
      state: 'thinking',
      alsoActive: ['listening']
    })

    service.finishOperation(thinkingOperation)
    expect(service.getSnapshot()).toMatchObject({ state: 'listening', alsoActive: [] })
    service.setVoiceState({ muted: true, status: 'muted', message: null })
    expect(service.getSnapshot()).toMatchObject({ state: 'idle', alsoActive: [] })
  })

  it('keeps a failure until dismissal or the next operation starts', () => {
    const service = new OrbitalStatusService()
    service.startOperation(thinkingOperation, 'thinking')
    service.startOperation(actingOperation, 'acting')
    service.finishOperation(actingOperation, true)
    expect(service.getSnapshot()).toMatchObject({ state: 'error', alsoActive: ['thinking'] })

    service.dismissError()
    expect(service.getSnapshot()).toMatchObject({ state: 'thinking' })

    service.finishOperation(thinkingOperation, true)
    service.recordError()
    service.startOperation(actingOperation, 'acting')
    expect(service.getSnapshot()).toMatchObject({ state: 'acting', alsoActive: [] })
  })

  it('keeps microphone mute and kill-switch indicators independent', () => {
    const service = new OrbitalStatusService()
    service.setVoiceState({ muted: true, status: 'muted', message: null })
    service.setKillSwitchEnabled(true)

    expect(service.getSnapshot()).toMatchObject({
      state: 'kill-switch-engaged',
      killSwitchEnabled: true,
      microphoneMuted: true,
      microphoneStatus: 'muted'
    })
  })

  it('clears a voice error when a new capture start begins', () => {
    const service = new OrbitalStatusService()
    service.setVoiceState({ muted: false, status: 'failed', message: 'private error text' })
    expect(service.getSnapshot()).toMatchObject({ state: 'error' })

    service.setVoiceState({ muted: false, status: 'starting', message: null })
    expect(service.getSnapshot()).toMatchObject({
      state: 'idle',
      microphoneStatus: 'starting'
    })
  })

  it('marks offline without a reachable configured provider or a network connection', () => {
    const service = new OrbitalStatusService()
    expect(service.getSnapshot().offline).toBe(true)

    service.setProviderAvailability('openai-compatible', true, 'unknown')
    expect(service.getSnapshot().offline).toBe(true)

    service.setProviderAvailability('openai-compatible', true, 'unreachable')
    expect(service.getSnapshot().offline).toBe(true)

    service.setProviderAvailability('openai-compatible', true, 'reachable')
    expect(service.getSnapshot().offline).toBe(false)

    service.setProviderAvailability('openai-compatible', false, 'unknown')
    expect(service.getSnapshot().offline).toBe(true)
  })

  it('remains offline without network even when a provider was previously reachable', () => {
    let online = false
    const service = new OrbitalStatusService(() => new Date(), undefined, () => online)
    service.setProviderAvailability('gemini', true, 'reachable')
    expect(service.getSnapshot().offline).toBe(true)

    online = true
    expect(service.getSnapshot().offline).toBe(false)
  })

  it('derives provider availability only from configured compatible keys', () => {
    const service = new OrbitalStatusService()
    const key = {
      id: '60f3fd5e-dcbc-43da-9443-54890b6fe25e',
      provider: 'openai-compatible' as const,
      origin: 'https://provider.example.test',
      label: 'Test key',
      maskedKey: '••••••••' as const,
      status: 'enabled' as const,
      health: 'healthy' as const,
      monthlyBudgetNanoUsd: 1,
      monthSpendNanoUsd: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastValidatedAt: '2026-01-01T00:00:00.000Z'
    }

    service.recordGatewayDashboard(
      { keys: [key] },
      {
        endpointUrl: 'https://provider.example.test/v1',
        origin: 'https://provider.example.test',
        host: 'provider.example.test',
        modelId: 'free-model',
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      }
    )

    expect(service.getSnapshot()).toMatchObject({
      offline: false,
      providers: [
        { provider: 'gemini', configured: false, availability: 'unknown' },
        { provider: 'openai-compatible', configured: true, availability: 'reachable' }
      ]
    })
  })

  it('emits five-second heartbeat snapshots only while the window is visible', () => {
    vi.useFakeTimers()
    const service = new OrbitalStatusService(() => new Date(0), ORBITAL_STATUS_HEARTBEAT_MS)
    const listener = vi.fn()
    const unsubscribe = service.subscribe(listener)

    vi.advanceTimersByTime(10_000)
    expect(listener).toHaveBeenCalledOnce()

    service.setHeartbeatPaused(false)
    const freshSnapshot = listener.mock.calls[1]?.[0]
    vi.advanceTimersByTime(ORBITAL_STATUS_HEARTBEAT_MS)
    const heartbeat = listener.mock.calls[2]?.[0]

    expect(freshSnapshot?.sequence).toBe(1)
    expect(heartbeat?.sequence).toBe(2)
    expect(heartbeat?.updatedAt).toBe(new Date(0).toISOString())
    service.setHeartbeatPaused(true)
    const countWhenPaused = listener.mock.calls.length
    vi.advanceTimersByTime(ORBITAL_STATUS_HEARTBEAT_MS * 3)
    expect(listener).toHaveBeenCalledTimes(countWhenPaused)

    unsubscribe()
    service.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not alter cloud provider health during heartbeats', () => {
    vi.useFakeTimers()
    const service = new OrbitalStatusService()
    const listener = vi.fn()
    const unsubscribe = service.subscribe(listener)
    service.setHeartbeatPaused(false)

    vi.advanceTimersByTime(ORBITAL_STATUS_HEARTBEAT_MS)

    expect(listener.mock.lastCall?.[0].providers).toEqual([
      { provider: 'gemini', configured: false, availability: 'unknown' },
      { provider: 'openai-compatible', configured: false, availability: 'unknown' }
    ])
    unsubscribe()
    service.dispose()
  })

  it('rejects speaking and private content from the versioned status contract', () => {
    expect(
      OrbitalStatusSnapshotSchema.safeParse({
        ...new OrbitalStatusService().getSnapshot(),
        state: 'speaking'
      }).success
    ).toBe(false)

    expect(
      OrbitalStatusSnapshotSchema.safeParse({
        ...new OrbitalStatusService().getSnapshot(),
        prompt: 'private user content'
      }).success
    ).toBe(false)
  })

  it('formats the winning state alongside other active state and indicators', () => {
    const service = new OrbitalStatusService()
    service.setVoiceState({ muted: true, status: 'muted', message: null })
    service.startOperation(thinkingOperation, 'thinking')
    service.setPendingApprovalCount(1)
    service.setKillSwitchEnabled(true)

    expect(formatOrbitalStatusText(service.getSnapshot())).toBe(
      'Kill switch engaged. Also active: Needs approval, Thinking. Offline: no configured provider is reachable.'
    )
  })

  it('renders only fixed labels for microphone and provider status strings', () => {
    expect(formatOrbitalMicrophoneLabel('failed')).toBe('Unavailable')
    expect(formatOrbitalProviderLabel('openai-compatible')).toBe('OpenAI-compatible provider')
    expect(
      formatOrbitalProviderAvailability({
        provider: 'openai-compatible',
        configured: true,
        availability: 'unknown'
      })
    ).toBe('Not checked')
    expect(
      formatOrbitalProviderAvailability({
        provider: 'openai-compatible',
        configured: false,
        availability: 'unreachable'
      })
    ).toBe('Not configured')
    expect(ORBITAL_STATUS_UNAVAILABLE_TEXT).toBe('Status unavailable')
  })
})

describe('Orbital status receiver', () => {
  it('discards stale sequence numbers and expires a missing heartbeat', () => {
    let now = 0
    const service = new OrbitalStatusService(() => new Date(0))
    const first = service.getSnapshot()
    const next = service.getSnapshot()
    const receiver = new OrbitalStatusReceiver(3_500, () => now)

    expect(receiver.isAvailable).toBe(false)
    expect(receiver.receive(next)).toEqual({ snapshot: next, changed: true })
    expect(receiver.isAvailable).toBe(true)
    expect(receiver.receive(first)).toBeNull()
    expect(receiver.snapshot?.sequence).toBe(next.sequence)

    now = 3_501
    expect(receiver.isAvailable).toBe(false)
    expect(receiver.receive(service.getSnapshot())).not.toBeNull()
    expect(receiver.isAvailable).toBe(true)
  })

  it('updates heartbeat freshness without reporting unchanged status as a UI change', () => {
    let now = 0
    const service = new OrbitalStatusService(() => new Date(0))
    const first = service.getSnapshot()
    const second = { ...service.getSnapshot(), updatedAt: new Date(5_000).toISOString() }
    const receiver = new OrbitalStatusReceiver(ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS, () => now)

    expect(receiver.receive(first)?.changed).toBe(true)
    now = 5_000
    expect(receiver.receive(second)?.changed).toBe(false)
    expect(receiver.isAvailable).toBe(true)
    now = ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS + 5_001
    expect(receiver.isAvailable).toBe(false)
  })
})
