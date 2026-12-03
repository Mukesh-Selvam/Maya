import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it } from 'vitest'
import { isTrustedMainFrame } from '../src/main/policy/trusted-sender'

describe('isTrustedMainFrame', () => {
  it('accepts only the trusted window main frame at the app origin', () => {
    const mainFrame = { url: 'http://localhost:5173/settings' }
    const webContents = { mainFrame }
    const event = {
      sender: webContents as IpcMainInvokeEvent['sender'],
      senderFrame: mainFrame as IpcMainInvokeEvent['senderFrame']
    }

    expect(isTrustedMainFrame(event, webContents, 'http://localhost:5173/')).toBe(true)
    expect(isTrustedMainFrame(event, webContents, 'http://localhost:5174/')).toBe(false)
  })

  it('rejects other windows, iframes, and unexpected file URLs', () => {
    const mainFrame = { url: 'file:///orbit/index.html' }
    const webContents = { mainFrame }

    expect(
      isTrustedMainFrame(
        {
          sender: {} as IpcMainInvokeEvent['sender'],
          senderFrame: mainFrame as IpcMainInvokeEvent['senderFrame']
        },
        webContents,
        'file:///orbit/index.html'
      )
    ).toBe(false)
    expect(
      isTrustedMainFrame(
        {
          sender: webContents as IpcMainInvokeEvent['sender'],
          senderFrame: { url: mainFrame.url } as IpcMainInvokeEvent['senderFrame']
        },
        webContents,
        'file:///orbit/index.html'
      )
    ).toBe(false)
    expect(
      isTrustedMainFrame(
        {
          sender: webContents as IpcMainInvokeEvent['sender'],
          senderFrame: mainFrame as IpcMainInvokeEvent['senderFrame']
        },
        webContents,
        'file:///other/index.html'
      )
    ).toBe(false)
  })
})
