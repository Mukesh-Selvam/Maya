export const CHAT_MARKDOWN_LIMITS = Object.freeze({
  messageChars: 100_000,
  lineChars: 16_384,
  blocks: 4_000,
  nestingDepth: 8
})

export type ChatInlineNode =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'link'; label: string; url: string }
  | { type: 'image'; alt: string; url: string }

export type ChatBlockNode =
  | { type: 'paragraph'; value: string }
  | { type: 'heading'; level: number; value: string }
  | { type: 'quote'; children: ChatBlockNode[] }
  | { type: 'list'; ordered: boolean; items: ChatBlockNode[][] }
  | { type: 'code'; language: string; value: string }

export interface ChatMarkdownResult {
  blocks: ChatBlockNode[]
  fallback: boolean
}

export interface ChatCodeToken {
  type: 'plain' | 'keyword' | 'string' | 'number' | 'comment'
  value: string
}

export function makeChatTextVisible(value: string): string {
  let result = ''
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (
      codePoint === 0x061c ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x2069) ||
      codePoint === 0xfeff
    ) {
      result += `\\u${codePoint.toString(16).padStart(4, '0')}`
    } else {
      result += character
    }
  }
  return result
}

interface ListMarker {
  indent: number
  ordered: boolean
  bodyStart: number
}

class ParseLimitError extends Error {}

function isBlank(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charCodeAt(index)
    if (character !== 32 && character !== 9 && character !== 13) return false
  }
  return true
}

function leadingSpaces(value: string): number {
  let count = 0
  while (value.charCodeAt(count) === 32) count += 1
  return count
}

function isAsciiLetter(character: number): boolean {
  return (character >= 65 && character <= 90) || (character >= 97 && character <= 122)
}

function isAsciiDigit(character: number): boolean {
  return character >= 48 && character <= 57
}

function readListMarker(value: string): ListMarker | null {
  const indent = leadingSpaces(value)
  let cursor = indent
  const first = value.charCodeAt(cursor)
  if (first === 45 || first === 42 || first === 43) {
    cursor += 1
    if (value.charCodeAt(cursor) !== 32) return null
    return { indent, ordered: false, bodyStart: cursor + 1 }
  }

  const digitStart = cursor
  while (isAsciiDigit(value.charCodeAt(cursor))) cursor += 1
  if (cursor === digitStart || cursor - digitStart > 9) return null
  const delimiter = value.charCodeAt(cursor)
  if ((delimiter !== 46 && delimiter !== 41) || value.charCodeAt(cursor + 1) !== 32) {
    return null
  }
  return { indent, ordered: true, bodyStart: cursor + 2 }
}

function headingLevel(value: string): number {
  let cursor = 0
  while (value.charCodeAt(cursor) === 35 && cursor < 6) cursor += 1
  return cursor > 0 && value.charCodeAt(cursor) === 32 ? cursor : 0
}

function quoteContent(value: string): string | null {
  const indent = leadingSpaces(value)
  if (indent > 3 || value.charCodeAt(indent) !== 62) return null
  let start = indent + 1
  if (value.charCodeAt(start) === 32) start += 1
  return value.slice(start)
}

function fenceLength(value: string): number {
  if (value.charCodeAt(0) !== 96) return 0
  let cursor = 0
  while (value.charCodeAt(cursor) === 96) cursor += 1
  return cursor >= 3 ? cursor : 0
}

function isFenceClose(value: string, minimumLength: number): boolean {
  const length = fenceLength(value)
  if (length < minimumLength) return false
  for (let cursor = length; cursor < value.length; cursor += 1) {
    const character = value.charCodeAt(cursor)
    if (character !== 32 && character !== 9 && character !== 13) return false
  }
  return true
}

function readLanguage(value: string): string {
  let start = 0
  while (value.charCodeAt(start) === 96) start += 1
  while (value.charCodeAt(start) === 32 || value.charCodeAt(start) === 9) start += 1
  let end = start
  while (end < value.length) {
    const character = value.charCodeAt(end)
    if (
      isAsciiLetter(character) ||
      isAsciiDigit(character) ||
      character === 43 ||
      character === 45 ||
      character === 95
    ) {
      end += 1
    } else {
      break
    }
  }
  if (end < value.length) return 'text'
  return value.slice(start, end).toLowerCase() || 'text'
}

function splitLines(value: string): string[] {
  const lines: string[] = []
  let start = 0
  while (start < value.length) {
    const newline = value.indexOf('\n', start)
    const end = newline === -1 ? value.length : newline
    const lineEnd = end > start && value.charCodeAt(end - 1) === 13 ? end - 1 : end
    const line = value.slice(start, lineEnd)
    if (line.length > CHAT_MARKDOWN_LIMITS.lineChars) throw new ParseLimitError()
    lines.push(line)
    start = newline === -1 ? value.length : newline + 1
  }
  if (value.length === 0 || value.charCodeAt(value.length - 1) === 10) lines.push('')
  return lines
}

function addBlock<T extends ChatBlockNode>(
  blocks: ChatBlockNode[],
  block: T,
  count: { value: number }
): void {
  count.value += 1
  if (count.value > CHAT_MARKDOWN_LIMITS.blocks) throw new ParseLimitError()
  blocks.push(block)
}

function addListItem(
  items: ChatBlockNode[][],
  lines: string[],
  depth: number,
  count: { value: number }
): void {
  count.value += 1
  if (count.value > CHAT_MARKDOWN_LIMITS.blocks) throw new ParseLimitError()
  items.push(parseBlocks(lines, depth, count))
}

function parseBlocks(lines: string[], depth: number, count: { value: number }): ChatBlockNode[] {
  if (depth > CHAT_MARKDOWN_LIMITS.nestingDepth) throw new ParseLimitError()
  const blocks: ChatBlockNode[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (isBlank(line)) {
      index += 1
      continue
    }

    const fence = fenceLength(line)
    if (fence > 0) {
      const codeLines: string[] = []
      index += 1
      while (index < lines.length && !isFenceClose(lines[index] ?? '', fence)) {
        codeLines.push(lines[index] ?? '')
        index += 1
      }
      if (index < lines.length) index += 1
      addBlock(
        blocks,
        { type: 'code', language: readLanguage(line), value: codeLines.join('\n') },
        count
      )
      continue
    }

    const quote = quoteContent(line)
    if (quote !== null) {
      const quotedLines: string[] = []
      while (index < lines.length) {
        const content = quoteContent(lines[index] ?? '')
        if (content === null) break
        quotedLines.push(content)
        index += 1
      }
      addBlock(
        blocks,
        { type: 'quote', children: parseBlocks(quotedLines, depth + 1, count) },
        count
      )
      continue
    }

    const marker = readListMarker(line)
    if (marker) {
      const items: ChatBlockNode[][] = []
      let itemLines: string[] = []
      let listIndex = index
      while (listIndex < lines.length) {
        const candidate = lines[listIndex] ?? ''
        const candidateMarker = readListMarker(candidate)
        if (
          candidateMarker &&
          candidateMarker.indent === marker.indent &&
          candidateMarker.ordered === marker.ordered
        ) {
          if (itemLines.length > 0) {
            addListItem(items, itemLines, depth + 1, count)
            itemLines = []
          }
          itemLines.push(candidate.slice(candidateMarker.bodyStart))
          listIndex += 1
          continue
        }

        if (isBlank(candidate)) {
          const next = lines[listIndex + 1] ?? ''
          const nextMarker = readListMarker(next)
          if (
            (nextMarker &&
              nextMarker.indent === marker.indent &&
              nextMarker.ordered === marker.ordered) ||
            leadingSpaces(next) > marker.indent
          ) {
            itemLines.push('')
            listIndex += 1
            continue
          }
          break
        }

        if (leadingSpaces(candidate) > marker.indent) {
          const remove = Math.min(candidate.length, marker.indent + 2)
          itemLines.push(candidate.slice(remove))
          listIndex += 1
          continue
        }
        break
      }
      if (itemLines.length > 0) addListItem(items, itemLines, depth + 1, count)
      if (items.length === 0) throw new ParseLimitError()
      addBlock(blocks, { type: 'list', ordered: marker.ordered, items }, count)
      index = listIndex
      continue
    }

    const level = headingLevel(line)
    if (level > 0) {
      addBlock(blocks, { type: 'heading', level, value: line.slice(level + 1) }, count)
      index += 1
      continue
    }

    const paragraphLines = [line]
    index += 1
    while (index < lines.length) {
      const next = lines[index] ?? ''
      if (
        isBlank(next) ||
        fenceLength(next) > 0 ||
        quoteContent(next) !== null ||
        readListMarker(next) !== null ||
        headingLevel(next) > 0
      ) {
        break
      }
      paragraphLines.push(next)
      index += 1
    }
    addBlock(blocks, { type: 'paragraph', value: paragraphLines.join('\n') }, count)
  }

  return blocks
}

export function parseChatMarkdown(value: string): ChatMarkdownResult {
  if (value.length > CHAT_MARKDOWN_LIMITS.messageChars) {
    return { blocks: [], fallback: true }
  }

  try {
    const blocks = parseBlocks(splitLines(value), 0, { value: 0 })
    return { blocks, fallback: false }
  } catch (error) {
    if (error instanceof ParseLimitError) return { blocks: [], fallback: true }
    throw error
  }
}

function appendInlineText(nodes: ChatInlineNode[], type: 'text' | 'code', value: string): void {
  const last = nodes[nodes.length - 1]
  if (last?.type === type) last.value += value
  else nodes.push({ type, value })
}

export function parseChatInline(value: string): ChatInlineNode[] {
  const nodes: ChatInlineNode[] = []
  let mode: 'text' | 'code' | 'label' | 'open-paren' | 'destination' = 'text'
  let buffer: string[] = []
  let candidate: string[] = []
  let label: string[] = []
  let destination: string[] = []
  let image = false

  const flushText = (): void => {
    if (buffer.length === 0) return
    appendInlineText(nodes, 'text', buffer.join(''))
    buffer = []
  }

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? ''

    if (mode === 'code') {
      if (character === '`') {
        nodes.push({ type: 'code', value: buffer.join('') })
        buffer = []
        mode = 'text'
      } else {
        buffer.push(character)
      }
      continue
    }

    if (mode === 'label') {
      if (character === ']') {
        candidate.push(character)
        mode = 'open-paren'
      } else {
        candidate.push(character)
        label.push(character)
      }
      continue
    }

    if (mode === 'open-paren') {
      if (character === '(') {
        candidate.push(character)
        mode = 'destination'
      } else {
        buffer.push(candidate.join(''))
        candidate = []
        label = []
        mode = 'text'
        index -= 1
      }
      continue
    }

    if (mode === 'destination') {
      if (character === ')') {
        candidate.push(character)
        flushText()
        if (image) {
          nodes.push({ type: 'image', alt: label.join(''), url: destination.join('') })
        } else {
          nodes.push({ type: 'link', label: label.join(''), url: destination.join('') })
        }
        candidate = []
        label = []
        destination = []
        image = false
        mode = 'text'
      } else {
        candidate.push(character)
        destination.push(character)
      }
      continue
    }

    if (character === '`') {
      flushText()
      mode = 'code'
      buffer = []
      continue
    }

    if (character === '!' && value[index + 1] === '[') {
      flushText()
      image = true
      candidate = ['!', '[']
      label = []
      index += 1
      mode = 'label'
      continue
    }

    if (character === '[') {
      flushText()
      image = false
      candidate = ['[']
      label = []
      mode = 'label'
      continue
    }

    buffer.push(character)
  }

  if (mode === 'code') {
    appendInlineText(nodes, 'text', `\`${buffer.join('')}`)
  } else if (mode === 'label' || mode === 'open-paren' || mode === 'destination') {
    appendInlineText(nodes, 'text', [...candidate].join(''))
  } else {
    flushText()
  }

  return nodes
}

const JAVASCRIPT_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'class',
  'const',
  'continue',
  'else',
  'export',
  'extends',
  'false',
  'for',
  'from',
  'function',
  'if',
  'import',
  'let',
  'new',
  'null',
  'return',
  'throw',
  'true',
  'try',
  'type',
  'undefined',
  'var',
  'while'
])

function isIdentifierStart(character: number): boolean {
  return isAsciiLetter(character) || character === 95 || character === 36
}

function isIdentifierPart(character: number): boolean {
  return isIdentifierStart(character) || isAsciiDigit(character)
}

function isSupportedLanguage(language: string): boolean {
  return (
    language === 'js' ||
    language === 'javascript' ||
    language === 'ts' ||
    language === 'typescript' ||
    language === 'json' ||
    language === 'py' ||
    language === 'python' ||
    language === 'sh' ||
    language === 'bash' ||
    language === 'shell'
  )
}

function appendCodeToken(
  tokens: ChatCodeToken[],
  type: ChatCodeToken['type'],
  value: string
): void {
  const last = tokens[tokens.length - 1]
  if (last?.type === type) last.value += value
  else tokens.push({ type, value })
}

export function tokenizeChatCode(value: string, language: string): ChatCodeToken[] {
  const normalizedLanguage = language.toLowerCase()
  if (!isSupportedLanguage(normalizedLanguage)) return [{ type: 'plain', value }]

  const tokens: ChatCodeToken[] = []
  let index = 0
  while (index < value.length) {
    const start = index
    const character = value.charCodeAt(index)

    if (
      character === 34 ||
      character === 39 ||
      (character === 96 &&
        normalizedLanguage !== 'json' &&
        normalizedLanguage !== 'python' &&
        normalizedLanguage !== 'py')
    ) {
      const quote = character
      index += 1
      let escaped = false
      while (index < value.length) {
        const current = value.charCodeAt(index)
        index += 1
        if (escaped) escaped = false
        else if (current === 92) escaped = true
        else if (current === quote) break
      }
      appendCodeToken(tokens, 'string', value.slice(start, index))
      continue
    }

    const isShellOrPython =
      normalizedLanguage === 'sh' ||
      normalizedLanguage === 'bash' ||
      normalizedLanguage === 'shell' ||
      normalizedLanguage === 'py' ||
      normalizedLanguage === 'python'
    if (
      (isShellOrPython && character === 35) ||
      (!isShellOrPython && character === 47 && value.charCodeAt(index + 1) === 47)
    ) {
      index += isShellOrPython ? 1 : 2
      while (index < value.length && value.charCodeAt(index) !== 10) index += 1
      appendCodeToken(tokens, 'comment', value.slice(start, index))
      continue
    }

    if (!isShellOrPython && character === 47 && value.charCodeAt(index + 1) === 42) {
      index += 2
      while (
        index < value.length &&
        !(value.charCodeAt(index) === 42 && value.charCodeAt(index + 1) === 47)
      ) {
        index += 1
      }
      if (index < value.length) index += 2
      appendCodeToken(tokens, 'comment', value.slice(start, index))
      continue
    }

    if (isAsciiDigit(character)) {
      index += 1
      while (
        isAsciiDigit(value.charCodeAt(index)) ||
        (value.charCodeAt(index) === 46 && isAsciiDigit(value.charCodeAt(index + 1)))
      ) {
        index += 1
      }
      appendCodeToken(tokens, 'number', value.slice(start, index))
      continue
    }

    if (isIdentifierStart(character)) {
      index += 1
      while (isIdentifierPart(value.charCodeAt(index))) index += 1
      const identifier = value.slice(start, index)
      const isKeyword =
        normalizedLanguage === 'json'
          ? identifier === 'true' || identifier === 'false' || identifier === 'null'
          : JAVASCRIPT_KEYWORDS.has(identifier) ||
            ((normalizedLanguage === 'py' || normalizedLanguage === 'python') &&
              [
                'and',
                'def',
                'elif',
                'for',
                'in',
                'is',
                'not',
                'or',
                'pass',
                'print',
                'class'
              ].includes(identifier))
      appendCodeToken(tokens, isKeyword ? 'keyword' : 'plain', identifier)
      continue
    }

    index += 1
    appendCodeToken(tokens, 'plain', value.slice(start, index))
  }

  return tokens
}
