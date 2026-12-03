// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CodeAgentTask } from '../../src/shared/code-agent'
import CodeAgentTaskCard from '../../src/renderer/src/components/CodeAgentTaskCard'
import { appendOutputRing } from '../../src/renderer/src/components/code-agent-output-ring'

afterEach(cleanup)

const taskBase: CodeAgentTask = {
  id: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
  adapterId: 'offline-fake',
  cliName: 'Offline test CLI',
  workspaceName: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
  workspacePath: 'C:\\Users\\Orbit\\code-agent\\tasks\\39a30f1b-3c11-4c73-8ac2-59e1991200f2',
  executablePath: 'C:\\Orbit\\managed\\offline-fake.exe',
  status: 'running',
  startedAt: new Date().toISOString(),
  endedAt: null,
  exitCode: null,
  timeoutMs: 600_000,
  maxOutputBytes: 1024 * 1024,
  maxMemoryBytes: 512 * 1024 * 1024,
  isolationVerified: true,
  outputTruncated: false,
  saveRedactedOutput: false
}

describe('Code Agent task card', () => {
  it('renders status transitions and invokes task cancellation', () => {
    const onCancel = vi.fn()
    const onKillAll = vi.fn()
    const common = {
      outputText: 'compiling\n',
      outputRingTruncated: false,
      onCancel,
      onKillAll,
      onSummarize: vi.fn(),
      onDeleteSavedOutput: vi.fn()
    }
    const view = render(<CodeAgentTaskCard task={taskBase} {...common} />)

    expect(view.getByText('running')).toBeTruthy()
    expect(view.getByText('AppContainer verified')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Cancel task' }))
    expect(onCancel).toHaveBeenCalledWith(taskBase.id)

    view.rerender(<CodeAgentTaskCard task={{ ...taskBase, status: 'cancelling' }} {...common} />)
    expect(view.getByRole('button', { name: 'Cancelling…' }).hasAttribute('disabled')).toBe(true)

    view.rerender(
      <CodeAgentTaskCard
        task={{ ...taskBase, status: 'finished', endedAt: new Date().toISOString(), exitCode: 0 }}
        {...common}
      />
    )
    expect(view.getByText('finished')).toBeTruthy()
    expect(view.getByRole('button', { name: 'Cancel task' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(view.getByRole('button', { name: 'Kill All (Alt+M)' }))
    expect(onKillAll).toHaveBeenCalledOnce()
  })

  it('lets the user delete persisted output for a completed opted-in task', () => {
    const onDeleteSavedOutput = vi.fn()
    render(
      <CodeAgentTaskCard
        task={{ ...taskBase, status: 'finished', saveRedactedOutput: true }}
        outputText=""
        outputRingTruncated={false}
        onCancel={vi.fn()}
        onKillAll={vi.fn()}
        onSummarize={vi.fn()}
        onDeleteSavedOutput={onDeleteSavedOutput}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete saved output' }))
    expect(onDeleteSavedOutput).toHaveBeenCalledWith(taskBase.id)
  })

  it('renders hostile markup as text and virtualizes a bounded output view', () => {
    const hostile = '<img src=x onerror=alert(1)><script>window.pwned=true</script>'
    const output = Array.from({ length: 500 }, (_, index) => `${index}: ${hostile}`).join('\n')
    const view = render(
      <CodeAgentTaskCard
        task={taskBase}
        outputText={output}
        outputRingTruncated={false}
        onCancel={vi.fn()}
        onKillAll={vi.fn()}
        onSummarize={vi.fn()}
        onDeleteSavedOutput={vi.fn()}
      />
    )

    expect(view.container.querySelector('.code-agent-output-line')?.textContent).toContain(hostile)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('script')).toBeNull()
    expect(view.getByText('Output is untrusted')).toBeTruthy()
    expect(view.getByRole('log').querySelectorAll('.code-agent-output-line').length).toBeLessThan(
      50
    )
  })

  it('bounds ten megabytes to the most recent output lines and bytes', () => {
    const ring = appendOutputRing(
      { text: '', truncated: false },
      `${'log line\n'.repeat(1_100_000)}tail\n`
    )
    expect(ring.truncated).toBe(true)
    expect(new TextEncoder().encode(ring.text).byteLength).toBeLessThanOrEqual(512 * 1024)
    expect(ring.text.split('\n').length).toBeLessThanOrEqual(1_001)
    expect(ring.text).toContain('tail')
  })
})
