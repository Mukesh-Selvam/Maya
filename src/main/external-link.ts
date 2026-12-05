import { ExternalLinkRequestSchema, type ExternalLinkResult } from '../shared/external-link'

export interface ExternalLinkTarget {
  href: string
  host: string
  protocol: 'http:' | 'https:'
  visibleText: string
  textDiffers: boolean
}

function makeConfirmationTextVisible(value: string): string {
  let result = ''
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    const isControl =
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x061c ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x2069) ||
      codePoint === 0xfeff
    const visibleCharacter = isControl ? `\\u${codePoint.toString(16).padStart(4, '0')}` : character
    if (result.length + visibleCharacter.length > 512) return `${result}...`
    result += visibleCharacter
  }
  return result
}

export function validateExternalLinkTarget(rawInput: unknown): ExternalLinkTarget {
  const { url: rawUrl, linkText } = ExternalLinkRequestSchema.parse(rawInput)
  for (let index = 0; index < rawUrl.length; index += 1) {
    const character = rawUrl.charCodeAt(index)
    if (character <= 32 || character === 127) {
      throw new TypeError('The link contains whitespace or control characters.')
    }
  }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new TypeError('The link is not a valid absolute URL.')
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('Only HTTP and HTTPS links can be opened.')
  }
  if (!url.hostname || url.username.length > 0 || url.password.length > 0) {
    throw new TypeError('Links with no host or embedded credentials cannot be opened.')
  }
  if (url.href.length > 2048) {
    throw new TypeError('The normalized link is too long to open.')
  }
  const protocol: 'http:' | 'https:' = url.protocol === 'https:' ? 'https:' : 'http:'

  return {
    href: url.href,
    host: url.hostname,
    protocol,
    visibleText: makeConfirmationTextVisible(linkText),
    textDiffers: linkText !== rawUrl
  }
}

export function getExternalLinkConfirmationDetails(target: ExternalLinkTarget): string {
  const securityNote =
    target.protocol === 'http:'
      ? 'Warning: This link uses unencrypted HTTP. The destination may be able to observe or alter traffic.'
      : 'ORBIT will open this URL in your default browser.'
  const textWarning = target.textDiffers
    ? `Warning: The visible link text differs from its destination URL.\nVisible text: ${target.visibleText}`
    : ''
  return [
    securityNote,
    ...(textWarning ? [textWarning] : []),
    `Full URL:\n${target.href}\nHost: ${target.host}`
  ].join('\n\n')
}

export async function confirmAndOpenExternalLink(
  rawInput: unknown,
  confirm: (target: ExternalLinkTarget) => Promise<boolean>,
  open: (href: string) => Promise<void>
): Promise<ExternalLinkResult> {
  const target = validateExternalLinkTarget(rawInput)
  if (!(await confirm(target))) return 'cancelled'
  await open(target.href)
  return 'opened'
}
