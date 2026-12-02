import { randomUUID } from 'node:crypto'
import {
  ApprovalRequestSchema,
  type ApprovalRequest,
  type PolicyDenialReason,
  type PolicyTier
} from '../../shared/policy'
import { actionHashesEqual } from './action-hash'

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000

export interface ApprovalRequestInput {
  taskId: string
  actionId: string
  actionName: string
  description: string
  details?: string
  tier: Extract<PolicyTier, 2 | 3>
  actionHash: string
}

export type ApprovalResult = { approved: true } | { approved: false; reason: PolicyDenialReason }

export type ApprovalResponseResult =
  | { accepted: true }
  | { accepted: false; reason: 'expired' | 'hash_mismatch' | 'replayed' | 'cancelled' }

interface PendingApproval {
  request: ApprovalRequest
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
  resolve: (result: ApprovalResult) => void
}

export class ApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly completed = new Map<string, PolicyDenialReason>()
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly createId: () => string = randomUUID,
    private readonly now: () => number = () => performance.now(),
    private readonly timeoutMs: number = DEFAULT_APPROVAL_TIMEOUT_MS
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Approval timeout must be a positive finite number.')
    }
  }

  requestApproval(input: ApprovalRequestInput): Promise<ApprovalResult> {
    const request = ApprovalRequestSchema.parse({
      ...input,
      id: this.createId(),
      requestedAt: new Date().toISOString()
    })

    if (this.pending.has(request.id) || this.completed.has(request.id)) {
      throw new Error('Approval request IDs must be unique.')
    }

    return new Promise((resolve) => {
      const approval: PendingApproval = {
        request,
        expiresAt: this.now() + this.timeoutMs,
        timer: setTimeout(() => this.expire(request.id), this.timeoutMs),
        resolve
      }
      this.pending.set(request.id, approval)
      this.notify()
    })
  }

  respond(requestId: string, actionHash: string, approved: boolean): ApprovalResponseResult {
    const pendingApproval = this.pending.get(requestId)
    if (!pendingApproval) {
      const reason = this.completed.get(requestId)
      return {
        accepted: false,
        reason: reason === 'expired' || reason === 'cancelled' ? reason : 'replayed'
      }
    }

    if (this.now() >= pendingApproval.expiresAt) {
      this.finish(requestId, pendingApproval, { approved: false, reason: 'expired' })
      return { accepted: false, reason: 'expired' }
    }

    if (!actionHashesEqual(pendingApproval.request.actionHash, actionHash)) {
      return { accepted: false, reason: 'hash_mismatch' }
    }

    this.finish(
      requestId,
      pendingApproval,
      approved ? { approved: true } : { approved: false, reason: 'approval_denied' }
    )
    return { accepted: true }
  }

  cancelPending(): void {
    for (const [requestId, approval] of this.pending) {
      this.finish(requestId, approval, { approved: false, reason: 'cancelled' })
    }
  }

  cancelTask(taskId: string): void {
    for (const [requestId, approval] of this.pending) {
      if (approval.request.taskId === taskId) {
        this.finish(requestId, approval, { approved: false, reason: 'cancelled' })
      }
    }
  }

  listPending(): ApprovalRequest[] {
    for (const [requestId, approval] of this.pending) {
      if (this.now() >= approval.expiresAt) {
        this.finish(requestId, approval, { approved: false, reason: 'expired' })
      }
    }
    return [...this.pending.values()].map(({ request }) => request)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private expire(requestId: string): void {
    const approval = this.pending.get(requestId)
    if (!approval) return

    const remaining = approval.expiresAt - this.now()
    if (remaining > 0) {
      approval.timer = setTimeout(() => this.expire(requestId), remaining)
      return
    }

    this.finish(requestId, approval, { approved: false, reason: 'expired' })
  }

  private finish(requestId: string, approval: PendingApproval, result: ApprovalResult): void {
    if (this.pending.get(requestId) !== approval) return
    this.pending.delete(requestId)
    clearTimeout(approval.timer)
    const completedReason = result.approved ? 'replayed' : result.reason
    this.completed.set(requestId, completedReason)
    approval.resolve(result)
    this.notify()
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}
