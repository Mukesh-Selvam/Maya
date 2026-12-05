import { describe, expect, it, vi } from 'vitest'
import {
  confirmAndOpenExternalLink,
  getExternalLinkConfirmationDetails,
  validateExternalLinkTarget
} from '../src/main/external-link'

describe('external link confirmation', () => {
  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///C:/Windows/win.ini',
    'vbscript:msgbox(1)',
    'custom:open',
    'https://user:password@example.test/',
    `https://example.test/${'x'.repeat(2048)}`,
    'https://example.test/with space',
    'https://example.test/line\nbreak',
    'https://example.test/control\u0001char'
  ])('rejects unsafe URL %s before confirmation or browser open', async (url) => {
    const showDialog = vi.fn(async () => true)
    const shellOpenExternal = vi.fn(async () => undefined)

    await expect(
      confirmAndOpenExternalLink({ url, linkText: 'Open link' }, showDialog, shellOpenExternal)
    ).rejects.toThrow()
    expect(showDialog).not.toHaveBeenCalled()
    expect(shellOpenExternal).not.toHaveBeenCalled()
  })

  it('normalizes an IDN lookalike to punycode and flags mismatched visible text in the dialog', async () => {
    const rawUrl = 'https://раypal.example/login'
    const linkText = 'paypal.example/login'
    const target = validateExternalLinkTarget({ url: rawUrl, linkText })
    expect(target.host.startsWith('xn--')).toBe(true)
    expect(target.href).toContain(target.host)
    expect(target.href).not.toContain('раypal')

    let dialogDetails = ''
    const showDialog = vi.fn(async (confirmedTarget: typeof target) => {
      dialogDetails = getExternalLinkConfirmationDetails(confirmedTarget)
      return false
    })
    const shellOpenExternal = vi.fn(async () => undefined)
    await expect(
      confirmAndOpenExternalLink({ url: rawUrl, linkText }, showDialog, shellOpenExternal)
    ).resolves.toBe('cancelled')
    expect(showDialog).toHaveBeenCalledWith(target)
    expect(dialogDetails).toContain(
      'Warning: The visible link text differs from its destination URL.'
    )
    expect(dialogDetails).toContain(`Visible text: ${linkText}`)
    expect(dialogDetails).toContain(`Full URL:\n${target.href}`)
    expect(shellOpenExternal).not.toHaveBeenCalled()
  })

  it('normalizes internationalized hosts and allows only HTTP(S)', () => {
    expect(
      validateExternalLinkTarget({ url: 'https://münich.example/path', linkText: 'münich' })
    ).toMatchObject({
      host: 'xn--mnich-kva.example',
      protocol: 'https:',
      href: 'https://xn--mnich-kva.example/path'
    })
    expect(
      validateExternalLinkTarget({ url: 'http://example.test/', linkText: 'example' }).protocol
    ).toBe('http:')
  })

  it('never calls the shell opener when the main-process dialog is cancelled', async () => {
    const showDialog = vi.fn(async () => false)
    const shellOpenExternal = vi.fn(async () => undefined)
    await expect(
      confirmAndOpenExternalLink(
        { url: 'https://example.test/path', linkText: 'example' },
        showDialog,
        shellOpenExternal
      )
    ).resolves.toBe('cancelled')
    expect(showDialog).toHaveBeenCalledWith({
      href: 'https://example.test/path',
      host: 'example.test',
      protocol: 'https:',
      visibleText: 'example',
      textDiffers: true
    })
    expect(shellOpenExternal).not.toHaveBeenCalled()
  })

  it('does not open until the main-process confirmation result is received', async () => {
    let resolveDialog: ((approved: boolean) => void) | undefined
    const dialogResult = new Promise<boolean>((resolve) => {
      resolveDialog = resolve
    })
    const shellOpenExternal = vi.fn(async () => undefined)
    const opening = confirmAndOpenExternalLink(
      { url: 'https://example.test/path', linkText: 'https://example.test/path' },
      () => dialogResult,
      shellOpenExternal
    )

    await Promise.resolve()
    expect(shellOpenExternal).not.toHaveBeenCalled()
    resolveDialog?.(true)
    await expect(opening).resolves.toBe('opened')
    expect(shellOpenExternal).toHaveBeenCalledWith('https://example.test/path')
  })

  it('opens the normalized HTTPS URL only after approval', async () => {
    const open = vi.fn(async () => undefined)
    await expect(
      confirmAndOpenExternalLink(
        { url: 'https://münich.example/path', linkText: 'Münich' },
        async () => true,
        open
      )
    ).resolves.toBe('opened')
    expect(open).toHaveBeenCalledWith('https://xn--mnich-kva.example/path')
  })

  it('passes the complete HTTP URL and insecure protocol to the confirmation step', async () => {
    const confirm = vi.fn(async () => false)
    const target = validateExternalLinkTarget({
      url: 'http://example.test/path?q=1',
      linkText: 'open'
    })
    await confirmAndOpenExternalLink(
      { url: 'http://example.test/path?q=1', linkText: 'open' },
      confirm,
      vi.fn()
    )
    expect(confirm).toHaveBeenCalledWith({
      href: 'http://example.test/path?q=1',
      host: 'example.test',
      protocol: 'http:',
      visibleText: 'open',
      textDiffers: true
    })
    expect(getExternalLinkConfirmationDetails(target)).toContain('unencrypted HTTP')
  })

  it('propagates browser-open failures instead of reporting success', async () => {
    await expect(
      confirmAndOpenExternalLink(
        { url: 'https://example.test', linkText: 'example.test' },
        async () => true,
        async () => {
          throw new Error('browser unavailable')
        }
      )
    ).rejects.toThrow('browser unavailable')
  })
})
