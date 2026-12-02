import { useEffect, useState } from 'react'
import type { PolicyState } from '../../../shared/policy'
import type { Settings as SettingsData } from '../../../shared/settings'
import type { SystemDiagnostics } from '../../../shared/system'
import ApprovalCard from './ApprovalCard'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Settings(): React.JSX.Element {
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [isRunningDiagnostics, setIsRunningDiagnostics] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [auditMessage, setAuditMessage] = useState('Log has not been verified yet.')
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null)
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null)
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const [policyMessage, setPolicyMessage] = useState('')
  const [isDemoRunning, setIsDemoRunning] = useState(false)
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)

  useEffect(() => {
    let isMounted = true

    window.maya.settings
      .get()
      .then((loadedSettings) => {
        if (isMounted) setSettings(loadedSettings)
      })
      .catch((loadError: unknown) => {
        if (isMounted) setError(errorMessage(loadError))
      })

    return () => {
      isMounted = false
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    let receivedUpdate = false
    const unsubscribe = window.maya.policy.onStateChanged((state) => {
      receivedUpdate = true
      if (isMounted) setPolicyState(state)
    })

    window.maya.policy
      .getState()
      .then((state) => {
        if (isMounted && !receivedUpdate) setPolicyState(state)
      })
      .catch((stateError: unknown) => {
        if (isMounted) setPolicyError(errorMessage(stateError))
      })

    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [])

  const saveSettings = async (startWithWindows: boolean): Promise<void> => {
    if (!settings) return

    setIsSaving(true)
    setError(null)
    try {
      const savedSettings = await window.maya.settings.save({
        ...settings,
        startWithWindows
      })
      setSettings(savedSettings)
    } catch (saveError: unknown) {
      setError(errorMessage(saveError))
    } finally {
      setIsSaving(false)
    }
  }

  const verifyLog = async (): Promise<void> => {
    setIsVerifying(true)
    setError(null)
    try {
      const result = await window.maya.audit.verify()
      setAuditMessage(
        result.valid
          ? `Verified ${result.entries} audit ${result.entries === 1 ? 'entry' : 'entries'}.`
          : `Integrity check failed at entry ${result.firstInvalidSequence}.`
      )
    } catch (verificationError: unknown) {
      setError(errorMessage(verificationError))
    } finally {
      setIsVerifying(false)
    }
  }

  const runDiagnostics = async (): Promise<void> => {
    setIsRunningDiagnostics(true)
    setDiagnosticsError(null)
    try {
      setDiagnostics(await window.maya.system.runDiagnostics())
    } catch (diagnosticError: unknown) {
      setDiagnosticsError(errorMessage(diagnosticError))
    } finally {
      setIsRunningDiagnostics(false)
    }
  }

  const updateKillSwitch = async (): Promise<void> => {
    if (!policyState) return

    setPolicyError(null)
    try {
      const state = await window.maya.policy.setKillSwitch(!policyState.killSwitchEnabled)
      setPolicyState(state)
    } catch (switchError: unknown) {
      setPolicyError(errorMessage(switchError))
    }
  }

  const requestDemoDelete = async (): Promise<void> => {
    setIsDemoRunning(true)
    setPolicyError(null)
    setPolicyMessage('')
    try {
      setPolicyMessage(await window.maya.policy.requestDemoDelete())
    } catch (demoError: unknown) {
      setPolicyError(errorMessage(demoError))
    } finally {
      setIsDemoRunning(false)
    }
  }

  const respondToApproval = async (
    requestId: string,
    actionHash: string,
    approved: boolean
  ): Promise<void> => {
    setBusyApprovalId(requestId)
    setPolicyError(null)
    try {
      const state = await window.maya.policy.respondToApproval(requestId, actionHash, approved)
      setPolicyState(state)
    } catch (responseError: unknown) {
      setPolicyError(errorMessage(responseError))
    } finally {
      setBusyApprovalId(null)
    }
  }

  return (
    <main className="settings-page">
      <header className="page-header">
        <p className="eyebrow">MAYA DESKTOP</p>
        <h1>Settings</h1>
        <p className="page-description">
          Configure how Maya starts and check the integrity of its local activity log.
        </p>
      </header>

      <section className="settings-section" aria-labelledby="startup-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">GENERAL</p>
            <h2 id="startup-heading">Startup</h2>
          </div>
        </div>
        <label className="setting-row">
          <span>
            <span className="setting-title">Start with Windows</span>
            <span className="setting-description">Open Maya automatically when you sign in.</span>
          </span>
          <input
            aria-label="Start with Windows"
            type="checkbox"
            checked={settings?.startWithWindows ?? false}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              void saveSettings(event.currentTarget.checked)
            }}
          />
        </label>
      </section>

      <section className="settings-section" aria-labelledby="policy-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">SAFETY</p>
            <h2 id="policy-heading">Action policy</h2>
          </div>
          <button
            className={policyState?.killSwitchEnabled ? 'secondary-button' : 'danger-button'}
            type="button"
            disabled={policyState === null}
            onClick={() => {
              void updateKillSwitch()
            }}
          >
            {policyState?.killSwitchEnabled ? 'Resume actions' : 'Engage kill switch'}
          </button>
        </div>
        <p className="setting-description policy-status" aria-live="polite">
          {policyState?.killSwitchEnabled
            ? 'The kill switch is engaged. Maya will not execute actions.'
            : 'Alt+M engages the kill switch. Re-enable actions here.'}
        </p>
        <button
          className="secondary-button demo-button"
          type="button"
          disabled={policyState === null || policyState.killSwitchEnabled || isDemoRunning}
          onClick={() => {
            void requestDemoDelete()
          }}
        >
          {isDemoRunning ? 'Waiting for approval…' : 'Request fake “delete files” action'}
        </button>
        {policyState?.pendingApprovals.some(
          (request) => request.actionId === 'gateway.gemini-chat'
        ) && (
          <p className="setting-description policy-status">
            A provider approval is waiting. Open Gateway to review the exact prompt before deciding.
          </p>
        )}
        {policyState?.pendingApprovals
          .filter((request) => request.actionId !== 'gateway.gemini-chat')
          .map((request) => (
            <ApprovalCard
              key={request.id}
              request={request}
              busy={busyApprovalId === request.id}
              onDecision={(requestId, actionHash, approved) => {
                void respondToApproval(requestId, actionHash, approved)
              }}
            />
          ))}
        <p className="audit-status" aria-live="polite">
          {policyMessage}
        </p>
        <p className="error-message" role="alert">
          {policyError ?? ''}
        </p>
      </section>

      <section className="settings-section" aria-labelledby="diagnostics-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">SYSTEM</p>
            <h2 id="diagnostics-heading">System diagnostics</h2>
          </div>
          <button
            className="primary-button"
            type="button"
            disabled={isRunningDiagnostics}
            onClick={() => {
              void runDiagnostics()
            }}
          >
            {isRunningDiagnostics ? 'Checking…' : 'Run diagnostics'}
          </button>
        </div>
        <p className="setting-description">
          Checks control availability without changing settings, launching apps, or reading
          clipboard contents.
        </p>
        {diagnostics && (
          <ul className="tool-list">
            {[
              { label: 'Audio', result: diagnostics.audio },
              { label: 'Brightness', result: diagnostics.brightness },
              { label: 'Clipboard history', result: diagnostics.clipboard },
              { label: 'App control', result: diagnostics.appControl }
            ].map(({ label, result }) => {
              return (
                <li className="tool-list-row" key={label}>
                  <strong>{label}</strong>
                  <span>
                    {result.status === 'available' ? 'Available' : 'Unavailable'} — {result.message}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
        {diagnostics && (
          <p className="audit-status" aria-live="polite">
            Checked {new Date(diagnostics.checkedAt).toLocaleString()}.
          </p>
        )}
        <p className="error-message" role="alert">
          {diagnosticsError ?? ''}
        </p>
      </section>

      <section className="settings-section" aria-labelledby="audit-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">LOCAL DATA</p>
            <h2 id="audit-heading">Audit log</h2>
          </div>
          <button
            className="primary-button"
            type="button"
            disabled={isVerifying}
            onClick={() => {
              void verifyLog()
            }}
          >
            {isVerifying ? 'Verifying…' : 'Verify log'}
          </button>
        </div>
        <p className="audit-status" aria-live="polite">
          {auditMessage}
        </p>
      </section>

      <p className="error-message" role="alert">
        {error ?? ''}
      </p>
    </main>
  )
}

export default Settings
