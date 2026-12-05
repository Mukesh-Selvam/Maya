import { z } from 'zod'

export const GatewayProviderSchema = z.enum(['gemini', 'ollama', 'openai-compatible'])
export type GatewayProviderId = z.infer<typeof GatewayProviderSchema>
const ActiveGatewayProviderSchema = z.enum(['gemini', 'openai-compatible'])

const ProviderModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/)
  .refine(
    (value) =>
      !/^(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|Bearer\s)/i.test(
        value
      ) && !/^[A-Za-z0-9]{40,}$/.test(value),
    'Model IDs cannot resemble credentials.'
  )

export const GatewayModelSchema = z
  .object({
    id: z.string().min(1).max(256),
    provider: ActiveGatewayProviderSchema,
    model: ProviderModelIdSchema,
    keyIds: z.array(z.string().uuid()).max(500)
  })
  .strict()
export type GatewayModel = z.infer<typeof GatewayModelSchema>

export const GatewayProviderConsentStatusSchema = z
  .object({
    provider: ActiveGatewayProviderSchema,
    origin: z.string().url(),
    modelId: ProviderModelIdSchema,
    grantedAt: z.string().datetime().nullable(),
    expiresAt: z.string().datetime().nullable(),
    consented: z.boolean()
  })
  .strict()
export type GatewayProviderConsentStatus = z.infer<typeof GatewayProviderConsentStatusSchema>

export const GatewayProviderConsentInputSchema = z
  .object({
    provider: ActiveGatewayProviderSchema,
    modelId: ProviderModelIdSchema
  })
  .strict()
export type GatewayProviderConsentInput = z.infer<typeof GatewayProviderConsentInputSchema>

export const GatewayKeyHealthSchema = z.enum(['unknown', 'healthy', 'invalid', 'unavailable'])
export type GatewayKeyHealth = z.infer<typeof GatewayKeyHealthSchema>

export const GatewayKeyStatusSchema = z.enum(['disabled', 'enabled', 'revoked'])
export type GatewayKeyStatus = z.infer<typeof GatewayKeyStatusSchema>

export const GatewayKeySchema = z
  .object({
    id: z.string().uuid(),
    provider: z.enum(['gemini', 'openai-compatible']),
    origin: z.string().url().nullable().optional(),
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
    model: ProviderModelIdSchema,
    keyId: z.string().uuid().nullable(),
    tool: z.string().min(1).max(64),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    usageSource: z.enum(['reported', 'estimate']).optional(),
    notBilledByProvider: z.boolean().optional(),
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
    costNanoUsd: z.number().int().nonnegative(),
    notBilledByProvider: z.boolean().default(false)
  })
  .strict()

export const GatewayDashboardSchema = z
  .object({
    keys: z.array(GatewayKeySchema),
    requests: z.array(GatewayRequestLogSchema),
    dailyCosts: z.array(GatewayDailyCostSchema),
    costByProvider: z.array(GatewayCostGroupSchema),
    costByTool: z.array(GatewayCostGroupSchema),
    costByKey: z.array(GatewayCostGroupSchema)
  })
  .strict()
export type GatewayDashboard = z.infer<typeof GatewayDashboardSchema>

const OpenAICompatibleEndpointBaseSchema = z
  .object({
    endpointUrl: z.string().trim().min(1).max(2_048),
    modelId: ProviderModelIdSchema,
    privateAddressConfirmation: z.string().trim().max(64).nullable(),
    freeNotBilled: z.boolean(),
    inputPriceNanoUsdPerMillion: z.number().int().positive().max(1_000_000_000_000).nullable(),
    outputPriceNanoUsdPerMillion: z.number().int().positive().max(1_000_000_000_000).nullable()
  })
  .strict()
const compatiblePricingIsValid = (input: {
  freeNotBilled: boolean
  inputPriceNanoUsdPerMillion: number | null
  outputPriceNanoUsdPerMillion: number | null
}): boolean =>
  !input.freeNotBilled ||
  (input.inputPriceNanoUsdPerMillion === null && input.outputPriceNanoUsdPerMillion === null)

export const OpenAICompatibleEndpointSchema = OpenAICompatibleEndpointBaseSchema.refine(
  compatiblePricingIsValid,
  'Free / not billed must be selected separately from price estimates.'
)
export type OpenAICompatibleEndpointInput = z.infer<typeof OpenAICompatibleEndpointSchema>

export const OpenAICompatibleProviderConfigSchema = OpenAICompatibleEndpointBaseSchema.extend({
  origin: z.string().url()
})
  .strict()
  .refine(
    compatiblePricingIsValid,
    'Free / not billed must be selected separately from price estimates.'
  )
export type OpenAICompatibleProviderConfig = z.infer<typeof OpenAICompatibleProviderConfigSchema>

export const OpenAICompatibleEndpointViewSchema = z
  .object({
    endpointUrl: z.string().url(),
    origin: z.string().url(),
    host: z.string().min(1).max(255),
    modelId: ProviderModelIdSchema,
    freeNotBilled: z.boolean(),
    inputPriceNanoUsdPerMillion: z.number().int().positive().nullable(),
    outputPriceNanoUsdPerMillion: z.number().int().positive().nullable()
  })
  .strict()
export type OpenAICompatibleEndpointView = z.infer<typeof OpenAICompatibleEndpointViewSchema>

export const CompatibleProviderModelListSchema = z
  .object({
    models: z.array(ProviderModelIdSchema).max(256)
  })
  .strict()
export type CompatibleProviderModelList = z.infer<typeof CompatibleProviderModelListSchema>

export const CompatibleProviderTestResultSchema = z
  .object({
    host: z.string().min(1).max(255),
    modelId: ProviderModelIdSchema,
    mayCountAgainstUsage: z.literal(true)
  })
  .strict()
export type CompatibleProviderTestResult = z.infer<typeof CompatibleProviderTestResultSchema>

const KeyLabelSchema = z.string().trim().min(1).max(64)
const SecretInputSchema = z.string().trim().min(10).max(2048)
export const AddGatewayKeySchema = z
  .object({
    label: KeyLabelSchema,
    secret: SecretInputSchema
  })
  .strict()
export type AddGatewayKeyInput = z.infer<typeof AddGatewayKeySchema>

export const AddCompatibleGatewayKeySchema = z
  .object({
    label: KeyLabelSchema,
    secret: SecretInputSchema
  })
  .strict()
export type AddCompatibleGatewayKeyInput = z.infer<typeof AddCompatibleGatewayKeySchema>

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
      provider: z.literal('openai-compatible'),
      keyId: z.string().uuid(),
      modelId: ProviderModelIdSchema,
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
  getProviderConsents(): Promise<GatewayProviderConsentStatus[]>
  grantProviderConsent(input: GatewayProviderConsentInput): Promise<GatewayProviderConsentStatus>
  revokeProviderConsent(input: GatewayProviderConsentInput): Promise<GatewayProviderConsentStatus>
  getCompatibleEndpoint(): Promise<OpenAICompatibleEndpointView | null>
  configureCompatibleEndpoint(
    input: OpenAICompatibleEndpointInput
  ): Promise<OpenAICompatibleEndpointView>
  clearCompatibleEndpoint(): Promise<void>
  listCompatibleModels(keyId: string): Promise<CompatibleProviderModelList>
  testCompatibleConnection(keyId: string): Promise<CompatibleProviderTestResult>
  addCompatibleKey(input: AddCompatibleGatewayKeyInput): Promise<GatewayKey>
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
