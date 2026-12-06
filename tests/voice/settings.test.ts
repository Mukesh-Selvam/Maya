import { describe, expect, it } from 'vitest'
import {
  PortableSettingsSchema,
  SettingsExportSchema,
  SettingsSchema,
  toPortableSettings
} from '../../src/shared/settings'

describe('voice settings safety', () => {
  it('defaults legacy settings to separate safe hotkeys and Windows default input', () => {
    expect(SettingsSchema.parse({ startWithWindows: false })).toEqual({
      startWithWindows: false,
      killSwitchHotkey: 'Alt+M',
      muteHotkey: 'Alt+Shift+M',
      microphoneDeviceId: null,
      rememberVoiceChatInMemory: false
    })
  })

  it('rejects duplicate hotkeys, Ctrl+Alt/AltGr combinations, and unknown authority fields', () => {
    const base = {
      startWithWindows: false,
      killSwitchHotkey: 'Alt+M',
      muteHotkey: 'Alt+Shift+M',
      microphoneDeviceId: null,
      rememberVoiceChatInMemory: false
    }
    expect(() => SettingsSchema.parse({ ...base, muteHotkey: 'Alt+M' })).toThrow(
      'hotkeys must be different'
    )
    expect(() => SettingsSchema.parse({ ...base, killSwitchHotkey: 'Control+Alt+M' })).toThrow()
    expect(() => SettingsSchema.parse({ ...base, tier: 3, approved: true })).toThrow()
  })

  it('exports portable preferences without keys or machine-specific microphone selection', () => {
    const portableSettings = {
      killSwitchHotkey: 'Alt+M',
      muteHotkey: 'Alt+Shift+M',
      rememberVoiceChatInMemory: false
    }
    const transfer = SettingsExportSchema.parse({
      format: 'orbit-settings',
      version: 1,
      settings: portableSettings
    })

    expect(transfer.settings).toEqual(portableSettings)
    expect(() =>
      SettingsExportSchema.parse({
        ...transfer,
        apiKeys: ['test-placeholder']
      })
    ).toThrow()
    expect(() =>
      PortableSettingsSchema.parse({
        ...portableSettings,
        startWithWindows: false
      })
    ).toThrow()
    expect(() =>
      PortableSettingsSchema.parse({
        ...portableSettings,
        microphoneDeviceId: 'machine-specific-device'
      })
    ).toThrow()
  })

  it('projects only portable preferences and rejects key-shaped export values', () => {
    const portable = toPortableSettings(
      SettingsSchema.parse({
        startWithWindows: true,
        microphoneDeviceId: 'machine-local-device',
        killSwitchHotkey: 'Alt+M',
        muteHotkey: 'Alt+Shift+M',
        rememberVoiceChatInMemory: true
      })
    )
    const serialized = JSON.stringify(
      SettingsExportSchema.parse({
        format: 'orbit-settings',
        version: 1,
        settings: portable
      })
    )

    expect(serialized).not.toContain('machine-local-device')
    expect(serialized).not.toContain('startWithWindows')
    expect(serialized).not.toMatch(/api.?key|token|secret/i)
    expect(() =>
      SettingsExportSchema.parse({
        format: 'orbit-settings',
        version: 1,
        settings: { ...portable, apiToken: 'must-not-export' }
      })
    ).toThrow()
  })
})
