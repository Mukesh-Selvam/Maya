import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import {
  CODE_AGENT_NETWORK_STATUS,
  CodeAgentFakeModeSchema,
  type CodeAgentFakeMode,
  type CodeAgentOutputBatch,
  type CodeAgentState,
  type CodeAgentSummary,
  type CodeAgentTask
} from '../../../shared/code-agent'
import type { CodeAgentDiffReview, CodeAgentRevertStatus } from '../../../shared/code-agent-diff'
import { redactCodeAgentSecrets, sanitizeCodeAgentText } from '../../../shared/code-agent-output'
import type { PolicyState } from '../../../shared/policy'
import ApprovalCard from './ApprovalCard'
import CodeAgentTaskCard from './CodeAgentTaskCard'
import CodeAgentDiffReviewCard from './CodeAgentDiffReviewCard'
import CodeAgentRevertCard from './CodeAgentRevertCard'
import { appendOutputRing } from './code-agent-output-ring'

interface OutputRing {
  text: string
  truncated: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function mergeTask(tasks: CodeAgentTask[], updated: CodeAgentTask): CodeAgentTask[] {
  const found = tasks.some((task) => task.id === updated.id)
  return found
    ? tasks.map((task) => (task.id === updated.id ? updated : task))
    : [updated, ...tasks]
}

function CodeAgent(): React.JSX.Element {
  const [state, setState] = useState<CodeAgentState | null>(null)
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [sourcePath, setSourcePath] = useState('')
  const [adapterId, setAdapterId] = useState('')
  const [message, setMessage] = useState('')
  const [saveOutput, setSaveOutput] = useState(false)
  const [fakeMode, setFakeMode] = useState<CodeAgentFakeMode>('injection')
  const [outputs, setOutputs] = useState<Record<string, OutputRing>>({})
  const [summaries, setSummaries] = useState<Record<string, CodeAgentSummary>>({})
  const [diffReview, setDiffReview] = useState<CodeAgentDiffReview | null>(null)
  const [diffReviewBusy, setDiffReviewBusy] = useState(false)
  const [approvedDiffReviewId, setApprovedDiffReviewId] = useState<string | null>(null)
  const [revertStatuses, setRevertStatuses] = useState<CodeAgentRevertStatus[]>([])
  const [busyRevertId, setBusyRevertId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [approvalError, setApprovalError] = useState('')

  const applyTask = useCallback((task: CodeAgentTask): void => {
    setState((current) =>
      current ? { ...current, tasks: mergeTask(current.tasks, task) } : current
    )
  }, [])

  const refreshReverts = useCallback(async (): Promise<void> => {
    setRevertStatuses(await window.orbit.codeAgent.listReverts())
  }, [])

  useEffect(() => {
    let mounted = true
    let gotPolicyUpdate = false
    const unsubscribeTask = window.orbit.codeAgent.onTaskChanged((task) => {
      if (mounted) applyTask(task)
    })
    const unsubscribeOutput = window.orbit.codeAgent.onOutput((batch: CodeAgentOutputBatch) => {
      if (!mounted) return
      const cleanText = redactCodeAgentSecrets(sanitizeCodeAgentText(batch.text))
      setOutputs((current) => ({
        ...current,
        [batch.taskId]: appendOutputRing(
          current[batch.taskId] ?? { text: '', truncated: false },
          cleanText
        )
      }))
    })
    const unsubscribePolicy = window.orbit.policy.onStateChanged((nextState) => {
      gotPolicyUpdate = true
      if (mounted) {
        setPolicyState(nextState)
        setState((current) =>
          current ? { ...current, killSwitchEnabled: nextState.killSwitchEnabled } : current
        )
      }
    })
    window.orbit.codeAgent
      .getState()
      .then((nextState) => {
        if (mounted) {
          setState(nextState)
          setAdapterId(
            (current) =>
              current ||
              nextState.clis.find((cli) => cli.networkMode === 'offline-capable')?.adapterId ||
              ''
          )
        }
      })
      .catch((loadError: unknown) => {
        if (mounted) setError(errorMessage(loadError))
      })
    window.orbit.policy
      .getState()
      .then((nextState) => {
        if (mounted && !gotPolicyUpdate) setPolicyState(nextState)
      })
      .catch((loadError: unknown) => {
        if (mounted) setApprovalError(errorMessage(loadError))
      })
    window.orbit.codeAgent
      .listReverts()
      .then((statuses) => {
        if (mounted) setRevertStatuses(statuses)
      })
      .catch((loadError: unknown) => {
        if (mounted) setError(errorMessage(loadError))
      })
    return () => {
      mounted = false
      unsubscribeTask()
      unsubscribeOutput()
      unsubscribePolicy()
    }
  }, [applyTask])

  const chooseSource = async (): Promise<void> => {
    setError('')
    try {
      const selectedPath = await window.orbit.codeAgent.chooseSourceFolder()
      if (selectedPath) setSourcePath(selectedPath)
    } catch (selectionError: unknown) {
      setError(errorMessage(selectionError))
    }
  }

  const startTask = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!sourcePath || !adapterId || !message.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const task = await window.orbit.codeAgent.start({
        adapterId,
        sourcePath,
        message,
        saveRedactedOutput: saveOutput
      })
      applyTask(task)
      setMessage('')
    } catch (startError: unknown) {
      setError(errorMessage(startError))
    } finally {
      setBusy(false)
    }
  }

  const cancelTask = async (taskId: string): Promise<void> => {
    setError('')
    try {
      await window.orbit.codeAgent.cancel(taskId)
    } catch (cancelError: unknown) {
      setError(errorMessage(cancelError))
    }
  }

  const killAll = async (): Promise<void> => {
    setError('')
    try {
      await window.orbit.codeAgent.killAll()
    } catch (killError: unknown) {
      setError(errorMessage(killError))
    }
  }

  const respondToApproval = async (
    requestId: string,
    actionHash: string,
    approved: boolean
  ): Promise<void> => {
    setBusyApprovalId(requestId)
    setApprovalError('')
    try {
      const nextState = await window.orbit.policy.respondToApproval(requestId, actionHash, approved)
      setPolicyState(nextState)
    } catch (responseError: unknown) {
      setApprovalError(errorMessage(responseError))
    } finally {
      setBusyApprovalId(null)
    }
  }

  const summarize = async (taskId: string): Promise<void> => {
    setError('')
    try {
      const summary = await window.orbit.codeAgent.summarize(taskId)
      setSummaries((current) => ({ ...current, [taskId]: summary }))
    } catch (summaryError: unknown) {
      setError(errorMessage(summaryError))
    }
  }

  const prepareDiffReview = async (taskId: string): Promise<void> => {
    setError('')
    setDiffReview(null)
    setApprovedDiffReviewId(null)
    setDiffReviewBusy(true)
    try {
      setDiffReview(await window.orbit.codeAgent.prepareDiffReview(taskId))
    } catch (reviewError: unknown) {
      setError(errorMessage(reviewError))
    } finally {
      setDiffReviewBusy(false)
    }
  }

  const markDiffReviewPageViewed = useCallback(
    async (reviewId: string, pageIndex: number): Promise<void> => {
      await window.orbit.codeAgent.markDiffReviewPageViewed(reviewId, pageIndex)
    },
    []
  )

  const approveDiffReview = useCallback(
    async (reviewId: string, diffHash: string): Promise<void> => {
      setDiffReviewBusy(true)
      setError('')
      try {
        await window.orbit.codeAgent.approveDiffReview(reviewId, diffHash)
        setApprovedDiffReviewId(reviewId)
        await refreshReverts()
      } catch (approvalRequestError: unknown) {
        setError(errorMessage(approvalRequestError))
      } finally {
        setDiffReviewBusy(false)
      }
    },
    [refreshReverts]
  )

  const cancelDiffReview = useCallback(async (reviewId: string): Promise<void> => {
    try {
      await window.orbit.codeAgent.cancelDiffReview(reviewId)
      setDiffReview(null)
      setError('')
    } catch (cancelError: unknown) {
      setError(errorMessage(cancelError))
    }
  }, [])

  const requestRevert = useCallback(
    async (transactionId: string, currentHashSetHash: string): Promise<void> => {
      setBusyRevertId(transactionId)
      setError('')
      try {
        await window.orbit.codeAgent.revert(transactionId, currentHashSetHash)
        await refreshReverts()
      } catch (revertError: unknown) {
        setError(errorMessage(revertError))
        try {
          await refreshReverts()
        } catch (refreshError: unknown) {
          setError(errorMessage(refreshError))
        }
      } finally {
        setBusyRevertId(null)
      }
    },
    [refreshReverts]
  )

  const cancelRevert = useCallback(async (transactionId: string): Promise<void> => {
    try {
      await window.orbit.codeAgent.cancelRevert(transactionId)
    } catch (cancelError: unknown) {
      setError(errorMessage(cancelError))
    }
  }, [])

  const runFakeCli = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      applyTask(await window.orbit.codeAgent.runFake(fakeMode))
    } catch (runError: unknown) {
      setError(errorMessage(runError))
    } finally {
      setBusy(false)
    }
  }

  const deleteSavedOutput = async (taskId: string): Promise<void> => {
    setError('')
    try {
      await window.orbit.codeAgent.deleteSavedOutput(taskId)
      setOutputs((current) => {
        const next = { ...current }
        delete next[taskId]
        return next
      })
      setSummaries((current) => {
        const next = { ...current }
        delete next[taskId]
        return next
      })
    } catch (deleteError: unknown) {
      setError(errorMessage(deleteError))
    }
  }

  const clearTaskHistory = async (): Promise<void> => {
    if (!window.confirm('Delete all Code Agent task history and saved output?')) return
    setBusy(true)
    setError('')
    try {
      await window.orbit.codeAgent.clearHistory()
      setState((current) => (current ? { ...current, tasks: [] } : current))
      setOutputs({})
      setSummaries({})
    } catch (clearError: unknown) {
      setError(errorMessage(clearError))
    } finally {
      setBusy(false)
    }
  }

  const eligibleClis = useMemo(
    () =>
      state?.clis.filter((cli) => cli.launchable && cli.networkMode === 'offline-capable') ?? [],
    [state]
  )
  const taskApprovals =
    policyState?.pendingApprovals.filter(
      (approval) =>
        approval.actionId === 'code-agent.run-task' ||
        approval.actionId === 'code-agent.copy-out' ||
        approval.actionId === 'code-agent.revert'
    ) ?? []
  const tasks = state?.tasks ?? []
  const hasActiveTasks = tasks.some(
    (task) => task.status === 'queued' || task.status === 'running' || task.status === 'cancelling'
  )

  return (
    <main className="settings-page code-agent-page">
      <header className="page-header">
        <p className="eyebrow">ORBIT / CODE AGENT</p>
        <h1>Isolated coding tasks</h1>
        <p className="page-description">
          ORBIT copies an allowlisted project snapshot into a restricted workspace. CLI output is
          untrusted and never enters the router, planner, or chat.
        </p>
      </header>

      <section
        className="settings-section code-agent-start"
        aria-labelledby="code-agent-start-title"
      >
        <div className="section-heading">
          <div>
            <p className="eyebrow">START A TASK</p>
            <h2 id="code-agent-start-title">Choose a CLI and describe the task</h2>
          </div>
          <span className="health-pill">Tier 3 approval required</span>
        </div>

        <form onSubmit={(event) => void startTask(event)}>
          <label className="code-agent-field">
            <span className="setting-title">Coding CLI</span>
            <select
              value={adapterId}
              onChange={(event) => setAdapterId(event.currentTarget.value)}
              disabled={eligibleClis.length === 0 || busy}
            >
              <option value="">Select an offline-capable CLI</option>
              {(state?.clis ?? []).map((cli) => (
                <option
                  key={cli.adapterId}
                  value={cli.adapterId}
                  disabled={!cli.launchable || cli.networkMode !== 'offline-capable'}
                >
                  {cli.displayName} — {cli.networkMode}
                </option>
              ))}
            </select>
          </label>

          <div className="code-agent-source-picker">
            <div>
              <span className="setting-title">Project folder</span>
              <p className="setting-description">
                {sourcePath ||
                  'No source folder selected. ORBIT copies safe files into a new workspace.'}
              </p>
            </div>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void chooseSource()}
            >
              Choose folder
            </button>
          </div>

          <label className="code-agent-field" htmlFor="code-agent-message">
            <span className="setting-title">Task text</span>
            <textarea
              id="code-agent-message"
              value={message}
              maxLength={32_000}
              rows={5}
              onChange={(event) => setMessage(event.currentTarget.value)}
              placeholder="Describe the coding task. This text is passed only to the selected CLI after approval."
            />
          </label>

          <label className="code-agent-opt-in">
            <input
              type="checkbox"
              checked={saveOutput}
              onChange={(event) => setSaveOutput(event.currentTarget.checked)}
            />
            <span>
              <strong>Save redacted output for this task</strong>
              <small>Off by default. ORBIT never stores raw CLI output.</small>
            </span>
          </label>

          <p className="code-agent-network-notice">{CODE_AGENT_NETWORK_STATUS}</p>
          {eligibleClis.length === 0 && (
            <p className="code-agent-empty-notice" role="status">
              No offline-capable CLI is currently detected. Network-required and
              configuration-dependent CLIs remain disabled.
            </p>
          )}
          {state?.killSwitchEnabled && (
            <p className="code-agent-empty-notice" role="status">
              The global kill switch is engaged. Release it in Settings before starting a task.
            </p>
          )}
          <div className="code-agent-start-actions">
            <button
              className="primary-button"
              type="submit"
              disabled={
                busy ||
                !sourcePath ||
                !message.trim() ||
                eligibleClis.length === 0 ||
                state?.killSwitchEnabled === true
              }
            >
              {busy ? 'Preparing…' : 'Review and start'}
            </button>
            <button type="button" className="danger-button" onClick={() => void killAll()}>
              Kill All (Alt+M)
            </button>
          </div>
        </form>
      </section>

      {state?.devFakeCliAvailable && (
        <section className="settings-section" aria-labelledby="code-agent-fake-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">DEVELOPMENT TEST TOOL</p>
              <h2 id="code-agent-fake-title">Run fake CLI</h2>
            </div>
            <span className="health-pill">Dev build only</span>
          </div>
          <p className="setting-description">
            Exercises the restricted runner, approval flow, sanitizer, output buffer, and cleanup.
            No real model is called.
          </p>
          <label className="code-agent-field" htmlFor="code-agent-fake-mode">
            <span className="setting-title">Fake output mode</span>
            <select
              id="code-agent-fake-mode"
              value={fakeMode}
              onChange={(event) =>
                setFakeMode(CodeAgentFakeModeSchema.parse(event.currentTarget.value))
              }
              disabled={busy || state.killSwitchEnabled}
            >
              <option value="injection">Injection text</option>
              <option value="flood-10mb">10 MB flood</option>
              <option value="single-line-1mb">1 MB single line</option>
              <option value="hang">Hang</option>
              <option value="detached-child">Detached child</option>
              <option value="write-during-cancel">Write during cancel</option>
            </select>
          </label>
          <button
            type="button"
            className="secondary-button"
            disabled={busy || state.killSwitchEnabled}
            onClick={() => void runFakeCli()}
          >
            Run fake CLI
          </button>
        </section>
      )}

      {taskApprovals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          request={approval}
          details={approval.details}
          busy={busyApprovalId === approval.id}
          onDecision={(requestId, actionHash, approved) =>
            void respondToApproval(requestId, actionHash, approved)
          }
        />
      ))}
      {approvalError && (
        <p className="error-message" role="alert">
          {approvalError}
        </p>
      )}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {diffReview && (
        <CodeAgentDiffReviewCard
          review={diffReview}
          busy={diffReviewBusy}
          approved={approvedDiffReviewId === diffReview.reviewId}
          onPageViewed={markDiffReviewPageViewed}
          onApprove={approveDiffReview}
          onCancel={cancelDiffReview}
        />
      )}
      <CodeAgentRevertCard
        statuses={revertStatuses}
        busyTransactionId={busyRevertId}
        onRefresh={() => {
          void refreshReverts().catch((loadError: unknown) => setError(errorMessage(loadError)))
        }}
        onRevert={(transactionId, currentHashSetHash) =>
          void requestRevert(transactionId, currentHashSetHash)
        }
        onCancel={(transactionId) => void cancelRevert(transactionId)}
      />

      <section className="code-agent-history" aria-labelledby="code-agent-history-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">TASK HISTORY</p>
            <h2 id="code-agent-history-title">Recent tasks</h2>
          </div>
          <button type="button" className="danger-button" onClick={() => void killAll()}>
            Kill All
          </button>
          {tasks.length > 0 && (
            <button
              type="button"
              className="danger-button"
              disabled={busy || hasActiveTasks}
              onClick={() => void clearTaskHistory()}
            >
              Clear all task history
            </button>
          )}
        </div>
        {tasks.length === 0 ? (
          <p className="setting-description code-agent-no-tasks">
            No Code Agent tasks yet. Task history stores metadata only.
          </p>
        ) : (
          tasks.map((task) => {
            const output = outputs[task.id] ?? { text: '', truncated: false }
            return (
              <CodeAgentTaskCard
                key={task.id}
                task={task}
                outputText={output.text}
                outputRingTruncated={output.truncated}
                summary={summaries[task.id]?.summary}
                busy={busy}
                onCancel={(taskId) => void cancelTask(taskId)}
                onKillAll={() => void killAll()}
                onSummarize={(taskId) => void summarize(taskId)}
                onDeleteSavedOutput={(taskId) => void deleteSavedOutput(taskId)}
                onReviewDiff={(taskId) => void prepareDiffReview(taskId)}
              />
            )
          })
        )}
      </section>
    </main>
  )
}

export default CodeAgent
