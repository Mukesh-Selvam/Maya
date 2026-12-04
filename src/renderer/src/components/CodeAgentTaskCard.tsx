import { useEffect, useMemo, useRef, useState } from 'react'
import type { CodeAgentTask } from '../../../shared/code-agent'
import { CODE_AGENT_NETWORK_STATUS } from '../../../shared/code-agent'

interface CodeAgentTaskCardProps {
  task: CodeAgentTask
  outputText: string
  outputRingTruncated: boolean
  summary?: string
  busy?: boolean
  onCancel: (taskId: string) => void
  onKillAll: () => void
  onSummarize: (taskId: string) => void
  onDeleteSavedOutput: (taskId: string) => void
  onReviewDiff?: (taskId: string) => void
}

const OUTPUT_VIEWPORT_HEIGHT = 320
const OUTPUT_ROW_HEIGHT = 21
const OUTPUT_OVERSCAN = 8

function isActive(task: CodeAgentTask): boolean {
  return task.status === 'queued' || task.status === 'running' || task.status === 'cancelling'
}

function elapsedLabel(task: CodeAgentTask, now: number): string {
  const started = Date.parse(task.startedAt)
  const ended = task.endedAt ? Date.parse(task.endedAt) : now
  const totalSeconds = Math.max(0, Math.floor((ended - started) / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function memoryLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MiB`
}

function VirtualizedOutput({ text }: { text: string }): React.JSX.Element {
  const [scrollTop, setScrollTop] = useState(0)
  const viewportRef = useRef<HTMLDivElement>(null)
  const followOutputRef = useRef(true)
  const lines = useMemo(() => text.split('\n'), [text])
  const totalHeight = lines.length * OUTPUT_ROW_HEIGHT
  const firstVisible = Math.floor(scrollTop / OUTPUT_ROW_HEIGHT)
  const start = Math.max(0, firstVisible - OUTPUT_OVERSCAN)
  const end = Math.min(
    lines.length,
    firstVisible + Math.ceil(OUTPUT_VIEWPORT_HEIGHT / OUTPUT_ROW_HEIGHT) + OUTPUT_OVERSCAN
  )

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    if (followOutputRef.current) viewport.scrollTop = viewport.scrollHeight
  }, [text])

  return (
    <div
      className="code-agent-output-viewport"
      role="log"
      aria-label="Code Agent output"
      aria-live="off"
      ref={viewportRef}
      onScroll={(event) => {
        const viewport = event.currentTarget
        followOutputRef.current =
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < OUTPUT_ROW_HEIGHT * 2
        setScrollTop(viewport.scrollTop)
      }}
    >
      <div style={{ height: totalHeight, position: 'relative' }}>
        <div
          className="code-agent-output-lines"
          style={{ transform: `translateY(${start * OUTPUT_ROW_HEIGHT}px)` }}
        >
          {lines.slice(start, end).map((line, index) => (
            <div className="code-agent-output-line" key={`${start + index}-${line.length}`}>
              {line || '\u00a0'}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function CodeAgentTaskCard({
  task,
  outputText,
  outputRingTruncated,
  summary,
  busy = false,
  onCancel,
  onKillAll,
  onSummarize,
  onDeleteSavedOutput,
  onReviewDiff
}: CodeAgentTaskCardProps): React.JSX.Element {
  const [now, setNow] = useState(() => Date.parse(task.startedAt))
  const active = isActive(task)

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])

  return (
    <article className="code-agent-task-card" aria-labelledby={`code-agent-task-${task.id}`}>
      <div className="code-agent-task-heading">
        <div>
          <p className="eyebrow">{task.cliName}</p>
          <h3 id={`code-agent-task-${task.id}`}>{task.workspaceName}</h3>
          <p className="code-agent-path">{task.workspacePath}</p>
        </div>
        <span className={`code-agent-status status-${task.status}`} role="status">
          {task.status}
        </span>
      </div>

      <dl className="code-agent-task-metadata">
        <div>
          <dt>Elapsed</dt>
          <dd>{elapsedLabel(task, now)}</dd>
        </div>
        <div>
          <dt>Timeout</dt>
          <dd>{Math.round(task.timeoutMs / 60_000)} min</dd>
        </div>
        <div>
          <dt>Output cap</dt>
          <dd>{memoryLabel(task.maxOutputBytes)} per stream</dd>
        </div>
        <div>
          <dt>Memory limit</dt>
          <dd>{memoryLabel(task.maxMemoryBytes)}</dd>
        </div>
        <div>
          <dt>Isolation</dt>
          <dd>{task.isolationVerified ? 'AppContainer verified' : 'AppContainer starting'}</dd>
        </div>
        <div>
          <dt>Network</dt>
          <dd>{CODE_AGENT_NETWORK_STATUS}</dd>
        </div>
      </dl>

      <div className="code-agent-output-heading">
        <strong>Task output</strong>
        <span className="code-agent-untrusted-label">Output is untrusted</span>
      </div>
      {task.outputTruncated && (
        <p className="code-agent-truncated" role="status">
          Output truncated by the launcher cap.
        </p>
      )}
      {outputRingTruncated && (
        <p className="code-agent-truncated">Earlier output omitted from the bounded viewer.</p>
      )}
      <VirtualizedOutput text={outputText} />

      {summary && (
        <section className="code-agent-summary" aria-label="AI summary of untrusted output">
          <p className="eyebrow">AI summary of untrusted output</p>
          <p>{summary}</p>
        </section>
      )}

      <div className="code-agent-task-actions">
        <button
          className="secondary-button"
          type="button"
          disabled={!active || task.status === 'cancelling' || busy}
          onClick={() => onCancel(task.id)}
        >
          {task.status === 'cancelling' ? 'Cancelling…' : 'Cancel task'}
        </button>
        <button className="danger-button" type="button" disabled={busy} onClick={onKillAll}>
          Kill All (Alt+M)
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={active || busy || outputText.length === 0}
          onClick={() => onSummarize(task.id)}
        >
          Summarize through quarantine
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={active || busy || !task.saveRedactedOutput}
          onClick={() => onDeleteSavedOutput(task.id)}
        >
          Delete saved output
        </button>
        {onReviewDiff && !active && (
          <button
            className="secondary-button"
            type="button"
            disabled={busy}
            onClick={() => onReviewDiff(task.id)}
          >
            Review diff
          </button>
        )}
      </div>
    </article>
  )
}

export default CodeAgentTaskCard
