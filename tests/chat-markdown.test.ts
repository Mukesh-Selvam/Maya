import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CHAT_MARKDOWN_LIMITS,
  parseChatInline,
  parseChatMarkdown,
  tokenizeChatCode
} from '../src/renderer/src/components/chat-markdown'

describe('chat markdown parser', () => {
  it('parses headings, nested lists, quotes, inline code and fenced code', () => {
    const result = parseChatMarkdown(
      '# Heading\n\n- outer\n  - inner\n    > quoted `value`\n\n```ts\nconst answer = 42\n```'
    )

    expect(result.fallback).toBe(false)
    expect(result.blocks.map(({ type }) => type)).toEqual(['heading', 'list', 'code'])
    const list = result.blocks[1]
    expect(list?.type).toBe('list')
    if (list?.type !== 'list') throw new Error('Expected a list')
    expect(list.items[0]?.[0]?.type).toBe('paragraph')
    expect(list.items[0]?.[1]?.type).toBe('list')
    expect(result.blocks[2]).toMatchObject({
      type: 'code',
      language: 'ts',
      value: 'const answer = 42'
    })
  })

  it('accepts the nesting boundary and falls back beyond it', () => {
    const atLimit = `${'> '.repeat(CHAT_MARKDOWN_LIMITS.nestingDepth)}deep`
    const beyondLimit = `${'> '.repeat(CHAT_MARKDOWN_LIMITS.nestingDepth + 1)}deep`
    expect(parseChatMarkdown(atLimit).fallback).toBe(false)
    expect(parseChatMarkdown(beyondLimit).fallback).toBe(true)

    const listAtLimit = Array.from(
      { length: CHAT_MARKDOWN_LIMITS.nestingDepth },
      (_, depth) => `${'  '.repeat(depth)}- level ${depth}`
    ).join('\n')
    const listBeyondLimit = `${listAtLimit}\n${'  '.repeat(CHAT_MARKDOWN_LIMITS.nestingDepth)}- too deep`
    expect(parseChatMarkdown(listAtLimit).fallback).toBe(false)
    expect(parseChatMarkdown(listBeyondLimit).fallback).toBe(true)
  })

  it('keeps malformed and unclosed fences as safe text/code content', () => {
    expect(parseChatMarkdown('``\nnot a fence').blocks[0]).toMatchObject({
      type: 'paragraph',
      value: '``\nnot a fence'
    })
    expect(parseChatMarkdown('```js\n<script>alert(1)</script>').blocks[0]).toMatchObject({
      type: 'code',
      language: 'js',
      value: '<script>alert(1)</script>'
    })
  })

  it('does not interpret HTML or fetch image destinations', () => {
    const result = parseChatInline('<script>x</script> ![photo](https://img.example/p.png)')
    expect(result).toEqual([
      { type: 'text', value: '<script>x</script> ' },
      { type: 'image', alt: 'photo', url: 'https://img.example/p.png' }
    ])
  })

  it('retains hostile, malformed, bidi and zero-width strings without executing them', () => {
    const input =
      '[click](javascript:alert(1)) [broken](https://example.test \u202e\u200b <img src=x>'
    const inline = parseChatInline(input)
    expect(inline.some((node) => node.type === 'link' && node.url.startsWith('javascript:'))).toBe(
      true
    )
    expect(parseChatMarkdown(input).fallback).toBe(false)
  })

  it('falls back for oversized messages, lines, and block collections', () => {
    expect(parseChatMarkdown('x'.repeat(CHAT_MARKDOWN_LIMITS.messageChars + 1)).fallback).toBe(true)
    expect(parseChatMarkdown('x'.repeat(CHAT_MARKDOWN_LIMITS.lineChars + 1)).fallback).toBe(true)
    expect(parseChatMarkdown('x\n\n'.repeat(CHAT_MARKDOWN_LIMITS.blocks + 1)).fallback).toBe(true)
    expect(parseChatMarkdown('- \n'.repeat(CHAT_MARKDOWN_LIMITS.blocks + 1)).fallback).toBe(true)
  })

  it('tokenizes code without changing its raw contents', () => {
    const code = 'const answer = 42 // sample'
    const tokens = tokenizeChatCode(code, 'typescript')
    expect(tokens.map(({ value }) => value).join('')).toBe(code)
    expect(tokens.some(({ type, value }) => type === 'keyword' && value === 'const')).toBe(true)
    expect(tokens.some(({ type, value }) => type === 'number' && value === '42')).toBe(true)
    expect(tokens.some(({ type, value }) => type === 'comment' && value.includes('sample'))).toBe(
      true
    )
  })

  it('handles randomized and adversarial input without throwing', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2_000 }), (input) => {
        expect(() => parseChatMarkdown(input)).not.toThrow()
      }),
      { numRuns: 500 }
    )

    const adversarial = `${'[x]('.repeat(10_000)}${'`'.repeat(10_000)}${'> '.repeat(1_000)}end`
    expect(() => parseChatMarkdown(adversarial)).not.toThrow()
  })

  it('parses delimiter-heavy inline text within a bounded time', () => {
    const adversarial = '[x]('.repeat(10_000)
    const startedAt = performance.now()
    for (let iteration = 0; iteration < 20; iteration += 1) {
      parseChatInline(adversarial)
    }
    expect(performance.now() - startedAt).toBeLessThan(1_000)
  })
})
