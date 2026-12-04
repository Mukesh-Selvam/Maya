import { randomUUID } from 'node:crypto'
import {
  GatewayChatRequestSchema,
  GatewayModelSchema,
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
import { GatewayKeyVault } from './key-vault'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  GatewayPipeline,
  GatewayPipelineError,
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
    private readonly tools?: ToolPluginLoader
  ) {
    this.pipeline = new GatewayPipeline(store, vault, { gemini, ollama }, onRequestLogged, {
      nowDate: now
    })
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
      .filter((key) => key.status === 'enabled' && key.health === 'healthy')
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
    return models
  }

  addKey(input: unknown): GatewayKey {
    return this.vault.addKey(input)
  }

  async validateKey(keyId: string): Promise<GatewayKey> {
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
    options: { allowTools?: boolean; signal?: AbortSignal; onStart?: () => void } = {}
  ): Promise<void> {
    const request = GatewayChatRequestSchema.parse(rawRequest)
    try {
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
      } else {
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
        this.store.recordGatewayRequest({
          id: randomUUID(),
          createdAt: this.now().toISOString(),
          provider: request.provider,
          model: request.provider === 'gemini' ? GEMINI_MODEL : OLLAMA_MODEL,
          keyId: null,
          tool: 'chat',
          inputTokens: 0,
          outputTokens: 0,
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
        message: error instanceof Error ? error.message : 'Orbit could not complete the request.'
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
