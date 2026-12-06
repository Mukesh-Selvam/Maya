// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
        databaseBackups: {
          getInfo: vi.fn(async () => ({
            directoryPath: 'C:\\Users\\test\\AppData\\ORBIT\\backups',
            isSyncedFolder: false
          })),
          list: vi.fn(async () => []),
          create: vi.fn(async () => ({
            name: 'orbit-backup-2026-01-01T00-00-00-000Z-00000000-0000-4000-8000-000000000000.sqlite',
            sizeBytes: 1024,
            modifiedAt: '2026-01-01T00:00:00.000Z',
            retentionDate: '2026-01-31T00:00:00.000Z',
            retentionEligible: false,
            schemaVersion: 17
          })),
          delete: vi.fn(async () => false),
          restore: vi.fn(async () => null)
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
    expect(screen.getByText('Export preview')).toBeTruthy()
    expect(screen.getByText('Not included')).toBeTruthy()
    expect(screen.getByText(/must be entered again on each machine/)).toBeTruthy()
    expect(await screen.findByText(/No backups yet/)).toBeTruthy()
    expect(screen.getByText(/C:\\Users\\test\\AppData\\ORBIT\\backups/)).toBeTruthy()
  })

  it('shows backup location warnings and exposes backup actions to keyboard users', async () => {
    const createBackup = vi.fn(async () => ({
      name: 'orbit-backup-2026-01-01T00-00-00-000Z-00000000-0000-4000-8000-000000000000.sqlite',
      sizeBytes: 1024,
      modifiedAt: '2026-01-01T00:00:00.000Z',
      retentionDate: '2026-01-31T00:00:00.000Z',
      retentionEligible: false,
      schemaVersion: 17
    }))
    const databaseBackups = {
      getInfo: vi.fn(async () => ({
        directoryPath: 'C:\\Users\\test\\OneDrive\\ORBIT\\backups',
        isSyncedFolder: true
      })),
      list: vi.fn(async () => []),
      create: createBackup,
      delete: vi.fn(async () => false),
      restore: vi.fn(async () => null)
    }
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
        databaseBackups,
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
    expect(await screen.findByText(/This folder appears to be inside a synced folder/)).toBeTruthy()
    const createButton = await screen.findByRole('button', { name: 'Create backup' })
    expect(createButton.tabIndex).toBe(0)
    fireEvent.click(createButton)
    await waitFor(() => expect(createBackup).toHaveBeenCalledOnce())
    expect((await screen.findByRole('status')).textContent).toContain('Backup created:')
  })

  it('displays sanitized restore failures and reports canceled deletion confirmations', async () => {
    const backup = {
      name: 'orbit-backup-2026-01-01T00-00-00-000Z-00000000-0000-4000-8000-000000000000.sqlite',
      sizeBytes: 1024,
      modifiedAt: '2026-01-01T00:00:00.000Z',
      retentionDate: '2026-01-31T00:00:00.000Z',
      retentionEligible: false,
      schemaVersion: 17
    }
    const restore = vi.fn(async () => {
      throw new Error(
        `The restore of "${backup.name}" failed. ORBIT will restart using the previous database.`
      )
    })
    const databaseBackups = {
      getInfo: vi.fn(async () => ({
        directoryPath: 'C:\\Users\\test\\AppData\\ORBIT\\backups',
        isSyncedFolder: false
      })),
      list: vi.fn(async () => [backup]),
      create: vi.fn(),
      delete: vi.fn(async () => false),
      restore
    }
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
        databaseBackups,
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
    const restoreButton = await screen.findByRole('button', {
      name: `Restore backup ${backup.name}`
    })
    fireEvent.click(restoreButton)
    expect(await screen.findByText(/will restart using the previous database/)).toBeTruthy()
    expect(screen.queryByText(/orbit\.sqlite/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: `Delete backup ${backup.name}` }))
    expect((await screen.findByRole('status')).textContent).toContain('Backup deletion canceled.')
  })
})
