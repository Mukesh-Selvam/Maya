import { describe, expect, it } from 'vitest'
import { SettingsSchema } from '../../src/shared/settings'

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
})
