import { z } from 'zod'

export const GatewayProviderSchema = z.enum(['gemini', 'ollama'])
export type GatewayProviderId = z.infer<typeof GatewayProviderSchema>

export const GatewayModelSchema = z
  .object({
    id: z.string().min(1).max(256),
    provider: GatewayProviderSchema,
    model: z.string().trim().min(1).max(128),
    keyIds: z.array(z.string().uuid()).max(500),
    localOnly: z.boolean(),
    requiresApproval: z.boolean()
  })
  .strict()
export type GatewayModel = z.infer<typeof GatewayModelSchema>

export const GatewayKeyHealthSchema = z.enum(['unknown', 'healthy', 'invalid', 'unavailable'])
export type GatewayKeyHealth = z.infer<typeof GatewayKeyHealthSchema>

export const GatewayKeyStatusSchema = z.enum(['disabled', 'enabled', 'revoked'])
export type GatewayKeyStatus = z.infer<typeof GatewayKeyStatusSchema>

export const GatewayKeySchema = z
  .object({
    id: z.string().uuid(),
    provider: z.literal('gemini'),
    label: z.string().min(1).max(64),
    maskedKey: z.string().regex(/^••••••••$/),
    status: GatewayKeyStatusSchema,
    health: GatewayKeyHealthSchema,
    monthlyBudgetNanoUsd: z.number().int().nonnegative(),
    monthSpendNanoUsd: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
    lastValidatedAt: z.string().datetime().nullable()
  })
  .strict()
export type GatewayKey = z.infer<typeof GatewayKeySchema>

export const GatewayRequestStatusSchema = z.enum([
  'success',
  'failed',
  'blocked',
  'cached',
  'cancelled'
])
export type GatewayRequestStatus = z.infer<typeof GatewayRequestStatusSchema>

export const GatewayRequestLogSchema = z
  .object({
    id: z.string().uuid(),
    createdAt: z.string().datetime(),
    provider: GatewayProviderSchema,
    model: z.string().min(1).max(128),
    keyId: z.string().uuid().nullable(),
    tool: z.string().min(1).max(64),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costNanoUsd: z.number().int().nonnegative(),
    latencyMs: z.number().int().nonnegative(),
    status: GatewayRequestStatusSchema,
    errorCode: z.string().min(1).max(64).nullable()
  })
  .strict()
export type GatewayRequestLog = z.infer<typeof GatewayRequestLogSchema>

export const GatewayDailyCostSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    costNanoUsd: z.number().int().nonnegative()
  })
  .strict()

export const GatewayCostGroupSchema = z
  .object({
    id: z.string().min(1).max(128),
    label: z.string().min(1).max(128),
    costNanoUsd: z.number().int().nonnegative()
  })
  .strict()

export const GatewayDashboardSchema = z
  .object({
    keys: z.array(GatewayKeySchema),
    requests: z.array(GatewayRequestLogSchema),
    dailyCosts: z.array(GatewayDailyCostSchema),
    costByProvider: z.array(GatewayCostGroupSchema),
    costByTool: z.array(GatewayCostGroupSchema),
    costByKey: z.array(GatewayCostGroupSchema),
    ollamaHealth: z.enum(['available', 'unavailable'])
  })
  .strict()
export type GatewayDashboard = z.infer<typeof GatewayDashboardSchema>

const KeyLabelSchema = z.string().trim().min(1).max(64)
const SecretInputSchema = z.string().trim().min(10).max(2048)
export const AddGatewayKeySchema = z
  .object({
    label: KeyLabelSchema,
    secret: SecretInputSchema
  })
  .strict()
export type AddGatewayKeyInput = z.infer<typeof AddGatewayKeySchema>

export const RotateGatewayKeySchema = z
  .object({
    keyId: z.string().uuid(),
    secret: SecretInputSchema
  })
  .strict()

export const GatewayKeyIdSchema = z.object({ keyId: z.string().uuid() }).strict()

export const GatewayKeyEnabledSchema = z
  .object({
    keyId: z.string().uuid(),
    enabled: z.boolean()
  })
  .strict()

export const MAX_MONTHLY_BUDGET_NANO_USD = 10_000_000_000_000
export const GatewayBudgetSchema = z
  .object({
    keyId: z.string().uuid(),
    monthlyBudgetNanoUsd: z.number().int().min(0).max(MAX_MONTHLY_BUDGET_NANO_USD)
  })
  .strict()

const ChatPromptSchema = z.string().trim().min(1).max(100_000)
export const GatewayChatRequestSchema = z.discriminatedUnion('provider', [
  z
    .object({
      requestId: z.string().uuid(),
      taskId: z.string().uuid(),
      provider: z.literal('gemini'),
      keyId: z.string().uuid(),
      prompt: ChatPromptSchema
    })
    .strict(),
  z
    .object({
      requestId: z.string().uuid(),
      taskId: z.string().uuid(),
      provider: z.literal('ollama'),
      prompt: ChatPromptSchema
    })
    .strict()
])
export type GatewayChatRequest = z.infer<typeof GatewayChatRequestSchema>

export const GatewayStreamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('delta'),
      text: z.string()
    })
    .strict(),
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('reset')
    })
    .strict(),
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('done')
    })
    .strict(),
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('error'),
      code: z.string().min(1).max(64),
      message: z.string().min(1).max(256)
    })
    .strict(),
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('tool-status'),
      jobId: z.string().uuid(),
      toolId: z.string().min(1).max(128),
      actionId: z.string().min(1).max(128),
      status: z.enum(['started', 'succeeded', 'failed', 'cancelled'])
    })
    .strict()
])
export type GatewayStreamEvent = z.infer<typeof GatewayStreamEventSchema>
export const GatewayUpdateEventSchema = z.object({ updatedAt: z.string().datetime() }).strict()
export type GatewayUpdateEvent = z.infer<typeof GatewayUpdateEventSchema>

export interface GatewayApi {
  getDashboard(): Promise<GatewayDashboard>
  getModels(): Promise<GatewayModel[]>
  addKey(input: AddGatewayKeyInput): Promise<GatewayKey>
  validateKey(keyId: string): Promise<GatewayKey>
  rotateKey(keyId: string, secret: string): Promise<GatewayKey>
  revokeKey(keyId: string): Promise<void>
  setKeyEnabled(keyId: string, enabled: boolean): Promise<GatewayKey>
  setMonthlyBudget(keyId: string, monthlyBudgetNanoUsd: number): Promise<GatewayKey>
  streamChat(
    request: GatewayChatRequest,
    onEvent: (event: GatewayStreamEvent) => void
  ): Promise<void>
  onRequestLogged(callback: (event: GatewayUpdateEvent) => void): () => void
}
