import { z } from 'zod'
import { MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH } from './code-agent-diff'

export const PolicyTierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4)
])

export type PolicyTier = z.infer<typeof PolicyTierSchema>

export const PolicyDenialReasonSchema = z.enum([
  'manifest_missing',
  'invalid_request',
  'invalid_params',
  'permission_denied',
  'tier_invalid',
  'tier_blocked',
  'kill_switch',
  'approval_denied',
  'expired',
  'hash_mismatch',
  'replayed',
  'cancelled',
  'policy_error',
  'undo_missing'
])

export type PolicyDenialReason = z.infer<typeof PolicyDenialReasonSchema>

export const ApprovalResultSchema = z.discriminatedUnion('approved', [
  z.object({ approved: z.literal(true) }).strict(),
  z.object({ approved: z.literal(false), reason: PolicyDenialReasonSchema }).strict()
])

export const ApprovalRequestSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    actionName: z.string().min(1).max(128),
    description: z.string().min(1).max(500),
    details: z.string().max(MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH).optional(),
    tier: z.union([z.literal(2), z.literal(3)]),
    actionHash: z.string().regex(/^[a-f0-9]{64}$/),
    requestedAt: z.string().datetime()
  })
  .strict()

export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>

export const PolicyStateSchema = z
  .object({
    killSwitchEnabled: z.boolean(),
    pendingApprovals: z.array(ApprovalRequestSchema)
  })
  .strict()

export type PolicyState = z.infer<typeof PolicyStateSchema>

export const KillSwitchUpdateSchema = z.object({ enabled: z.boolean() }).strict()

export const ApprovalResponseSchema = z
  .object({
    requestId: z.string().uuid(),
    actionHash: z.string().regex(/^[a-f0-9]{64}$/),
    approved: z.boolean()
  })
  .strict()

export const DemoActionResultSchema = z.string().min(1)

export interface PolicyApi {
  getState(): Promise<PolicyState>
  setKillSwitch(enabled: boolean): Promise<PolicyState>
  requestDemoDelete(): Promise<string>
  respondToApproval(requestId: string, actionHash: string, approved: boolean): Promise<PolicyState>
  onStateChanged(callback: (state: PolicyState) => void): () => void
}
