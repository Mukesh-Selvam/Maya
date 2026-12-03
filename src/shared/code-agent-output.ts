const BIDI_AND_ZERO_WIDTH = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

type EscapeState = 'text' | 'escape' | 'csi' | 'osc' | 'osc-escape' | 'string' | 'string-escape'

export class TerminalOutputSanitizer {
  private state: EscapeState = 'text'

  push(input: string): string {
    let output = ''
    for (const character of input) {
      const code = character.codePointAt(0) ?? 0
      if (this.state === 'text') {
        if (code === 0x1b) {
          this.state = 'escape'
        } else if (code === 0x9b) {
          this.state = 'csi'
        } else if (code === 0x9d) {
          this.state = 'osc'
        } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
          this.state = 'string'
        } else if (
          code === 0x0a ||
          code === 0x09 ||
          (code >= 0x20 && (code < 0x7f || code > 0x9f))
        ) {
          output += character
        }
        continue
      }

      if (this.state === 'escape') {
        if (character === '[') this.state = 'csi'
        else if (character === ']') this.state = 'osc'
        else if ('PX^_'.includes(character)) this.state = 'string'
        else this.state = 'text'
        continue
      }

      if (this.state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) this.state = 'text'
        continue
      }

      if (this.state === 'osc') {
        if (code === 0x07) this.state = 'text'
        else if (code === 0x1b) this.state = 'osc-escape'
        continue
      }

      if (this.state === 'osc-escape') {
        this.state = character === '\\' ? 'text' : character === '\u001b' ? 'osc-escape' : 'osc'
        continue
      }

      if (this.state === 'string') {
        if (code === 0x1b) this.state = 'string-escape'
        else if (code === 0x9c) this.state = 'text'
        continue
      }

      if (this.state === 'string-escape') {
        this.state =
          character === '\\' ? 'text' : character === '\u001b' ? 'string-escape' : 'string'
      }
    }

    const withoutBidi = output.replace(BIDI_AND_ZERO_WIDTH, '')
    const safeCharacters: string[] = []
    for (const character of withoutBidi) {
      const code = character.codePointAt(0) ?? 0
      if (code === 0x0a || code === 0x09 || (code >= 0x20 && (code < 0x7f || code > 0x9f))) {
        safeCharacters.push(character)
      }
    }
    return safeCharacters.join('')
  }
}

export function sanitizeCodeAgentText(text: string): string {
  return new TerminalOutputSanitizer().push(text)
}

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
    replacement: '[REDACTED PRIVATE KEY]'
  },
  { pattern: /\b(?:sk|rk)-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED KEY]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED KEY]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[REDACTED KEY]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED KEY]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: '[REDACTED KEY]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED TOKEN]'
  },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: 'Bearer [REDACTED TOKEN]' },
  {
    pattern:
      /\b((?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\s*[:=]\s*["']?)[^\s,;"']+/gi,
    replacement: '$1[REDACTED]'
  }
]

export function redactCodeAgentSecrets(text: string): string {
  return SECRET_PATTERNS.reduce(
    (result, { pattern, replacement }) => result.replace(pattern, replacement),
    text
  )
}
