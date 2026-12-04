import { z } from 'zod'
import {
  ApprovalResultSchema,
  PolicyDenialReasonSchema,
  PolicyTierSchema,
  type PolicyDenialReason,
  type PolicyTier
} from '../../shared/policy'
import { MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH } from '../../shared/code-agent-diff'
import type { ApprovalRequestInput, ApprovalResult } from './approval-coordinator'
import { createActionHash } from './action-hash'
import { KillSwitch } from './kill-switch'
import type { UndoJournal } from './undo-journal'
import type { ToolActionManifest, ToolManifestProvider, ToolPermission } from './tool-manifest'

const PolicyInvocationSchema = z
  .object({
    toolId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    params: z.unknown(),
    execute: z.custom<(params: unknown) => unknown>((value) => typeof value === 'function'),
    isCancelled: z.custom<() => boolean>((value) => typeof value === 'function').optional(),
    approvalDetails: z.string().max(MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH).optional(),
    undo: z
      .custom<(params: unknown) => void | Promise<void>>((value) => typeof value === 'function')
      .optional()
  })
  .strict()

function freezeParams(value: unknown): unknown {
  if (Array.isArray(value)) {
    for (const item of value) freezeParams(item)
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freezeParams(item)
  }
  if (value !== null && typeof value === 'object') Object.freeze(value)
  return value
}

export interface PolicyInvocation<T = unknown> {
  toolId: string
  actionId: string
  taskId: string
  params: unknown
  execute: (params: unknown) => T | Promise<T>
  isCancelled?: () => boolean
  undo?: (params: unknown) => void | Promise<void>
  approvalDetails?: string
}

export interface ApprovalRequester {
  requestApproval(input: ApprovalRequestInput): Promise<ApprovalResult>
  cancelPending(): void
}

export type PolicyAuditOutcome =
  'approval-requested' | 'approval-denied' | 'blocked' | 'started' | 'succeeded' | 'failed'

export interface PolicyAuditEntry {
  toolId: string
  actionId: string
  taskId: string
  actionName?: string
  actionHash?: string
  tier: PolicyTier | null
  outcome: PolicyAuditOutcome
  denialReason?: PolicyDenialReason
}

export interface PolicyAuditSink {
  record(entry: PolicyAuditEntry): void | Promise<void>
}

export interface PolicyEngineDependencies {
  approvals: ApprovalRequester
  audit: PolicyAuditSink
  undoJournal: UndoJournal
  killSwitch: KillSwitch
  manifests: ToolManifestProvider
  authorizePermission?: (permission: ToolPermission, params: unknown) => boolean | Promise<boolean>
  createId: () => string
}

export class PolicyDeniedError extends Error {
  constructor(readonly reason: PolicyDenialReason) {
    super(`Policy denied the action: ${reason}.`)
    this.name = 'PolicyDeniedError'
  }
}

interface AuditContext {
  toolId: string
  actionId: string
  taskId: string
  tier: PolicyTier | null
  actionName?: string
  actionHash?: string
  approvalDetails?: string
  auditEnabled: boolean
}

export class PolicyEngine {
  constructor(private readonly dependencies: PolicyEngineDependencies) {
    dependencies.killSwitch.subscribe((enabled) => {
      if (enabled) dependencies.approvals.cancelPending()
    })
  }

  async execute<T>(input: PolicyInvocation<T>): Promise<T> {
    let invocation: z.infer<typeof PolicyInvocationSchema>
    let execute: PolicyInvocation<T>['execute']
    let undo: PolicyInvocation<T>['undo']
    try {
      invocation = PolicyInvocationSchema.parse(input)
      execute = input.execute
      undo = input.undo
      if (
        execute !== invocation.execute ||
        undo !== invocation.undo ||
        input.isCancelled !== invocation.isCancelled
      ) {
        throw new Error('Action callbacks changed during validation.')
      }
    } catch {
      return this.deny(
        {
          toolId: 'unknown',
          actionId: 'unknown',
          taskId: 'unknown',
          tier: null,
          auditEnabled: true
        },
        'invalid_request'
      )
    }

    let manifest: ToolActionManifest | undefined
    try {
      manifest = this.dependencies.manifests.resolve(invocation.toolId, invocation.actionId)
    } catch {
      return this.deny(this.auditContext(invocation, null), 'policy_error')
    }

    if (!manifest) return this.deny(this.auditContext(invocation, null), 'manifest_missing')

    const auditEnabled = manifest.audit !== false
    let tier: PolicyTier
    try {
      const tierResult = PolicyTierSchema.safeParse(manifest.tier)
      if (!tierResult.success) {
        return this.deny(
          this.auditContext(invocation, null, manifest.name, auditEnabled),
          'tier_invalid'
        )
      }
      tier = tierResult.data
    } catch {
      return this.deny(
        this.auditContext(invocation, null, manifest.name, auditEnabled),
        'policy_error'
      )
    }

    const context: AuditContext = this.auditContext(invocation, tier, manifest.name, auditEnabled)
    let params: unknown
    try {
      const paramsResult = manifest.inputSchema.safeParse(invocation.params)
      if (!paramsResult.success) return this.deny(context, 'invalid_params')
      params = paramsResult.data
    } catch {
      return this.deny(context, 'policy_error')
    }

    try {
      context.actionHash = createActionHash({ ...invocation, params })
      params = freezeParams(params)
    } catch {
      return this.deny(context, 'invalid_params')
    }

    if (this.dependencies.killSwitch.isEnabled) return this.deny(context, 'kill_switch')
    if (tier === 4) return this.deny(context, 'tier_blocked')
    if (tier === 1 && !undo) return this.deny(context, 'undo_missing')
    if (manifest.permission) {
      try {
        if (
          !this.dependencies.authorizePermission ||
          !(await this.dependencies.authorizePermission(manifest.permission, params))
        ) {
          return this.deny(context, 'permission_denied')
        }
      } catch {
        return this.deny(context, 'policy_error')
      }
    }

    if (tier === 2 || tier === 3) {
      // Tier 2 is currently per-action; per-task approval can be a future setting.
      let approval: ApprovalResult
      try {
        approval = ApprovalResultSchema.parse(
          await this.requestApproval(context, manifest, tier, invocation.isCancelled)
        )
      } catch {
        return this.deny(context, 'policy_error')
      }
      if (this.dependencies.killSwitch.isEnabled) return this.deny(context, 'kill_switch')
      if (!approval.approved) {
        await this.record(context, 'approval-denied', approval.reason)
        throw new PolicyDeniedError(approval.reason)
      }
      await this.denyIfCancelled(context, invocation.isCancelled)
    }

    await this.record(context, 'started')
    if (this.dependencies.killSwitch.isEnabled) return this.deny(context, 'kill_switch')
    await this.denyIfCancelled(context, invocation.isCancelled)
    if (this.dependencies.killSwitch.isEnabled) return this.deny(context, 'kill_switch')

    try {
      const result = await execute(params)
      if (tier === 1 && undo) {
        this.dependencies.undoJournal.record({
          id: this.dependencies.createId(),
          taskId: invocation.taskId,
          actionId: `${invocation.toolId}.${invocation.actionId}`,
          description: manifest.description,
          undo: () => undo?.(params)
        })
      }
      await this.record(context, 'succeeded')
      return result
    } catch (error) {
      await this.record(context, 'failed')
      throw error
    }
  }

  private async requestApproval(
    context: AuditContext,
    manifest: ToolActionManifest,
    tier: 2 | 3,
    isCancelled?: () => boolean
  ): Promise<ApprovalResult> {
    if (isCancelled?.()) return { approved: false, reason: 'cancelled' }
    await this.record(context, 'approval-requested')
    if (isCancelled?.()) return { approved: false, reason: 'cancelled' }
    if (!context.actionHash) throw new PolicyDeniedError('policy_error')
    return this.dependencies.approvals.requestApproval({
      taskId: context.taskId,
      actionId: `${context.toolId}.${context.actionId}`,
      actionName: manifest.name,
      description: manifest.description,
      ...(context.approvalDetails ? { details: context.approvalDetails } : {}),
      tier,
      actionHash: context.actionHash
    })
  }

  private auditContext(
    invocation: Pick<
      z.infer<typeof PolicyInvocationSchema>,
      'toolId' | 'actionId' | 'taskId' | 'approvalDetails'
    >,
    tier: PolicyTier | null,
    actionName?: string,
    auditEnabled = true
  ): AuditContext {
    return {
      toolId: invocation.toolId,
      actionId: invocation.actionId,
      taskId: invocation.taskId,
      tier,
      auditEnabled,
      ...(actionName ? { actionName } : {}),
      ...(invocation.approvalDetails ? { approvalDetails: invocation.approvalDetails } : {})
    }
  }

  private async denyIfCancelled(context: AuditContext, isCancelled?: () => boolean): Promise<void> {
    let cancelled: boolean
    try {
      cancelled = isCancelled?.() ?? false
    } catch {
      return this.deny(context, 'policy_error')
    }
    if (cancelled) return this.deny(context, 'cancelled')
  }

  private async deny(context: AuditContext, reason: PolicyDenialReason): Promise<never> {
    const validatedReason = PolicyDenialReasonSchema.parse(reason)
    await this.record(context, 'blocked', validatedReason)
    throw new PolicyDeniedError(validatedReason)
  }

  private async record(
    context: AuditContext,
    outcome: PolicyAuditOutcome,
    denialReason?: PolicyDenialReason
  ): Promise<void> {
    if (!context.auditEnabled) return
    await this.dependencies.audit.record({
      toolId: context.toolId,
      actionId: context.actionId,
      taskId: context.taskId,
      tier: context.tier,
      ...(context.actionName ? { actionName: context.actionName } : {}),
      ...(context.actionHash ? { actionHash: context.actionHash } : {}),
      outcome,
      ...(denialReason ? { denialReason } : {})
    })
  }
}
