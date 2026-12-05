// @vitest-environment happy-dom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Settings from '../src/renderer/src/components/Settings'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('chat history privacy settings', () => {
  it('states that chat history is local and unencrypted and voice retention is opt-in', async () => {
    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        settings: {
          get: vi.fn(async () => ({
            startWithWindows: false,
            killSwitchHotkey: 'Alt+M',
            muteHotkey: 'Alt+Shift+M',
            microphoneDeviceId: null,
            rememberVoiceChatInMemory: false
          })),
          save: vi.fn(async (value) => value)
        },
        policy: {
          getState: vi.fn(async () => ({ killSwitchEnabled: false, pendingApprovals: [] })),
          setKillSwitch: vi.fn(),
          requestDemoDelete: vi.fn(),
          respondToApproval: vi.fn(),
          onStateChanged: vi.fn(() => () => undefined)
        },
        voice: {
          getState: vi.fn(async () => ({ muted: true, status: 'muted', message: null })),
          listDevices: vi.fn(async () => []),
          setMuted: vi.fn(),
          stopInteraction: vi.fn(),
          stopEverything: vi.fn(),
          onStateChanged: vi.fn(() => () => undefined),
          onTranscript: vi.fn(() => () => undefined),
          onCaption: vi.fn(() => () => undefined)
        }
      }
    })

    render(<Settings />)
    const note = await screen.findByTestId('chat-history-storage-note')
    expect(note.textContent).toContain('stored locally on this device and is not encrypted')
    expect(note.textContent).toContain('only when')
    expect(
      screen.getByText(/Typed prompts are sent to the selected online provider after consent/)
    ).toBeTruthy()
    expect(
      screen.getByText(/Providers may log or train on prompts, including free tiers/)
    ).toBeTruthy()
    expect(screen.getByText(/Audio stays on this device/)).toBeTruthy()
  })
})
