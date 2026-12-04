import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { GatewayDashboard, GatewayKey, GatewayStreamEvent } from '../../../shared/gateway'
import type { PolicyState } from '../../../shared/policy'
import ApprovalCard from './ApprovalCard'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function formatDollars(nanoUsd: number, precision = 2): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: precision,
    maximumFractionDigits: precision
  }).format(nanoUsd / 1_000_000_000)
}

function formatStatus(value: string): string {
  return value.replaceAll('_', ' ')
}

function Gateway(): React.JSX.Element {
  const [dashboard, setDashboard] = useState<GatewayDashboard | null>(null)
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [label, setLabel] = useState('')
  const [newSecret, setNewSecret] = useState('')
  const [keyError, setKeyError] = useState('')
  const [error, setError] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [budgetInputs, setBudgetInputs] = useState<Record<string, string>>({})
  const [rotationKeyId, setRotationKeyId] = useState<string | null>(null)
  const [rotationSecret, setRotationSecret] = useState('')
  const [provider, setProvider] = useState<'gemini' | 'ollama'>('ollama')
  const [selectedKeyId, setSelectedKeyId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [isChatting, setIsChatting] = useState(false)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
  const [activePrompt, setActivePrompt] = useState('')
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const [approvalError, setApprovalError] = useState('')

  const applyDashboard = useCallback((data: GatewayDashboard): void => {
    setDashboard(data)
    setBudgetInputs((current) => {
      const next = { ...current }
      for (const key of data.keys) {
        if (next[key.id] === undefined) {
          next[key.id] = (key.monthlyBudgetNanoUsd / 1_000_000_000).toFixed(2)
        }
      }
      return next
    })
    setSelectedKeyId((current) => {
      if (data.keys.some((key) => key.id === current && key.status === 'enabled')) {
        return current
      }
      return data.keys.find((key) => key.status === 'enabled' && key.health === 'healthy')?.id ?? ''
    })
  }, [])

  const refreshDashboard = useCallback(async (): Promise<void> => {
    try {
      applyDashboard(await window.orbit.gateway.getDashboard())
    } catch (loadError: unknown) {
      setError(errorMessage(loadError))
    }
  }, [applyDashboard])

  useEffect(() => {
    let isMounted = true
    window.orbit.gateway
      .getDashboard()
      .then((data) => {
        if (isMounted) applyDashboard(data)
      })
      .catch((loadError: unknown) => {
        if (isMounted) setError(errorMessage(loadError))
      })
    const unsubscribe = window.orbit.gateway.onRequestLogged(() => {
      void refreshDashboard()
    })
    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [applyDashboard, refreshDashboard])

  useEffect(() => {
    let isMounted = true
    let receivedUpdate = false
    const unsubscribe = window.orbit.policy.onStateChanged((state) => {
      receivedUpdate = true
      if (isMounted) setPolicyState(state)
    })
    window.orbit.policy
      .getState()
      .then((state) => {
        if (isMounted && !receivedUpdate) setPolicyState(state)
      })
      .catch((stateError: unknown) => {
        if (isMounted) setApprovalError(errorMessage(stateError))
      })
    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [])

  const updateKey = async (id: string, operation: () => Promise<GatewayKey>): Promise<void> => {
    setBusyAction(id)
    setKeyError('')
    setError('')
    try {
      await operation()
      await refreshDashboard()
    } catch (operationError: unknown) {
      setKeyError(errorMessage(operationError))
      await refreshDashboard()
    } finally {
      setBusyAction('')
    }
  }

  const addKey = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setBusyAction('add-key')
    setKeyError('')
    try {
      await window.orbit.gateway.addKey({ label, secret: newSecret })
      setLabel('')
      setNewSecret('')
      await refreshDashboard()
    } catch (addError: unknown) {
      setKeyError(errorMessage(addError))
    } finally {
      setBusyAction('')
    }
  }

  const saveBudget = async (key: GatewayKey): Promise<void> => {
    const dollars = Number(budgetInputs[key.id])
    if (!Number.isFinite(dollars) || dollars < 0 || dollars > 10_000) {
      setKeyError('Enter a monthly budget from $0 to $10,000.')
      return
    }
    await updateKey(key.id, () =>
      window.orbit.gateway.setMonthlyBudget(key.id, Math.round(dollars * 1_000_000_000))
    )
  }

  const rotateKey = async (keyId: string): Promise<void> => {
    await updateKey(keyId, () => window.orbit.gateway.rotateKey(keyId, rotationSecret))
    setRotationSecret('')
    setRotationKeyId(null)
  }

  const revokeKey = async (key: GatewayKey): Promise<void> => {
    if (!window.confirm(`Remove the local Gemini key “${key.label}”?`)) return
    setBusyAction(key.id)
    setKeyError('')
    try {
      await window.orbit.gateway.revokeKey(key.id)
      await refreshDashboard()
    } catch (revokeError: unknown) {
      setKeyError(errorMessage(revokeError))
    } finally {
      setBusyAction('')
    }
  }

  const handleStreamEvent = (requestId: string, event: GatewayStreamEvent): void => {
    if (event.requestId !== requestId) return
    if (event.type === 'delta') {
      setMessages((current) =>
        current.map((message, index) =>
          index === current.length - 1 && message.role === 'assistant'
            ? { ...message, text: message.text + event.text }
            : message
        )
      )
    } else if (event.type === 'reset') {
      setMessages((current) =>
        current.map((message, index) =>
          index === current.length - 1 && message.role === 'assistant'
            ? { ...message, text: '' }
            : message
        )
      )
    } else if (event.type === 'error') {
      setError(`${event.message} (${event.code})`)
    }
  }

  const sendChat = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const cleanPrompt = prompt.trim()
    if (!cleanPrompt || isChatting) return

    const requestId = crypto.randomUUID()
    const taskId = crypto.randomUUID()
    setPrompt('')
    setError('')
    setIsChatting(true)
    setActiveTaskId(taskId)
    setActivePrompt(cleanPrompt)
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: 'user', text: cleanPrompt },
      { id: requestId, role: 'assistant', text: '' }
    ])
    try {
      const base = {
        requestId,
        taskId,
        prompt: cleanPrompt
      }
      if (provider === 'gemini') {
        if (!selectedKeyId) throw new Error('Select an enabled, validated Gemini key first.')
        await window.orbit.gateway.streamChat(
          { ...base, provider, keyId: selectedKeyId },
          (streamEvent) => handleStreamEvent(requestId, streamEvent)
        )
      } else {
        await window.orbit.gateway.streamChat({ ...base, provider }, (streamEvent) =>
          handleStreamEvent(requestId, streamEvent)
        )
      }
    } catch (chatError: unknown) {
      setError(errorMessage(chatError))
    } finally {
      setIsChatting(false)
      setActiveTaskId(null)
      setActivePrompt('')
      await refreshDashboard()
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
      setPolicyState(await window.orbit.policy.respondToApproval(requestId, actionHash, approved))
    } catch (responseError: unknown) {
      setApprovalError(errorMessage(responseError))
    } finally {
      setBusyApprovalId(null)
    }
  }

  const cloudApprovals =
    policyState?.pendingApprovals.filter(
      (request) => request.actionId === 'gateway.gemini-chat' && request.taskId === activeTaskId
    ) ?? []

  return (
    <main className="settings-page gateway-page">
      <header className="page-header">
        <p className="eyebrow">ORBIT DESKTOP / PROVIDERS</p>
        <h1>Gateway</h1>
        <p className="page-description">
          Keep provider credentials on this device, control monthly spend, and inspect every
          request.
        </p>
      </header>

      <section className="settings-section" aria-labelledby="chat-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CHAT</p>
            <h2 id="chat-heading">Test a provider</h2>
          </div>
          <span className={`health-pill ${dashboard?.ollamaHealth ?? 'unknown'}`}>
            Ollama {dashboard?.ollamaHealth ?? 'checking'}
          </span>
        </div>
        <div
          className="chat-messages"
          aria-live={messages.length > 0 && !isChatting ? 'polite' : 'off'}
        >
          {messages.length === 0 ? (
            <p className="setting-description">
              Chat is for conversation only. Use Brain for plans and tasks. Inline plan, approval,
              and task cards are planned for a later milestone.
            </p>
          ) : (
            messages.map((message) => (
              <article className={`chat-message ${message.role}`} key={message.id}>
                <span>{message.role === 'user' ? 'You' : 'ORBIT'}</span>
                <p>{message.text || (isChatting && message.role === 'assistant' ? '…' : '')}</p>
              </article>
            ))
          )}
        </div>
        {cloudApprovals.map((request) => (
          <ApprovalCard
            key={request.id}
            request={request}
            busy={busyApprovalId === request.id}
            details={request.details ?? activePrompt}
            onDecision={(requestId, actionHash, approved) => {
              void respondToApproval(requestId, actionHash, approved)
            }}
          />
        ))}
        <form className="chat-form" onSubmit={(event) => void sendChat(event)}>
          <div className="chat-controls">
            <label>
              Provider
              <select
                value={provider}
                onChange={(event) => setProvider(event.currentTarget.value as 'gemini' | 'ollama')}
              >
                <option value="gemini">Google Gemini · approval required</option>
                <option value="ollama">Ollama · local</option>
              </select>
            </label>
            {provider === 'gemini' && (
              <label>
                Gemini key
                <select
                  value={selectedKeyId}
                  onChange={(event) => setSelectedKeyId(event.currentTarget.value)}
                  disabled={
                    !dashboard?.keys.some(
                      (key) => key.status === 'enabled' && key.health === 'healthy'
                    )
                  }
                >
                  <option value="">Select a ready key</option>
                  {dashboard?.keys
                    .filter((key) => key.status === 'enabled' && key.health === 'healthy')
                    .map((key) => (
                      <option key={key.id} value={key.id}>
                        {key.label} · {key.maskedKey}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </div>
          <label className="chat-prompt">
            Message
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.currentTarget.value)}
              placeholder="Ask a question…"
              rows={3}
              maxLength={100_000}
              disabled={isChatting}
            />
          </label>
          <div className="chat-submit-row">
            <p className="setting-description">
              {provider === 'gemini'
                ? 'Your prompt is sent to Google only after you approve it on screen.'
                : 'Your prompt stays on this device and is sent to local Ollama.'}
            </p>
            <button
              className="primary-button"
              type="submit"
              disabled={!prompt.trim() || isChatting}
            >
              {isChatting ? 'Waiting…' : 'Send'}
            </button>
          </div>
        </form>
        <p className="error-message" role="alert">
          {error}
        </p>
        <p className="error-message" role="alert">
          {approvalError}
        </p>
      </section>

      <section className="settings-section" aria-labelledby="keys-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CREDENTIALS</p>
            <h2 id="keys-heading">Gemini keys</h2>
          </div>
          <span className="setting-description">Encrypted by Windows safeStorage</span>
        </div>
        <form className="key-entry-form" onSubmit={(event) => void addKey(event)}>
          <label>
            Label
            <input
              value={label}
              onChange={(event) => setLabel(event.currentTarget.value)}
              placeholder="Personal"
              maxLength={64}
              required
            />
          </label>
          <label>
            API key
            <input
              type="password"
              autoComplete="new-password"
              value={newSecret}
              onChange={(event) => setNewSecret(event.currentTarget.value)}
              minLength={10}
              maxLength={2048}
              required
            />
          </label>
          <button className="primary-button" type="submit" disabled={busyAction === 'add-key'}>
            {busyAction === 'add-key' ? 'Saving…' : 'Add key'}
          </button>
        </form>
        <p className="setting-description key-hint">
          New keys start disabled with a $0 budget. Validate the key, set a limit, then enable it.
          Revoking removes ORBIT&apos;s encrypted copy; disable the credential in Google Cloud to
          invalidate it with the provider.
        </p>
        <p className="error-message" role="alert">
          {keyError}
        </p>
        <div className="key-list">
          {dashboard?.keys.map((key) => (
            <article className="key-card" key={key.id}>
              <div className="key-card-heading">
                <div>
                  <h3>{key.label}</h3>
                  <p className="setting-description">
                    {key.maskedKey} · Added {new Date(key.createdAt).toLocaleDateString()}
                  </p>
                </div>
                <span className={`health-pill ${key.health}`}>{key.health}</span>
              </div>
              <div className="key-metadata">
                <span>
                  Status <strong>{key.status}</strong>
                </span>
                <span>
                  This month <strong>{formatDollars(key.monthSpendNanoUsd)}</strong>
                </span>
              </div>
              <div className="key-actions">
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() =>
                    void updateKey(key.id, () => window.orbit.gateway.validateKey(key.id))
                  }
                >
                  Validate
                </button>
                <label className="budget-input">
                  Monthly limit (USD)
                  <input
                    type="number"
                    min="0"
                    max="10000"
                    step="0.01"
                    value={budgetInputs[key.id] ?? '0.00'}
                    disabled={key.status === 'revoked'}
                    onChange={(event) => {
                      const value = event.currentTarget.value
                      setBudgetInputs((current) => ({ ...current, [key.id]: value }))
                    }}
                  />
                </label>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => void saveBudget(key)}
                >
                  Save limit
                </button>
                <button
                  className={key.status === 'enabled' ? 'secondary-button' : 'primary-button'}
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() =>
                    void updateKey(key.id, () =>
                      window.orbit.gateway.setKeyEnabled(key.id, key.status !== 'enabled')
                    )
                  }
                >
                  {key.status === 'enabled' ? 'Disable' : 'Enable'}
                </button>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => {
                    setRotationKeyId(rotationKeyId === key.id ? null : key.id)
                    setRotationSecret('')
                  }}
                >
                  Rotate
                </button>
                <button
                  className="danger-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => void revokeKey(key)}
                >
                  Revoke
                </button>
              </div>
              {rotationKeyId === key.id && (
                <form
                  className="rotation-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void rotateKey(key.id)
                  }}
                >
                  <label>
                    Replacement key
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={10}
                      maxLength={2048}
                      required
                      value={rotationSecret}
                      onChange={(event) => setRotationSecret(event.currentTarget.value)}
                    />
                  </label>
                  <button className="primary-button" type="submit" disabled={busyAction === key.id}>
                    Save replacement
                  </button>
                </form>
              )}
            </article>
          ))}
          {dashboard?.keys.length === 0 && (
            <p className="setting-description">No Gemini keys stored on this device.</p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="cost-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">USAGE / ESTIMATED</p>
            <h2 id="cost-heading">Cost overview</h2>
          </div>
          <span className="setting-description">Current month · USD</span>
        </div>
        <div className="cost-groups">
          <CostGroup title="By provider" items={dashboard?.costByProvider ?? []} />
          <CostGroup title="By tool" items={dashboard?.costByTool ?? []} />
          <CostGroup title="By key" items={dashboard?.costByKey ?? []} />
        </div>
        <div className="daily-costs" aria-label="Daily estimated cost, last 14 days">
          {(dashboard?.dailyCosts ?? []).map((day) => {
            const maxCost = Math.max(
              1,
              ...(dashboard?.dailyCosts.map((item) => item.costNanoUsd) ?? [])
            )
            return (
              <div
                className="daily-cost"
                key={day.date}
                title={`${day.date}: ${formatDollars(day.costNanoUsd, 6)}`}
              >
                <span style={{ height: `${Math.max(4, (day.costNanoUsd / maxCost) * 100)}%` }} />
                <small>{day.date.slice(5)}</small>
              </div>
            )
          })}
          {dashboard?.dailyCosts.length === 0 && (
            <p className="setting-description">
              Request costs will appear here after the first call.
            </p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="requests-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">OBSERVABILITY</p>
            <h2 id="requests-heading">Recent requests</h2>
          </div>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void refreshDashboard()}
          >
            Refresh
          </button>
        </div>
        <div className="request-table-wrap">
          <table className="request-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Provider / model</th>
                <th>Status</th>
                <th>Tokens</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {dashboard?.requests.map((request) => (
                <tr key={request.id}>
                  <td>{new Date(request.createdAt).toLocaleTimeString()}</td>
                  <td>
                    {request.provider} · {request.model}
                  </td>
                  <td>
                    {formatStatus(request.status)}
                    {request.errorCode ? ` · ${formatStatus(request.errorCode)}` : ''}
                  </td>
                  <td>
                    {request.inputTokens.toLocaleString()} / {request.outputTokens.toLocaleString()}
                  </td>
                  <td>{formatDollars(request.costNanoUsd, 6)}</td>
                </tr>
              ))}
              {dashboard?.requests.length === 0 && (
                <tr>
                  <td colSpan={5}>No requests recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  )
}

function CostGroup({
  title,
  items
}: {
  title: string
  items: Array<{ id: string; label: string; costNanoUsd: number }>
}): React.JSX.Element {
  return (
    <div className="cost-group">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="setting-description">No cost recorded</p>
      ) : (
        items.map((item) => (
          <div className="cost-row" key={item.id}>
            <span>{item.label}</span>
            <strong>{formatDollars(item.costNanoUsd, 6)}</strong>
          </div>
        ))
      )}
    </div>
  )
}

export default Gateway
