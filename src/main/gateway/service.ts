import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  AddGatewayKeySchema,
  AddCompatibleGatewayKeySchema,
  GatewayChatRequestSchema,
  GatewayModelSchema,
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleEndpointViewSchema,
  GatewayProviderConsentInputSchema,
  GatewayProviderConsentStatusSchema,
  type GatewayChatRequest,
  type GatewayDashboard,
  type GatewayKey,
  type GatewayModel,
  type GatewayProviderConsentInput,
  type GatewayProviderConsentStatus
} from '../../shared/gateway'
import { PolicyDeniedError, PolicyEngine } from '../policy/policy-engine'
import { KillSwitch } from '../policy/kill-switch'
import { LocalStore } from '../store/database'
import { GeminiAdapter } from './adapters/gemini'
import {
  OPENAI_COMPATIBLE_TEST_PROMPT,
  OpenAICompatibleAdapter
} from './adapters/openai-compatible'
import { GatewayKeyVault } from './key-vault'
import {
  GatewayPipeline,
  GatewayPipelineError,
  GEMINI_CHAT_PARAMS_SCHEMA,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA,
  type GatewayToolOptions
} from './pipeline'
import type { GatewayStreamEvent } from '../../shared/gateway'
import { GatewayProviderError } from './provider'
import type { ToolPluginLoader } from '../tools/tool-runtime'
import type { StructuredTextModel } from '../brain/structured-model'
import type { StructuredRequestContext } from '../brain/structured-model'
import {
  UntrustedContentSourceSchema,
  type UntrustedContentSource
} from '../../shared/untrusted-content'

const ContentApprovalOptionsSchema = z
  .object({ sourceTypes: z.array(UntrustedContentSourceSchema).max(8) })
  .strict()

export class GatewayService implements StructuredTextModel {
  private readonly pipeline: GatewayPipeline
  private readonly internalRequests = new Set<AbortController>()
  private readonly activeRequests = new Set<AbortController>()
  private readonly consentMonotonicDeadlines = new Map<string, number>()

  constructor(
    private readonly store: LocalStore,
    private readonly vault: GatewayKeyVault,
    private readonly policy: PolicyEngine,
    private readonly gemini: GeminiAdapter,
    private readonly onRequestLogged: (requestId: string) => void = () => {},
    private readonly now: () => Date = () => new Date(),
    _tools?: ToolPluginLoader,
    private readonly compatible: OpenAICompatibleAdapter = new OpenAICompatibleAdapter(),
    private readonly killSwitch: KillSwitch = new KillSwitch(),
    private readonly monotonicNow: () => number = () => performance.now()
  ) {
    this.killSwitch.subscribe((enabled) => {
      if (!enabled) return
      for (const controller of this.activeRequests) {
        controller.abort(new GatewayPipelineError('kill_switch', 'The kill switch is engaged.'))
      }
    })
    this.pipeline = new GatewayPipeline(
      store,
      vault,
      { gemini, openaiCompatible: compatible },
      onRequestLogged,
      { nowDate: now }
    )
  }

  async getDashboard(): Promise<GatewayDashboard> {
    const now = this.now()
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
    const dailyStart = new Date(now.getTime() - 13 * 24 * 60 * 60 * 1000)
    dailyStart.setUTCHours(0, 0, 0, 0)
    const costs = this.store.getGatewayCostGroups(monthStart)

    return {
      keys: this.vault.listKeys(),
      requests: this.store.listGatewayRequests(),
      dailyCosts: this.store.listGatewayDailyCosts(dailyStart.toISOString()),
      costByProvider: costs.byProvider,
      costByTool: costs.byTool,
      costByKey: costs.byKey
    }
  }

  async getModels(): Promise<GatewayModel[]> {
    const models: GatewayModel[] = []
    const geminiKeyIds = this.vault
      .listKeys()
      .filter(
        (key) =>
          key.provider === 'gemini' &&
          key.status === 'enabled' &&
          key.health === 'healthy' &&
          key.monthlyBudgetNanoUsd > 0
      )
      .map((key) => key.id)
    if (geminiKeyIds.length > 0) {
      models.push(
        GatewayModelSchema.parse({
          id: `gemini:${this.gemini.model}`,
          provider: 'gemini',
          model: this.gemini.model,
          keyIds: geminiKeyIds
        })
      )
    }

    const compatibleConfig = this.store.getOpenAICompatibleConfig()
    if (compatibleConfig) {
      const compatibleKeyIds = this.vault
        .listKeys()
        .filter(
          (key) =>
            key.provider === 'openai-compatible' &&
            key.origin === compatibleConfig.origin &&
            key.status === 'enabled' &&
            key.health === 'healthy' &&
            (compatibleConfig.freeNotBilled || key.monthlyBudgetNanoUsd > 0) &&
            (compatibleConfig.freeNotBilled ||
              (compatibleConfig.inputPriceNanoUsdPerMillion !== null &&
                compatibleConfig.outputPriceNanoUsdPerMillion !== null))
        )
        .map((key) => key.id)
      if (compatibleKeyIds.length > 0) {
        models.push(
          GatewayModelSchema.parse({
            id: `openai-compatible:${compatibleConfig.modelId}`,
            provider: 'openai-compatible',
            model: compatibleConfig.modelId,
            keyIds: compatibleKeyIds
          })
        )
      }
    }
    return models
  }

  getProviderConsents(): GatewayProviderConsentStatus[] {
    const compatibleConfig = this.store.getOpenAICompatibleConfig()
    const destinations = [
      {
        provider: 'gemini' as const,
        origin: 'https://generativelanguage.googleapis.com',
        modelId: this.gemini.model
      },
      ...(compatibleConfig
        ? [
            {
              provider: 'openai-compatible' as const,
              origin: compatibleConfig.origin,
              modelId: compatibleConfig.modelId
            }
          ]
        : [])
    ]
    return destinations.map((destination) => this.consentStatus(destination))
  }

  grantProviderConsent(rawInput: unknown): GatewayProviderConsentStatus {
    const input = GatewayProviderConsentInputSchema.parse(rawInput)
    const destination = this.resolveConsentDestination(input)
    const grantedAt = this.now()
    const expiresAt = new Date(grantedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
    this.consentMonotonicDeadlines.set(
      consentKey(destination),
      this.monotonicNow() + expiresAt.getTime() - grantedAt.getTime()
    )
    this.store.grantGatewayProviderConsent({
      ...destination,
      grantedAt: grantedAt.toISOString(),
      expiresAt: expiresAt.toISOString()
    })
    this.store.appendAuditEntry('gateway.provider_consent_granted', {
      provider: input.provider,
      origin: destination.origin,
      modelId: input.modelId,
      expiresAt: expiresAt.toISOString()
    })
    return this.consentStatus(destination)
  }

  revokeProviderConsent(rawInput: unknown): GatewayProviderConsentStatus {
    const input = GatewayProviderConsentInputSchema.parse(rawInput)
    const destination = this.resolveConsentDestination(input)
    this.store.revokeGatewayProviderConsent(
      input.provider,
      destination.origin,
      input.modelId,
      this.now().toISOString()
    )
    this.consentMonotonicDeadlines.delete(consentKey(destination))
    this.store.appendAuditEntry('gateway.provider_consent_revoked', {
      provider: input.provider,
      origin: destination.origin,
      modelId: input.modelId
    })
    return this.consentStatus(destination)
  }

  getCompatibleEndpoint(): ReturnType<typeof OpenAICompatibleEndpointViewSchema.parse> | null {
    const config = this.store.getOpenAICompatibleConfig()
    if (!config) return null
    const url = new URL(config.endpointUrl)
    return OpenAICompatibleEndpointViewSchema.parse({
      endpointUrl: config.endpointUrl,
      origin: config.origin,
      host: url.hostname,
      modelId: config.modelId,
      freeNotBilled: config.freeNotBilled,
      inputPriceNanoUsdPerMillion: config.inputPriceNanoUsdPerMillion,
      outputPriceNanoUsdPerMillion: config.outputPriceNanoUsdPerMillion
    })
  }

  async configureCompatibleEndpoint(
    rawInput: unknown
  ): Promise<ReturnType<typeof OpenAICompatibleEndpointViewSchema.parse>> {
    const input = OpenAICompatibleEndpointSchema.parse(rawInput)
    const config = await this.compatible.normalizeAndValidateEndpoint(input)
    this.store.setOpenAICompatibleConfig(config, this.now().toISOString())
    const view = this.getCompatibleEndpoint()
    if (!view) throw new Error('The compatible provider configuration was not saved.')
    return view
  }

  clearCompatibleEndpoint(): void {
    this.store.clearOpenAICompatibleConfig(this.now().toISOString())
  }

  addCompatibleKey(rawInput: unknown): GatewayKey {
    const input = AddCompatibleGatewayKeySchema.parse(rawInput)
    if (!this.store.getOpenAICompatibleConfig())
      throw new GatewayPipelineError('provider_not_configured', 'Configure the provider first.')
    return this.vault.addCompatibleKey(input)
  }

  async listCompatibleModels(keyId: string): Promise<{ models: string[] }> {
    this.assertKillSwitchOff()
    const config = this.store.getOpenAICompatibleConfig()
    if (!config)
      throw new GatewayPipelineError('provider_not_configured', 'Configure the provider first.')
    const key = this.vault.getKey(keyId)
    if (key.provider !== 'openai-compatible' || key.origin !== config.origin) {
      throw new GatewayPipelineError(
        'key_origin_mismatch',
        'The selected key is bound to another provider origin.'
      )
    }
    if (!this.hasValidProviderConsent('openai-compatible', config.origin, config.modelId)) {
      throw new GatewayPipelineError(
        'consent_required',
        'Grant consent for this provider origin and model before loading its model list.'
      )
    }
    const secret = this.vault.getSecretForValidation(keyId, config.origin)
    return { models: await this.compatible.listModels(secret, config) }
  }

  async testCompatibleConnection(
    keyId: string,
    options: { requestId?: string; taskId?: string; signal?: AbortSignal } = {}
  ): Promise<{
    host: string
    modelId: string
    mayCountAgainstUsage: true
  }> {
    this.assertKillSwitchOff()
    const config = this.store.getOpenAICompatibleConfig()
    if (!config)
      throw new GatewayPipelineError('provider_not_configured', 'Configure the provider first.')
    const key = this.vault.getKey(keyId)
    if (key.provider !== 'openai-compatible' || key.origin !== config.origin) {
      throw new GatewayPipelineError(
        'key_origin_mismatch',
        'The selected key is bound to another provider origin.'
      )
    }
    const failure: { value: Extract<GatewayStreamEvent, { type: 'error' }> | null } = {
      value: null
    }
    await this.streamChat(
      {
        requestId: options.requestId ?? randomUUID(),
        taskId: options.taskId ?? randomUUID(),
        provider: 'openai-compatible',
        keyId,
        modelId: config.modelId,
        prompt: OPENAI_COMPATIBLE_TEST_PROMPT
      },
      (event) => {
        if (event.type === 'error') failure.value = event
      },
      { allowTools: false, source: 'test', signal: options.signal }
    )
    if (failure.value) {
      throw new GatewayPipelineError(failure.value.code, failure.value.message)
    }
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('The test connection was cancelled.')
    }
    return {
      host: new URL(config.endpointUrl).hostname,
      modelId: config.modelId,
      mayCountAgainstUsage: true
    }
  }

  addKey(input: unknown): GatewayKey {
    return this.vault.addKey(AddGatewayKeySchema.parse(input))
  }

  async validateKey(keyId: string): Promise<GatewayKey> {
    this.assertKillSwitchOff()
    const key = this.vault.getKey(keyId)
    if (key.provider === 'gemini') {
      if (
        !this.hasValidProviderConsent(
          'gemini',
          'https://generativelanguage.googleapis.com',
          this.gemini.model
        )
      ) {
        throw new GatewayPipelineError(
          'consent_required',
          'Grant consent for Google Gemini and this model before validating its key.'
        )
      }
      const secret = this.vault.getSecretForValidation(keyId)
      try {
        await this.gemini.validate(secret)
        return this.vault.setHealth(keyId, 'healthy', true)
      } catch (error) {
        const health =
          error instanceof GatewayProviderError && error.code === 'invalid_key'
            ? 'invalid'
            : 'unavailable'
        this.vault.setHealth(keyId, health, true)
        throw error
      }
    }
    if (key.provider === 'openai-compatible') {
      const config = this.store.getOpenAICompatibleConfig()
      if (!config || key.origin !== config.origin) {
        throw new GatewayPipelineError(
          'key_origin_mismatch',
          'The key is bound to a different provider origin.'
        )
      }
      if (!this.hasValidProviderConsent('openai-compatible', config.origin, config.modelId)) {
        throw new GatewayPipelineError(
          'consent_required',
          'Grant consent for this provider origin and model before validating its key.'
        )
      }
      const secret = this.vault.getSecretForValidation(keyId, config.origin)
      try {
        await this.compatible.validate(secret, config)
        return this.vault.setHealth(keyId, 'healthy', true)
      } catch (error) {
        const health =
          error instanceof GatewayProviderError && error.code === 'invalid_key'
            ? 'invalid'
            : 'unavailable'
        this.vault.setHealth(keyId, health, true)
        throw error
      }
    }
    throw new GatewayPipelineError('provider_disabled', 'The selected provider is unavailable.')
  }

  rotateKey(keyId: string, secret: string): GatewayKey {
    return this.vault.rotateKey({ keyId, secret })
  }

  revokeKey(keyId: string): void {
    this.vault.revokeKey(keyId)
  }

  setKeyEnabled(keyId: string, enabled: boolean): GatewayKey {
    return this.vault.setEnabled(keyId, enabled)
  }

  setMonthlyBudget(keyId: string, monthlyBudgetNanoUsd: number): GatewayKey {
    return this.vault.setMonthlyBudget({ keyId, monthlyBudgetNanoUsd })
  }

  async streamChat(
    rawRequest: unknown,
    emit: (event: GatewayStreamEvent) => void,
    options: {
      allowTools?: boolean
      signal?: AbortSignal
      onStart?: () => void
      source?: 'typed' | 'voice' | 'test'
      contentApproval?: unknown
    } = {}
  ): Promise<void> {
    const request = GatewayChatRequestSchema.parse(rawRequest)
    const requestController = new AbortController()
    const abortFromCaller = (): void => {
      requestController.abort(options.signal?.reason)
    }
    if (options.signal?.aborted) {
      abortFromCaller()
    } else {
      options.signal?.addEventListener('abort', abortFromCaller, { once: true })
    }
    this.activeRequests.add(requestController)
    try {
      this.assertKillSwitchOff()
      const contentApproval =
        options.contentApproval === undefined
          ? undefined
          : ContentApprovalOptionsSchema.safeParse(options.contentApproval)
      if (contentApproval && !contentApproval.success) {
        throw new GatewayPipelineError(
          'content_source_invalid',
          'An unrecognized content source was blocked.'
        )
      }
      if (options.source === 'voice') {
        throw new GatewayPipelineError(
          'voice_not_allowed',
          'Voice-originated requests cannot be sent to an online provider.'
        )
      }
      if (request.provider === 'openai-compatible') {
        const config = this.store.getOpenAICompatibleConfig()
        if (!config) {
          throw new GatewayPipelineError(
            'provider_not_configured',
            'Configure the compatible provider before sending a request.'
          )
        }
        if (request.modelId !== config.modelId) {
          throw new GatewayPipelineError(
            'model_changed',
            'The configured model changed. Refresh the model list and try again.'
          )
        }
      }
      const config =
        request.provider === 'openai-compatible'
          ? this.store.getOpenAICompatibleConfig()
          : undefined
      const providerName =
        request.provider === 'gemini' ? 'Google Gemini' : 'OpenAI-compatible provider'
      const host = config
        ? new URL(config.endpointUrl).hostname
        : 'generativelanguage.googleapis.com'
      const modelId = request.provider === 'gemini' ? this.gemini.model : request.modelId
      const origin = config?.origin ?? 'https://generativelanguage.googleapis.com'
      if (!this.hasValidProviderConsent(request.provider, origin, modelId)) {
        this.store.recordGatewayRequest({
          id: randomUUID(),
          createdAt: this.now().toISOString(),
          provider: request.provider,
          model: modelId,
          keyId: null,
          tool: 'chat',
          inputTokens: 0,
          outputTokens: 0,
          costNanoUsd: 0,
          latencyMs: 0,
          status: 'blocked',
          errorCode: 'consent_required'
        })
        this.onRequestLogged(request.requestId)
        throw new GatewayPipelineError(
          'consent_required',
          `Consent is required for ${providerName} at ${host} using model ${modelId}. Review it in Gateway.`
        )
      }
      this.store.appendAuditEntry('gateway.provider_request', {
        provider: request.provider,
        origin,
        modelId,
        taskId: request.taskId
      })
      const execute = async (): Promise<void> => {
        options.onStart?.()
        await this.pipeline.run(request, emit, undefined, requestController.signal)
      }
      if (contentApproval?.success && contentApproval.data.sourceTypes.length) {
        const sourceNames = contentApproval.data.sourceTypes.map(sourceApprovalLabel).join(', ')
        const params =
          request.provider === 'gemini'
            ? GEMINI_CHAT_PARAMS_SCHEMA.parse({ keyId: request.keyId, prompt: request.prompt })
            : OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA.parse({
                keyId: request.keyId,
                modelId: request.modelId,
                prompt: request.prompt
              })
        await this.policy.execute({
          toolId: 'gateway',
          actionId: request.provider === 'gemini' ? 'gemini-chat' : 'openai-compatible-chat',
          taskId: request.taskId,
          params,
          approvalDetails: [
            `Source type: ${sourceNames}`,
            `Provider: ${providerName}`,
            `Host: ${host}`,
            `Model ID: ${modelId}`,
            '',
            'Exact outbound text:',
            request.prompt
          ].join('\n'),
          isCancelled: () => requestController.signal.aborted,
          execute
        })
      } else {
        await execute()
      }
      if (!requestController.signal.aborted) emit({ requestId: request.requestId, type: 'done' })
    } catch (error) {
      if (options.signal?.aborted && !this.killSwitch.isEnabled) return
      const code =
        error instanceof PolicyDeniedError
          ? error.reason
          : error instanceof GatewayPipelineError
            ? error.code
            : 'gateway_error'
      emit({
        requestId: request.requestId,
        type: 'error',
        code,
        message:
          code === 'kill_switch'
            ? 'The kill switch is engaged.'
            : redactGatewaySecrets(
                error instanceof Error ? error.message : 'The compatible provider request failed.'
              )
      })
    } finally {
      this.activeRequests.delete(requestController)
      options.signal?.removeEventListener('abort', abortFromCaller)
    }
  }

  async structuredChat(
    prompt: string,
    schema: Record<string, unknown>,
    context: StructuredRequestContext = {}
  ): Promise<string> {
    const models = await this.getModels()
    const model = models.find((candidate) => candidate.keyIds.length > 0)
    const keyId = model?.keyIds[0]
    if (!model || !keyId) {
      throw new GatewayPipelineError(
        'provider_unavailable',
        'Connect, validate, and enable a healthy cloud model first.'
      )
    }
    const outboundText = [
      'Return only a JSON value matching this JSON Schema. Do not include Markdown fences.',
      JSON.stringify(schema),
      'Request:',
      prompt
    ].join('\n\n')

    const controller = new AbortController()
    this.internalRequests.add(controller)
    const timeout = setTimeout(
      () => controller.abort(new GatewayPipelineError('timeout', 'The request timed out.')),
      90_000
    )
    timeout.unref?.()
    let response = ''
    const failure: { value: Extract<GatewayStreamEvent, { type: 'error' }> | null } = {
      value: null
    }
    try {
      await this.streamChat(
        structuredRequest(model, keyId, outboundText, context.taskId),
        (event) => {
          if (event.type === 'delta') response += event.text
          else if (event.type === 'error') failure.value = event
        },
        {
          allowTools: false,
          signal: controller.signal,
          source: 'typed',
          ...(context.untrustedSources?.length
            ? { contentApproval: { sourceTypes: context.untrustedSources } }
            : {})
        }
      )
      if (controller.signal.aborted) throw controller.signal.reason
      if (failure.value) {
        throw new GatewayPipelineError(failure.value.code, failure.value.message)
      }
      if (!response.trim()) {
        throw new GatewayPipelineError(
          'empty_response',
          'The configured provider returned an empty response.'
        )
      }
      return response
    } finally {
      clearTimeout(timeout)
      this.internalRequests.delete(controller)
    }
  }

  abortInternalRequests(): void {
    for (const controller of this.internalRequests) {
      controller.abort(new GatewayPipelineError('cancelled', 'The request was stopped.'))
    }
  }

  private assertKillSwitchOff(): void {
    if (this.killSwitch.isEnabled) {
      throw new GatewayPipelineError('kill_switch', 'The kill switch is engaged.')
    }
  }

  private resolveConsentDestination(
    input: GatewayProviderConsentInput
  ): Pick<GatewayProviderConsentStatus, 'provider' | 'origin' | 'modelId'> {
    if (input.provider === 'gemini') {
      if (input.modelId !== this.gemini.model) {
        throw new GatewayPipelineError('model_changed', 'The Gemini model is not active.')
      }
      return {
        provider: input.provider,
        origin: 'https://generativelanguage.googleapis.com',
        modelId: input.modelId
      }
    }
    const config = this.store.getOpenAICompatibleConfig()
    if (!config || config.modelId !== input.modelId) {
      throw new GatewayPipelineError(
        'model_changed',
        'The configured compatible-provider model is not active.'
      )
    }
    return { provider: input.provider, origin: config.origin, modelId: input.modelId }
  }

  private consentStatus(
    destination: Pick<GatewayProviderConsentStatus, 'provider' | 'origin' | 'modelId'>
  ): GatewayProviderConsentStatus {
    const stored = this.store.getGatewayProviderConsent(
      destination.provider,
      destination.origin,
      destination.modelId
    )
    const consented = stored !== undefined && this.isConsentValid(stored)
    return GatewayProviderConsentStatusSchema.parse({
      ...destination,
      grantedAt: stored?.grantedAt ?? null,
      expiresAt: stored?.expiresAt ?? null,
      consented
    })
  }

  private hasValidProviderConsent(
    provider: 'gemini' | 'openai-compatible',
    origin: string,
    modelId: string
  ): boolean {
    const stored = this.store.getGatewayProviderConsent(provider, origin, modelId)
    return stored !== undefined && this.isConsentValid(stored)
  }

  private isConsentValid(
    stored: NonNullable<ReturnType<LocalStore['getGatewayProviderConsent']>>
  ): boolean {
    if (stored.revokedAt !== null) return false

    const now = this.now()
    const nowMs = now.getTime()
    const grantedAtMs = new Date(stored.grantedAt).getTime()
    const expiresAtMs = new Date(stored.expiresAt).getTime()
    const lastObservedAtMs = new Date(stored.lastObservedAt).getTime()
    const key = consentKey(stored)
    const monotonicNow = this.monotonicNow()
    let monotonicDeadline = this.consentMonotonicDeadlines.get(key)
    if (monotonicDeadline === undefined) {
      monotonicDeadline = monotonicNow + Math.max(0, expiresAtMs - nowMs)
      this.consentMonotonicDeadlines.set(key, monotonicDeadline)
    }
    if (
      !Number.isFinite(nowMs) ||
      !Number.isFinite(grantedAtMs) ||
      !Number.isFinite(expiresAtMs) ||
      !Number.isFinite(lastObservedAtMs) ||
      !Number.isFinite(monotonicNow) ||
      nowMs < grantedAtMs ||
      nowMs < lastObservedAtMs ||
      monotonicNow >= monotonicDeadline
    ) {
      this.store.revokeGatewayProviderConsent(
        stored.provider,
        stored.origin,
        stored.modelId,
        monotonicNow >= monotonicDeadline ? stored.expiresAt : stored.lastObservedAt
      )
      return false
    }

    this.store.observeGatewayProviderConsentClock(
      stored.provider,
      stored.origin,
      stored.modelId,
      now.toISOString()
    )
    return nowMs < expiresAtMs
  }
}

function consentKey(input: { provider: string; origin: string; modelId: string }): string {
  return JSON.stringify([input.provider, input.origin, input.modelId])
}

function sourceApprovalLabel(source: UntrustedContentSource): string {
  switch (source) {
    case 'file_content':
      return 'file content'
    case 'clipboard_string':
      return 'clipboard'
    case 'filename':
      return 'filename'
    case 'tool_output':
      return 'tool output'
    case 'cli_output':
      return 'CLI output'
    case 'screenshot':
      return 'screenshot'
    case 'memory':
      return 'memory'
    case 'web':
      return 'web text'
  }
}

function redactGatewaySecrets(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g,
      '[REDACTED]'
    )
    .replace(/\b[A-Za-z0-9]{40,}\b/g, '[REDACTED]')
    .slice(0, 256)
}

export function createGatewayToolOptions(
  tools: ToolPluginLoader,
  taskId: string
): GatewayToolOptions {
  const definitions = tools.definitions({ includeLocalOnly: false })
  const allowedNames = new Set(definitions.map((tool) => tool.name))
  return {
    tools: definitions,
    execute: (name, argumentsValue) => {
      if (!allowedNames.has(name)) {
        throw new Error('This tool is unavailable to cloud providers.')
      }
      return tools.call(taskId, name, argumentsValue)
    }
  }
}

function structuredRequest(
  model: GatewayModel,
  keyId: string,
  prompt: string,
  taskId?: string
): GatewayChatRequest {
  const common = {
    requestId: randomUUID(),
    taskId: taskId ?? randomUUID(),
    keyId,
    prompt
  }
  if (model.provider === 'gemini') return { ...common, provider: 'gemini' }
  if (model.provider === 'openai-compatible') {
    return { ...common, provider: 'openai-compatible', modelId: model.model }
  }
  throw new GatewayPipelineError('provider_unavailable', 'No active cloud model is available.')
}
