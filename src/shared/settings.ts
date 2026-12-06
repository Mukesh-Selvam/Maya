import { z } from 'zod'
import type { GatewayApi } from './gateway'
import type { PolicyApi } from './policy'
import type { ToolApi } from './tools'
import type { SystemApi } from './system'
import type { BrainApi } from './brain'
import type { CodeAgentApi } from './code-agent'
import type { VoiceApi } from './voice'
import type { ChatApi, ConversationApi } from './conversation'
import type { OrbitalStatusApi } from './orbital-status'
import type { ExternalLinkResult } from './external-link'
import type { DatabaseBackupApi } from './database-backups'

export const HOTKEY_ACCELERATORS = [
  'Alt+M',
  'Alt+Shift+M',
  'Alt+Shift+V',
  'F9',
  'F10',
  'F11',
  'F12',
  'Shift+F9',
  'Shift+F10',
  'Shift+F11',
  'Shift+F12'
] as const

const HotkeyAcceleratorSchema = z.enum(HOTKEY_ACCELERATORS)
const SettingsBaseSchema = z
  .object({
    startWithWindows: z.boolean(),
    killSwitchHotkey: HotkeyAcceleratorSchema.default('Alt+M'),
    muteHotkey: HotkeyAcceleratorSchema.default('Alt+Shift+M'),
    microphoneDeviceId: z.string().trim().min(1).max(2_048).nullable().default(null),
    rememberVoiceChatInMemory: z.boolean().default(false)
  })
  .strict()

export const SettingsSchema = SettingsBaseSchema.superRefine((settings, context) => {
  if (settings.killSwitchHotkey === settings.muteHotkey) {
    context.addIssue({
      code: 'custom',
      path: ['muteHotkey'],
      message: 'Mute and kill-switch hotkeys must be different.'
    })
  }
})

export type Settings = z.infer<typeof SettingsSchema>

export const PortableSettingsSchema = SettingsBaseSchema.omit({
  microphoneDeviceId: true,
  startWithWindows: true
})
  .strict()
  .superRefine((settings, context) => {
    if (settings.killSwitchHotkey === settings.muteHotkey) {
      context.addIssue({
        code: 'custom',
        path: ['muteHotkey'],
        message: 'Mute and kill-switch hotkeys must be different.'
      })
    }
  })
export type PortableSettings = z.infer<typeof PortableSettingsSchema>

export function toPortableSettings(settings: Settings): PortableSettings {
  return PortableSettingsSchema.parse({
    killSwitchHotkey: settings.killSwitchHotkey,
    muteHotkey: settings.muteHotkey,
    rememberVoiceChatInMemory: settings.rememberVoiceChatInMemory
  })
}

export const SettingsExportSchema = z
  .object({
    format: z.literal('orbit-settings'),
    version: z.literal(1),
    settings: PortableSettingsSchema
  })
  .strict()
export type SettingsExport = z.infer<typeof SettingsExportSchema>

export const AuditVerificationSchema = z
  .object({
    valid: z.boolean(),
    entries: z.number().int().nonnegative(),
    firstInvalidSequence: z.number().int().positive().nullable()
  })
  .strict()

export type AuditVerification = z.infer<typeof AuditVerificationSchema>

export interface OrbitApi {
  settings: {
    get(): Promise<Settings>
    save(settings: Settings): Promise<Settings>
    exportPortable(): Promise<boolean>
    importPortable(): Promise<Settings | null>
  }
  databaseBackups: DatabaseBackupApi
  audit: {
    verify(): Promise<AuditVerification>
  }
  policy: PolicyApi
  gateway: GatewayApi
  conversations: ConversationApi
  chat: ChatApi
  tools: ToolApi
  system: SystemApi
  brain: BrainApi
  codeAgent: CodeAgentApi
  voice: VoiceApi
  orbital: OrbitalStatusApi
  links: {
    openExternal(url: string, linkText: string): Promise<ExternalLinkResult>
  }
}
