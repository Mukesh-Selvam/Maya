import { z } from 'zod'
import {
  OrbitalPrimaryStateSchema,
  OrbitalProviderStatusSchema,
  OrbitalStatusSnapshotSchema,
  ORBITAL_STATUS_HEARTBEAT_MS,
  type OrbitalActivityState,
  type OrbitalProviderAvailability,
  type OrbitalProviderStatus,
  type OrbitalStatusSnapshot
} from '../../shared/orbital-status'
import type {
  GatewayDashboard,
  OpenAICompatibleEndpointView
} from '../../shared/gateway'
import { VoiceStateSchema, type VoiceState } from '../../shared/voice'

const OperationIdSchema = z.string().uuid()
const PendingApprovalCountSchema = z.number().int().nonnegative()

type ActiveProvider = OrbitalProviderStatus['provider']
const PROVIDERS: readonly ActiveProvider[] = ['gemini', 'openai-compatible']

const ACTIVE_STATE_ORDER: readonly OrbitalActivityState[] = [
  'needs-approval',
  'error',
  'acting',
  'thinking',
  'listening'
]

type OperationActivity = Extract<OrbitalActivityState, 'acting' | 'thinking'>

export class OrbitalStatusService {
  private sequence = 0
  private killSwitchEnabled = false
  private pendingApprovalCount = 0
  private microphoneMuted = true
  private microphoneStatus: VoiceState['status'] = 'muted'
  private listening = false
  private errorActive = false
  private readonly operations = new Map<string, OperationActivity>()
  private readonly providers = new Map<ActiveProvider, OrbitalProviderStatus>(
    PROVIDERS.map((provider) => [
      provider,
      OrbitalProviderStatusSchema.parse({
        provider,
        configured: false,
        availability: 'unknown'
      })
    ])
  )
  private readonly listeners = new Set<(snapshot: OrbitalStatusSnapshot) => void>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private heartbeatPaused = true

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly heartbeatMs = ORBITAL_STATUS_HEARTBEAT_MS,
    private readonly isNetworkOnline: () => boolean = () => true
  ) {
    if (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
      throw new Error('Orbital status heartbeat interval must be a positive finite number.')
    }
  }

  getSnapshot(): OrbitalStatusSnapshot {
    return this.createSnapshot()
  }

  subscribe(listener: (snapshot: OrbitalStatusSnapshot) => void): () => void {
    this.listeners.add(listener)
    this.startHeartbeatIfNeeded()
    listener(this.createSnapshot())
    return () => {
      this.listeners.delete(listener)
      this.stopHeartbeatIfNeeded()
    }
  }

  setHeartbeatPaused(paused: boolean): void {
    if (this.heartbeatPaused === paused) return
    this.heartbeatPaused = paused
    if (paused) {
      this.stopHeartbeat()
      return
    }
    this.startHeartbeatIfNeeded()
    this.publish()
  }

  publishCurrentSnapshot(): void {
    this.publish()
  }

  setKillSwitchEnabled(enabled: boolean): void {
    if (this.killSwitchEnabled === enabled) return
    this.killSwitchEnabled = enabled
    this.publish()
  }

  setPendingApprovalCount(count: number): void {
    const validatedCount = PendingApprovalCountSchema.parse(count)
    if (this.pendingApprovalCount === validatedCount) return
    this.pendingApprovalCount = validatedCount
    this.publish()
  }

  setVoiceState(rawState: VoiceState): void {
    const state = VoiceStateSchema.parse(rawState)
    const clearedError = state.status === 'starting' && this.errorActive
    const changed =
      this.microphoneMuted !== state.muted ||
      this.microphoneStatus !== state.status ||
      this.listening !== (state.status === 'listening' && !state.muted)
    this.microphoneMuted = state.muted
    this.microphoneStatus = state.status
    this.listening = state.status === 'listening' && !state.muted
    if (state.status === 'failed') this.errorActive = true
    else if (state.status === 'starting') this.errorActive = false
    if (changed || state.status === 'failed' || clearedError) this.publish()
  }

  startOperation(id: string, activity: OperationActivity): void {
    const operationId = OperationIdSchema.parse(id)
    const existing = this.operations.get(operationId)
    if (existing === activity) return
    if (!existing) this.errorActive = false
    this.operations.set(operationId, activity)
    this.publish()
  }

  setOperationActivity(id: string, activity: OperationActivity | null): void {
    const operationId = OperationIdSchema.parse(id)
    if (activity === null) {
      this.operations.delete(operationId)
    } else {
      this.operations.set(operationId, activity)
    }
    this.publish()
  }

  finishOperation(id: string, failed = false): void {
    const operationId = OperationIdSchema.parse(id)
    const hadOperation = this.operations.delete(operationId)
    if (failed) this.errorActive = true
    if (hadOperation || failed) this.publish()
  }

  recordError(): void {
    if (this.errorActive) return
    this.errorActive = true
    this.publish()
  }

  dismissError(): void {
    if (!this.errorActive) return
    this.errorActive = false
    this.publish()
  }

  setProviderAvailability(
    provider: ActiveProvider,
    configured: boolean,
    availability: OrbitalProviderAvailability
  ): void {
    const status = OrbitalProviderStatusSchema.parse({ provider, configured, availability })
    const current = this.providers.get(provider)
    if (current?.configured === status.configured && current.availability === status.availability) {
      return
    }
    this.providers.set(provider, status)
    this.publish()
  }

  invalidateProvider(provider: ActiveProvider): void {
    this.setProviderAvailability(provider, false, 'unknown')
  }

  recordGatewayDashboard(
    dashboard: Pick<GatewayDashboard, 'keys'>,
    compatibleEndpoint: OpenAICompatibleEndpointView | null
  ): void {
    const enabledKeys = dashboard.keys.filter((key) => key.status === 'enabled')
    const gemini = this.getKeyAvailability(
      enabledKeys.filter(
        (key) => key.provider === 'gemini' && key.monthlyBudgetNanoUsd > 0
      )
    )
    const compatibleKeys = compatibleEndpoint
      ? enabledKeys.filter(
          (key) =>
            key.provider === 'openai-compatible' &&
            key.origin === compatibleEndpoint.origin &&
            (compatibleEndpoint.freeNotBilled || key.monthlyBudgetNanoUsd > 0)
        )
      : []
    const compatible = this.getKeyAvailability(compatibleKeys)

    this.setProviderStatuses([
      { provider: 'gemini', ...gemini },
      { provider: 'openai-compatible', ...compatible }
    ])
  }

  recordProviderResponse(provider: ActiveProvider, reachable: boolean): void {
    this.setProviderAvailability(provider, true, reachable ? 'reachable' : 'unreachable')
  }

  dispose(): void {
    this.stopHeartbeat()
    this.listeners.clear()
  }

  private startHeartbeatIfNeeded(): void {
    if (this.heartbeat || this.heartbeatPaused || this.listeners.size === 0) return
    this.heartbeat = setInterval(() => this.publish(), this.heartbeatMs)
    this.heartbeat.unref?.()
  }

  private stopHeartbeatIfNeeded(): void {
    if (this.listeners.size === 0 || this.heartbeatPaused) this.stopHeartbeat()
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  private getKeyAvailability(
    keys: GatewayDashboard['keys']
  ): Pick<OrbitalProviderStatus, 'configured' | 'availability'> {
    const enabledKeys = keys.filter((key) => key.status === 'enabled')
    if (enabledKeys.length === 0) return { configured: false, availability: 'unknown' }
    if (enabledKeys.some((key) => key.health === 'healthy')) {
      return { configured: true, availability: 'reachable' }
    }
    if (enabledKeys.some((key) => key.health === 'unknown')) {
      return { configured: true, availability: 'unknown' }
    }
    return { configured: true, availability: 'unreachable' }
  }

  private setProviderStatuses(statuses: OrbitalProviderStatus[]): void {
    const next = new Map(
      statuses.map((rawStatus) => {
        const status = OrbitalProviderStatusSchema.parse(rawStatus)
        return [status.provider, status] as const
      })
    )
    if (
      PROVIDERS.some((provider) => {
        const current = this.providers.get(provider)
        const candidate = next.get(provider)
        return (
          !current ||
          !candidate ||
          current.configured !== candidate.configured ||
          current.availability !== candidate.availability
        )
      })
    ) {
      this.providers.clear()
      for (const [provider, status] of next) this.providers.set(provider, status)
      this.publish()
    }
  }

  private createSnapshot(): OrbitalStatusSnapshot {
    const active = new Set<OrbitalActivityState>()
    if (this.pendingApprovalCount > 0) active.add('needs-approval')
    if (this.errorActive) active.add('error')
    for (const operation of this.operations.values()) active.add(operation)
    if (this.listening) active.add('listening')

    const state = this.killSwitchEnabled
      ? 'kill-switch-engaged'
      : (ACTIVE_STATE_ORDER.find((candidate) => active.has(candidate)) ?? 'idle')
    const providers = PROVIDERS.map((provider) => {
      const status = this.providers.get(provider)
      if (!status) throw new Error(`Provider status is missing for ${provider}.`)
      return status
    })
    const networkAvailable = this.isNetworkOnline()
    const configuredProviders = providers.filter((provider) => provider.configured)
    const offline =
      !networkAvailable ||
      !configuredProviders.some((provider) => provider.availability === 'reachable')

    return OrbitalStatusSnapshotSchema.parse({
      version: 2,
      sequence: this.sequence++,
      updatedAt: this.now().toISOString(),
      state: OrbitalPrimaryStateSchema.parse(state),
      alsoActive: ACTIVE_STATE_ORDER.filter(
        (candidate) => candidate !== state && active.has(candidate)
      ),
      pendingApprovalCount: this.pendingApprovalCount,
      killSwitchEnabled: this.killSwitchEnabled,
      microphoneMuted: this.microphoneMuted,
      microphoneStatus: this.microphoneStatus,
      networkAvailable,
      offline,
      providers
    })
  }

  private publish(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.createSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }
}
