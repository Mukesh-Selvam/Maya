import type { IpcMainInvokeEvent } from 'electron'

interface TrustedWebContents {
  mainFrame: object
}

export function isTrustedMainFrame(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  webContents: TrustedWebContents,
  appUrl: string
): boolean {
  const senderFrame = event.senderFrame
  if (!senderFrame || event.sender !== webContents || senderFrame !== webContents.mainFrame)
    return false

  try {
    const senderUrl = new URL(senderFrame.url)
    const trustedUrl = new URL(appUrl)
    if (senderUrl.protocol === 'file:' || trustedUrl.protocol === 'file:') {
      return senderUrl.href === trustedUrl.href
    }
    return senderUrl.protocol === trustedUrl.protocol && senderUrl.origin === trustedUrl.origin
  } catch {
    return false
  }
}
