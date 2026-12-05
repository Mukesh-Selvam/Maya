import { z } from 'zod'

export const ORBITAL_STATUS_HEARTBEAT_MS = 5_000
export const ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS = 12_500
export const ORBITAL_STATUS_UNAVAILABLE_TEXT = 'Status unavailable'
export const ORBITAL_DISMISS_ERROR_TEXT = 'Dismiss error'
export const ORBITAL_DISMISS_ERROR_FAILED_TEXT = 'Could not dismiss the status error.'

export const OrbitalPrimaryStateSchema = z.enum([
  'kill-switch-engaged',
  'needs-approval',
  'error',
  'acting',
  'thinking',
  'listening',
  'idle'
])
export type OrbitalPrimaryState = z.infer<typeof OrbitalPrimaryStateSchema>

export const OrbitalActivityStateSchema = z.enum([
  'needs-approval',
  'error',
  'acting',
  'thinking',
  'listening'
])
export type OrbitalActivityState = z.infer<typeof OrbitalActivityStateSchema>

export const OrbitalProviderAvailabilitySchema = z.enum(['reachable', 'unreachable', 'unknown'])
export type OrbitalProviderAvailability = z.infer<typeof OrbitalProviderAvailabilitySchema>

export const OrbitalProviderStatusSchema = z
  .object({
    provider: z.enum(['gemini', 'openai-compatible']),
    configured: z.boolean(),
    availability: OrbitalProviderAvailabilitySchema
  })
  .strict()
export type OrbitalProviderStatus = z.infer<typeof OrbitalProviderStatusSchema>

export const OrbitalMicrophoneStatusSchema = z.enum([
  'muted',
  'starting',
  'listening',
  'restarting',
  'failed'
])
export type OrbitalMicrophoneStatus = z.infer<typeof OrbitalMicrophoneStatusSchema>

const ORBITAL_ACTIVITY_ORDER: readonly OrbitalActivityState[] = [
  'needs-approval',
  'error',
  'acting',
  'thinking',
  'listening'
]

export const OrbitalStatusSnapshotSchema = z
  .object({
    version: z.literal(2),
    sequence: z.number().int().nonnegative(),
    updatedAt: z.string().datetime(),
    state: OrbitalPrimaryStateSchema,
    alsoActive: z.array(OrbitalActivityStateSchema).max(5),
    pendingApprovalCount: z.number().int().nonnegative(),
    killSwitchEnabled: z.boolean(),
    microphoneMuted: z.boolean(),
    microphoneStatus: OrbitalMicrophoneStatusSchema,
    networkAvailable: z.boolean().default(true),
    offline: z.boolean(),
    providers: z.array(OrbitalProviderStatusSchema).length(2)
  })
  .superRefine((snapshot, context) => {
    const active = new Set<OrbitalActivityState>(snapshot.alsoActive)
    const winningActivity = OrbitalActivityStateSchema.safeParse(snapshot.state)
    if (winningActivity.success) {
      if (snapshot.alsoActive.includes(winningActivity.data)) {
        context.addIssue({
          code: 'custom',
          path: ['alsoActive'],
          message: 'Secondary status states must exclude the winning state.'
        })
      }
      active.add(winningActivity.data)
    }

    if (new Set(snapshot.alsoActive).size !== snapshot.alsoActive.length) {
      context.addIssue({
        code: 'custom',
        path: ['alsoActive'],
        message: 'Secondary status states must be unique.'
      })
    }

    const sortedSecondary = ORBITAL_ACTIVITY_ORDER.filter((state) =>
      snapshot.alsoActive.includes(state)
    )
    if (sortedSecondary.some((state, index) => state !== snapshot.alsoActive[index])) {
      context.addIssue({
        code: 'custom',
        path: ['alsoActive'],
        message: 'Secondary status states must follow the documented precedence order.'
      })
    }

    const expectedState = snapshot.killSwitchEnabled
      ? 'kill-switch-engaged'
      : (ORBITAL_ACTIVITY_ORDER.find((state) => active.has(state)) ?? 'idle')
    if (snapshot.state !== expectedState) {
      context.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'The winning status does not match the precedence order.'
      })
    }

    if (snapshot.pendingApprovalCount > 0 !== active.has('needs-approval')) {
      context.addIssue({
        code: 'custom',
        path: ['pendingApprovalCount'],
        message: 'Pending approval count does not match the active status.'
      })
    }

    const listening = snapshot.microphoneStatus === 'listening' && !snapshot.microphoneMuted
    if (listening !== active.has('listening')) {
      context.addIssue({
        code: 'custom',
        path: ['microphoneStatus'],
        message: 'Listening status does not match microphone state.'
      })
    }

    if (snapshot.microphoneMuted !== (snapshot.microphoneStatus === 'muted')) {
      context.addIssue({
        code: 'custom',
        path: ['microphoneMuted'],
        message: 'Microphone mute flag does not match microphone status.'
      })
    }

    const providerIds = snapshot.providers.map((provider) => provider.provider)
    if (new Set(providerIds).size !== providerIds.length) {
      context.addIssue({
        code: 'custom',
        path: ['providers'],
        message: 'Provider status entries must have unique provider IDs.'
      })
    }

    const configuredProviders = snapshot.providers.filter((provider) => provider.configured)
    const offline =
      !snapshot.networkAvailable ||
      !configuredProviders.some((provider) => provider.availability === 'reachable')
    if (snapshot.offline !== offline) {
      context.addIssue({
        code: 'custom',
        path: ['offline'],
        message: 'Offline status must reflect all configured providers.'
      })
    }
  })
  .strict()
export type OrbitalStatusSnapshot = z.infer<typeof OrbitalStatusSnapshotSchema>

const MICROPHONE_LABELS: Record<OrbitalMicrophoneStatus, string> = {
  muted: 'Muted',
  starting: 'Starting',
  listening: 'Listening',
  restarting: 'Restarting',
  failed: 'Unavailable'
}

const PROVIDER_LABELS = {
  gemini: 'Google Gemini',
  'openai-compatible': 'OpenAI-compatible provider'
} as const

export function formatOrbitalMicrophoneLabel(status: OrbitalMicrophoneStatus): string {
  return MICROPHONE_LABELS[status]
}

export function formatOrbitalProviderLabel(
  provider: z.infer<typeof OrbitalProviderStatusSchema>['provider']
): string {
  return PROVIDER_LABELS[provider]
}

export function formatOrbitalProviderAvailability(status: OrbitalProviderStatus): string {
  if (!status.configured) return 'Not configured'
  if (status.availability === 'reachable') return 'Reachable'
  if (status.availability === 'unreachable') return 'Unreachable'
  return 'Not checked'
}

export interface OrbitalStatusApi {
  getStatus(): Promise<OrbitalStatusSnapshot>
  onStatusChanged(callback: (snapshot: OrbitalStatusSnapshot) => void): () => void
  dismissError(): Promise<void>
}

const STATE_LABELS: Record<OrbitalPrimaryState | OrbitalActivityState, string> = {
  'kill-switch-engaged': 'Kill switch engaged',
  'needs-approval': 'Needs approval',
  error: 'Error',
  acting: 'Acting',
  thinking: 'Thinking',
  listening: 'Listening',
  idle: 'Idle'
}

export function formatOrbitalStatusText(snapshot: OrbitalStatusSnapshot): string {
  const parts = [STATE_LABELS[snapshot.state]]
  if (snapshot.alsoActive.length > 0) {
    parts.push(`Also active: ${snapshot.alsoActive.map((state) => STATE_LABELS[state]).join(', ')}`)
  }
  if (!snapshot.networkAvailable) parts.push('Offline: no network')
  else if (snapshot.offline) parts.push('Offline: no configured provider is reachable')
  return parts.join('. ') + '.'
}

export class OrbitalStatusReceiver {
  private latestSnapshot: OrbitalStatusSnapshot | null = null
  private lastReceivedAt: number | null = null

  constructor(
    private readonly heartbeatTimeoutMs = ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS,
    private readonly now: () => number = () => performance.now()
  ) {
    if (!Number.isFinite(heartbeatTimeoutMs) || heartbeatTimeoutMs <= 0) {
      throw new Error('Orbital status heartbeat timeout must be a positive finite number.')
    }
  }

  get snapshot(): OrbitalStatusSnapshot | null {
    return this.latestSnapshot
  }

  receive(rawSnapshot: unknown): { snapshot: OrbitalStatusSnapshot; changed: boolean } | null {
    const snapshot = OrbitalStatusSnapshotSchema.parse(rawSnapshot)
    if (this.latestSnapshot && snapshot.sequence <= this.latestSnapshot.sequence) return null

    const changed = !this.latestSnapshot || !sameStatus(this.latestSnapshot, snapshot)
    this.latestSnapshot = snapshot
    this.lastReceivedAt = this.now()
    return { snapshot, changed }
  }

  get isAvailable(): boolean {
    if (this.lastReceivedAt === null) return false
    const elapsed = this.now() - this.lastReceivedAt
    return elapsed >= 0 && elapsed <= this.heartbeatTimeoutMs
  }
}

function sameStatus(left: OrbitalStatusSnapshot, right: OrbitalStatusSnapshot): boolean {
  return (
    left.state === right.state &&
    left.alsoActive.length === right.alsoActive.length &&
    left.alsoActive.every((state, index) => state === right.alsoActive[index]) &&
    left.pendingApprovalCount === right.pendingApprovalCount &&
    left.killSwitchEnabled === right.killSwitchEnabled &&
    left.microphoneMuted === right.microphoneMuted &&
    left.microphoneStatus === right.microphoneStatus &&
    left.offline === right.offline &&
    left.providers.length === right.providers.length &&
    left.providers.every((provider, index) => {
      const candidate = right.providers[index]
      return (
        candidate !== undefined &&
        provider.provider === candidate.provider &&
        provider.configured === candidate.configured &&
        provider.availability === candidate.availability
      )
    })
  )
}
