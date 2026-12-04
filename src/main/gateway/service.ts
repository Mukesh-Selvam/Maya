import { randomUUID } from 'node:crypto'
import {
  AddCompatibleGatewayKeySchema,
  GatewayChatRequestSchema,
  GatewayModelSchema,
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleEndpointViewSchema,
  type GatewayDashboard,
  type GatewayKey,
  type GatewayModel
} from '../../shared/gateway'
import { PolicyDeniedError, PolicyEngine } from '../policy/policy-engine'
import { LocalStore } from '../store/database'
import { GEMINI_MODEL } from './adapters/gemini'
import { GeminiAdapter } from './adapters/gemini'
import { OLLAMA_MODEL } from './adapters/ollama'
import { OllamaAdapter } from './adapters/ollama'
import {
  OPENAI_COMPATIBLE_TEST_PROMPT,
  OpenAICompatibleAdapter
} from './adapters/openai-compatible'
import { GatewayKeyVault } from './key-vault'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  GatewayPipeline,
  GatewayPipelineError,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA,
  type GatewayToolOptions,
  OLLAMA_CHAT_PARAMS_SCHEMA
} from './pipeline'
import type { GatewayStreamEvent } from '../../shared/gateway'
import { GatewayProviderError } from './provider'
import type { ToolPluginLoader } from '../tools/tool-runtime'

export class GatewayService {
  private readonly pipeline: GatewayPipeline

  constructor(
    private readonly store: LocalStore,
    private readonly vault: GatewayKeyVault,
    private readonly policy: PolicyEngine,
    private readonly gemini: GeminiAdapter,
    private readonly ollama: OllamaAdapter,
    private readonly onRequestLogged: (requestId: string) => void = () => {},
    private readonly now: () => Date = () => new Date(),
    private readonly tools?: ToolPluginLoader,
    private readonly compatible: OpenAICompatibleAdapter = new OpenAICompatibleAdapter()
  ) {
    this.pipeline = new GatewayPipeline(
      store,
      vault,
      { gemini, ollama, openaiCompatible: compatible },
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

    let ollamaHealth: GatewayDashboard['ollamaHealth'] = 'available'
    try {
      await this.ollama.validate()
    } catch {
      ollamaHealth = 'unavailable'
    }

    return {
      keys: this.vault.listKeys(),
      requests: this.store.listGatewayRequests(),
      dailyCosts: this.store.listGatewayDailyCosts(dailyStart.toISOString()),
      costByProvider: costs.byProvider,
      costByTool: costs.byTool,
      costByKey: costs.byKey,
      ollamaHealth
    }
  }

  async getModels(): Promise<GatewayModel[]> {
    const models: GatewayModel[] = []
    try {
      await this.ollama.validate()
      models.push(
        GatewayModelSchema.parse({
          id: 'ollama',
          provider: 'ollama',
          model: this.ollama.model,
          keyIds: [],
          localOnly: true,
          requiresApproval: false
        })
      )
    } catch (error) {
      if (!(error instanceof GatewayProviderError)) throw error
    }

    const readyKeyIds = this.vault
      .listKeys()
      .filter(
        (key) => key.provider === 'gemini' && key.status === 'enabled' && key.health === 'healthy'
      )
      .map((key) => key.id)
    if (readyKeyIds.length > 0) {
      models.push(
        GatewayModelSchema.parse({
          id: 'gemini',
          provider: 'gemini',
          model: this.gemini.model,
          keyIds: readyKeyIds,
          localOnly: false,
          requiresApproval: true
        })
      )
    }
    const compatibleConfig = this.store.getOpenAICompatibleConfig()
    if (
      compatibleConfig &&
      (compatibleConfig.freeNotBilled ||
        (compatibleConfig.inputPriceNanoUsdPerMillion !== null &&
          compatibleConfig.outputPriceNanoUsdPerMillion !== null))
    ) {
      const compatibleKeyIds = this.vault
        .listKeys()
        .filter(
          (key) =>
            key.provider === 'openai-compatible' &&
            key.origin === compatibleConfig.origin &&
            key.status === 'enabled' &&
            key.health === 'healthy' &&
            (key.monthlyBudgetNanoUsd > 0 || compatibleConfig.freeNotBilled)
        )
        .map((key) => key.id)
      if (compatibleKeyIds.length > 0) {
        models.push(
          GatewayModelSchema.parse({
            id: `openai-compatible:${compatibleConfig.modelId}`,
            provider: 'openai-compatible',
            model: compatibleConfig.modelId,
            keyIds: compatibleKeyIds,
            localOnly: false,
            requiresApproval: true
          })
        )
      }
    }
    return models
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
    return this.vault.addCompatibleKey(input)
  }

  async listCompatibleModels(keyId: string): Promise<{ models: string[] }> {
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
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('The test connection was cancelled.')
    }
    if (failure.value) {
      throw new GatewayPipelineError(failure.value.code, failure.value.message)
    }
    return {
      host: new URL(config.endpointUrl).hostname,
      modelId: config.modelId,
      mayCountAgainstUsage: true
    }
  }

  addKey(input: unknown): GatewayKey {
    return this.vault.addKey(input)
  }

  async validateKey(keyId: string): Promise<GatewayKey> {
    const key = this.vault.getKey(keyId)
    if (key.provider === 'openai-compatible') {
      const config = this.store.getOpenAICompatibleConfig()
      if (!config || key.origin !== config.origin) {
        throw new GatewayPipelineError(
          'key_origin_mismatch',
          'The key is bound to a different provider origin.'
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
    } = {}
  ): Promise<void> {
    const request = GatewayChatRequestSchema.parse(rawRequest)
    try {
      if (request.provider === 'openai-compatible' && options.source === 'voice') {
        throw new GatewayPipelineError(
          'voice_not_allowed',
          'Voice-originated requests cannot be sent to a cloud-compatible provider.'
        )
      }
      if (request.provider === 'gemini') {
        await this.policy.execute({
          toolId: 'gateway',
          actionId: 'gemini-chat',
          taskId: request.taskId,
          params: { keyId: request.keyId, prompt: request.prompt },
          approvalDetails: request.prompt,
          isCancelled: () => options.signal?.aborted === true,
          execute: async (params) => {
            const validated = GEMINI_CHAT_PARAMS_SCHEMA.parse(params)
            options.onStart?.()
            await this.pipeline.run(
              { ...request, keyId: validated.keyId, prompt: validated.prompt },
              emit,
              options.allowTools === false ? undefined : this.toolOptions(request.taskId, 'gemini'),
              options.signal
            )
          }
        })
      } else if (request.provider === 'ollama') {
        await this.policy.execute({
          toolId: 'gateway',
          actionId: 'ollama-chat',
          taskId: request.taskId,
          params: { prompt: request.prompt },
          isCancelled: () => options.signal?.aborted === true,
          execute: async (params) => {
            const validated = OLLAMA_CHAT_PARAMS_SCHEMA.parse(params)
            options.onStart?.()
            await this.pipeline.run(
              { ...request, prompt: validated.prompt },
              emit,
              options.allowTools === false ? undefined : this.toolOptions(request.taskId, 'ollama'),
              options.signal
            )
          }
        })
      } else {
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
        const approvalDetails = [
          'Provider: OpenAI-compatible',
          `Host: ${new URL(config.endpointUrl).hostname}`,
          `Model ID: ${config.modelId}`,
          '',
          request.prompt
        ].join('\n')
        await this.policy.execute({
          toolId: 'gateway',
          actionId: 'openai-compatible-chat',
          taskId: request.taskId,
          params: {
            keyId: request.keyId,
            modelId: request.modelId,
            prompt: request.prompt
          },
          approvalDetails,
          isCancelled: () => options.signal?.aborted === true,
          execute: async (params) => {
            const validated = OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA.parse(params)
            options.onStart?.()
            await this.pipeline.run(
              { ...request, ...validated, provider: 'openai-compatible' },
              emit,
              undefined,
              options.signal
            )
          }
        })
      }

      if (!options.signal?.aborted) emit({ requestId: request.requestId, type: 'done' })
    } catch (error) {
      if (options.signal?.aborted) return
      const code =
        error instanceof PolicyDeniedError
          ? error.reason
          : error instanceof GatewayPipelineError
            ? error.code
            : 'gateway_error'
      if (error instanceof PolicyDeniedError) {
        const model =
          request.provider === 'gemini'
            ? GEMINI_MODEL
            : request.provider === 'ollama'
              ? OLLAMA_MODEL
              : request.modelId
        this.store.recordGatewayRequest({
          id: randomUUID(),
          createdAt: this.now().toISOString(),
          provider: request.provider,
          model,
          keyId: null,
          tool: 'chat',
          inputTokens: 0,
          outputTokens: 0,
          notBilledByProvider:
            request.provider === 'openai-compatible' &&
            this.store.getOpenAICompatibleConfig()?.freeNotBilled === true,
          costNanoUsd: 0,
          latencyMs: 0,
          status: 'blocked',
          errorCode: code
        })
        this.onRequestLogged(request.requestId)
      }
      emit({
        requestId: request.requestId,
        type: 'error',
        code,
        message:
          request.provider === 'openai-compatible'
            ? redactGatewaySecrets(
                error instanceof Error ? error.message : 'The compatible provider request failed.'
              )
            : error instanceof Error
              ? error.message
              : 'Orbit could not complete the request.',
        ...(request.provider === 'openai-compatible' &&
        code !== 'approval_rejected' &&
        code !== 'cancelled' &&
        code !== 'voice_not_allowed'
          ? { switchToLocalAvailable: true }
          : {})
      })
    }
  }

  private toolOptions(
    taskId: string,
    provider: 'gemini' | 'ollama'
  ): GatewayToolOptions | undefined {
    if (!this.tools) return undefined
    return createGatewayToolOptions(this.tools, taskId, provider)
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
  taskId: string,
  provider: 'gemini' | 'ollama'
): GatewayToolOptions {
  const definitions = tools.definitions({ includeLocalOnly: provider === 'ollama' })
  const allowedNames = new Set(definitions.map((tool) => tool.name))
  return {
    tools: definitions,
    execute: (name, argumentsValue) => {
      if (!allowedNames.has(name)) {
        throw new Error('This tool is only available to local providers.')
      }
      return tools.call(taskId, name, argumentsValue)
    }
  }
}
