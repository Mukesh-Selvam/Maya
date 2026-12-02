import type { ZodType } from 'zod'
import { PolicyTierSchema, type PolicyTier } from '../../shared/policy'

export type ToolPermission =
  | 'files.read'
  | 'processes.read'
  | 'scheduler.read'
  | 'scheduler.write'
  | 'system.observe'
  | 'system.control'
  | 'system.close'
  | 'system.configuration'

export interface ToolActionManifest {
  id: string
  name: string
  description: string
  tier: PolicyTier
  inputSchema: ZodType
  outputSchema?: ZodType
  permission?: ToolPermission
  localOnly?: boolean
  audit?: boolean
  persist?: boolean
}

export interface ToolManifest {
  id: string
  actions: readonly ToolActionManifest[]
}

export interface ToolManifestProvider {
  resolve(toolId: string, actionId: string): ToolActionManifest | undefined
}

export class ToolManifestRegistry implements ToolManifestProvider {
  private readonly actions = new Map<string, ToolActionManifest>()
  private sealed = false

  register(manifest: ToolManifest): void {
    if (this.sealed) throw new Error('Tool manifests are sealed after startup registration.')
    if (!manifest.id.trim()) throw new Error('Tool manifest IDs must not be empty.')

    for (const action of manifest.actions) {
      if (!action.id.trim()) throw new Error('Tool action IDs must not be empty.')
      if (!PolicyTierSchema.safeParse(action.tier).success) {
        throw new Error(`Tool action "${manifest.id}.${action.id}" has an invalid tier.`)
      }

      const key = this.actionKey(manifest.id, action.id)
      if (this.actions.has(key)) {
        throw new Error(`Tool action "${manifest.id}.${action.id}" is already registered.`)
      }
      this.actions.set(key, Object.freeze({ ...action }))
    }
  }

  seal(): void {
    this.sealed = true
  }

  resolve(toolId: string, actionId: string): ToolActionManifest | undefined {
    return this.actions.get(this.actionKey(toolId, actionId))
  }

  private actionKey(toolId: string, actionId: string): string {
    return `${toolId.length}:${toolId}${actionId}`
  }
}
