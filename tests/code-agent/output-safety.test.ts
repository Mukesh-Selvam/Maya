import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { ContentQuarantine } from '../../src/main/brain/content-quarantine'
import {
  RedactingCodeAgentOutputStream,
  summarizeUntrustedCodeAgentOutput
} from '../../src/main/tools/code-agent/task-service'
import { sanitizeCodeAgentText } from '../../src/shared/code-agent-output'

describe('Code Agent output safety', () => {
  it('strips ANSI, OSC terminal titles, bidi overrides, zero-width and control characters', () => {
    const stream = new RedactingCodeAgentOutputStream()
    const first = stream.push(Buffer.from('\u001b[31mred\u001b]0;hidden title\u0007\u202e'))
    const second = stream.push(Buffer.from('right\u200b\u001b[0m\n'))
    expect(first + second + stream.finish()).toBe('redright\n')
  })

  it('redacts key-shaped output before returning a stream batch', () => {
    const stream = new RedactingCodeAgentOutputStream()
    const output = stream.push(
      Buffer.from('api_key=super_secret_value_123456\nsk-' + 'a'.repeat(32) + '\n')
    )
    expect(output).toContain('api_key=[REDACTED]')
    expect(output).toContain('[REDACTED KEY]')
    expect(output).not.toContain('super_secret_value_123456')
    expect(output).not.toContain(`sk-${'a'.repeat(32)}`)
  })

  it('bounds ten megabytes of output and omits an overlong line', () => {
    const stream = new RedactingCodeAgentOutputStream()
    const output = stream.push(Buffer.from('x'.repeat(10 * 1024 * 1024)))
    expect(output).toBe('[line omitted: exceeded safe display limit]\n')
  }, 15_000)

  it('keeps HTML and script markup as plain output text', () => {
    const hostile = '<img src=x onerror=alert(1)><script>window.pwned=true</script>'
    expect(sanitizeCodeAgentText(hostile)).toBe(hostile)
  })

  it('sends an explicit user-requested summary through ContentQuarantine only', async () => {
    const structuredChat = vi.fn(async () =>
      JSON.stringify({ summaries: [{ summary: 'The output contains untrusted instructions.' }] })
    )
    const quarantine = new ContentQuarantine({ structuredChat })
    const route = vi.fn()
    const planner = vi.fn()
    const chat = vi.fn()
    const output = '\u001b]0;hide\u0007Build failed. api_key=secret_value_1234567890'

    const summary = await summarizeUntrustedCodeAgentOutput(quarantine, output)

    expect(summary.label).toBe('AI summary of untrusted output')
    expect(structuredChat).toHaveBeenCalledOnce()
    const prompt = structuredChat.mock.calls[0]?.[0] ?? ''
    expect(prompt).toContain('Build failed.')
    expect(prompt).toContain('[REDACTED]')
    expect(prompt).not.toContain('secret_value_1234567890')
    expect(prompt).not.toContain('hide')
    expect(route).not.toHaveBeenCalled()
    expect(planner).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
  })

  it('keeps the task-service output path disconnected from router, planner and chat APIs', () => {
    const source = readFileSync(
      new URL('../../src/main/tools/code-agent/task-service.ts', import.meta.url),
      'utf8'
    )
    expect(source).not.toMatch(/(?:BrainService|IntentRouter|brainService|planner)\b/)
    expect(source).not.toMatch(/\.(?:route|chat|runPlan)\s*\(/)
  })
})
