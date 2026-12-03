import { z } from 'zod'
import type { GatewayApi } from './gateway'
import type { PolicyApi } from './policy'
import type { ToolApi } from './tools'
import type { SystemApi } from './system'
import type { BrainApi } from './brain'
import type { CodeAgentApi } from './code-agent'

export const SettingsSchema = z
  .object({
    startWithWindows: z.boolean()
  })
  .strict()

export type Settings = z.infer<typeof SettingsSchema>

export const AuditVerificationSchema = z
  .object({
    valid: z.boolean(),
    entries: z.number().int().nonnegative(),
    firstInvalidSequence: z.number().int().positive().nullable()
  })
  .strict()

export type AuditVerification = z.infer<typeof AuditVerificationSchema>

export interface MayaApi {
  settings: {
    get(): Promise<Settings>
    save(settings: Settings): Promise<Settings>
  }
  audit: {
    verify(): Promise<AuditVerification>
  }
  policy: PolicyApi
  gateway: GatewayApi
  tools: ToolApi
  system: SystemApi
  brain: BrainApi
  codeAgent: CodeAgentApi
}
