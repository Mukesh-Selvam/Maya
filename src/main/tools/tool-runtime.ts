import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ToolJob } from '../../shared/tools'
import type { PolicyEngine } from '../policy/policy-engine'
import type { ToolManifestRegistry } from '../policy/tool-manifest'
import type { PersistentJobQueue } from '../jobs/job-queue'
import type { StoredToolJob } from '../store/database'
import type { ToolActionHandler } from './builtins'
import type { PolicyTier } from '../../shared/policy'

export interface ModelToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ValidatedModelToolCall {
  toolName: string
  actionName: string
  description: string
  tier: PolicyTier
  parameters: unknown
}

export class ToolPluginLoader {
  private readonly handlers = new Map<string, ToolActionHandler>()
  private readonly modelNames = new Map<string, string>()
  private sealed = false
  private policy: PolicyEngine | null = null

  constructor(
    private readonly manifests: ToolManifestRegistry,
    private readonly queue: PersistentJobQueue
  ) {}

  registerPlugin(
    manifest: Parameters<ToolManifestRegistry['register']>[0],
    handlers: ReadonlyMap<string, ToolActionHandler>
  ): void {
    if (this.sealed) throw new Error('Tool plugins can only be loaded during main-process startup.')
    this.manifests.register(manifest)
    for (const action of manifest.actions) {
      const handler = handlers.get(`${manifest.id}.${action.id}`)
      if (!handler) throw new Error(`Missing implementation for ${manifest.id}.${action.id}.`)
      this.handlers.set(`${manifest.id}.${action.id}`, handler)
      this.modelNames.set(
        `${manifest.id}__${action.id.replaceAll('-', '_')}`,
        `${manifest.id}.${action.id}`
      )
    }
  }

  seal(): void {
    if (this.sealed) throw new Error('Tool plugins are already sealed.')
    this.manifests.seal()
    this.sealed = true
  }

  setPolicyEngine(policy: PolicyEngine): void {
    if (!this.sealed)
      throw new Error('Seal tool registrations before connecting the policy engine.')
    this.policy = policy
  }

  definitions(
    options: {
      includeLocalOnly?: boolean
      excludeBlocked?: boolean
    } = {}
  ): ModelToolDefinition[] {
    this.assertSealed()
    const definitions: ModelToolDefinition[] = []
    for (const [name, handler] of this.handlers) {
      if (handler.manifest.localOnly && options.includeLocalOnly === false) continue
      if (options.excludeBlocked && handler.manifest.tier === 4) continue
      if (!handler.manifest.outputSchema) {
        throw new Error(`Tool action ${name} has no output schema.`)
      }
      const parameters = z.toJSONSchema(handler.manifest.inputSchema)
      if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) {
        throw new Error(`Tool action ${name} has an invalid JSON schema.`)
      }
      definitions.push({
        name: `${name.split('.')[0]}__${name.split('.').slice(1).join('.').replaceAll('-', '_')}`,
        description: handler.manifest.description,
        parameters: parameters as Record<string, unknown>
      })
    }
    return definitions
  }

  validateModelCall(name: string, rawParams: unknown): ValidatedModelToolCall {
    this.assertSealed()
    const fullName = this.modelNames.get(name)
    if (!fullName) throw new Error(`The model requested an unregistered tool: ${name}.`)
    const handler = this.handlers.get(fullName)
    const [toolId, ...actionParts] = fullName.split('.')
    const actionId = actionParts.join('.')
    if (!handler || !toolId || !actionId) {
      throw new Error(`The model requested an unregistered tool: ${name}.`)
    }
    const manifest = this.manifests.resolve(toolId, actionId)
    if (!manifest) throw new Error(`The tool manifest is unavailable: ${name}.`)
    if (manifest.tier === 4) throw new Error('The requested tool action is blocked by policy.')

    return {
      toolName: name,
      actionName: manifest.name,
      description: manifest.description,
      tier: manifest.tier,
      parameters: manifest.inputSchema.parse(rawParams)
    }
  }

  async call(taskId: string, name: string, rawParams: unknown): Promise<unknown> {
    this.assertSealed()
    if (!this.policy) throw new Error('The policy engine is not connected to the tool runtime.')
    const policy = this.policy
    const fullName = this.modelNames.get(name) ?? name
    const [toolId, ...actionParts] = fullName.split('.')
    const actionId = actionParts.join('.')
    const handler = this.handlers.get(fullName)
    if (!handler || !toolId || !actionId) {
      return policy.execute({
        toolId: toolId || name || 'unknown',
        actionId: actionId || 'unknown',
        taskId,
        params: rawParams,
        execute: () => {
          throw new Error('An unregistered tool cannot execute.')
        }
      })
    }

    let result: unknown
    return policy.execute({
      toolId,
      actionId,
      taskId,
      params: rawParams,
      approvalDetails: JSON.stringify(rawParams, null, 2).slice(0, 100_000),
      execute: async (validatedParams) => {
        const executeHandler = async (
          signal: AbortSignal,
          context: { jobId: string; taskId: string }
        ): Promise<unknown> => {
          const value = await handler.handler(validatedParams, signal, context)
          if (!handler.manifest.outputSchema) {
            throw new Error(`Tool action ${name} has no output schema.`)
          }
          result = handler.manifest.outputSchema.parse(value)
          return result
        }

        if (handler.manifest.persist === false) {
          const controller = new AbortController()
          const timeoutMs = handler.timeoutMs ?? 30_000
          let timeout: ReturnType<typeof setTimeout> | undefined
          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
              controller.abort()
              reject(new Error('The untracked tool action timed out.'))
            }, timeoutMs)
          })
          try {
            return await Promise.race([
              executeHandler(controller.signal, { jobId: randomUUID(), taskId }),
              timeoutPromise
            ])
          } finally {
            if (timeout) clearTimeout(timeout)
          }
        }

        return this.queue.run(
          { taskId, toolId, actionId, params: validatedParams },
          executeHandler,
          {
            maxAttempts: handler.retries ?? 1,
            timeoutMs: handler.timeoutMs ?? 30_000
          }
        )
      },
      ...(handler.undo
        ? {
            undo: async (validatedParams: unknown) => {
              await handler.undo?.(validatedParams, result)
            }
          }
        : {})
    })
  }

  listJobs(): ToolJob[] {
    return this.queue.list()
  }

  cancelJob(jobId: string): ToolJob {
    return this.queue.cancel(jobId)
  }

  resumePendingJobs(): void {
    this.queue.resumePending((job: StoredToolJob) => {
      const fullName = `${job.toolId}.${job.actionId}`
      const handler = this.handlers.get(fullName)
      const policy = this.policy
      if (!handler || !policy || !handler.manifest.outputSchema) return undefined

      let params: unknown
      try {
        params = handler.manifest.inputSchema.parse(JSON.parse(job.paramsJson))
      } catch {
        return undefined
      }

      return {
        options: {
          maxAttempts: handler.retries ?? job.maxAttempts,
          timeoutMs: handler.timeoutMs ?? job.timeoutMs
        },
        handler: async (signal, context) => {
          let result: unknown
          const output = await policy.execute({
            toolId: job.toolId,
            actionId: job.actionId,
            taskId: job.taskId,
            params,
            execute: async (validatedParams) => {
              const value = await handler.handler(validatedParams, signal, context)
              result = handler.manifest.outputSchema?.parse(value)
              return result
            },
            ...(handler.undo
              ? {
                  undo: async (validatedParams: unknown) => {
                    await handler.undo?.(validatedParams, result)
                  }
                }
              : {})
          })
          return output
        }
      }
    })
  }

  private assertSealed(): void {
    if (!this.sealed) throw new Error('Tool plugins are not initialized.')
  }
}
