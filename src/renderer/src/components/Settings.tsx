import { useCallback, useEffect, useState } from 'react'
import type { PolicyState } from '../../../shared/policy'
import { HOTKEY_ACCELERATORS, type Settings as SettingsData } from '../../../shared/settings'
import type { SystemDiagnostics } from '../../../shared/system'
import type { VoiceState } from '../../../shared/voice'
import type { DatabaseBackupEntry, DatabaseBackupInfo } from '../../../shared/database-backups'
import ApprovalCard from './ApprovalCard'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Settings(): React.JSX.Element {
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [voiceState, setVoiceState] = useState<VoiceState | null>(null)
  const [voiceDevices, setVoiceDevices] = useState<Array<{ id: string; name: string }>>([])
  const [voiceMessage, setVoiceMessage] = useState('')
  const [voiceCaption, setVoiceCaption] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [isRunningDiagnostics, setIsRunningDiagnostics] = useState(false)
  const [isTransferringSettings, setIsTransferringSettings] = useState(false)
  const [settingsTransferMessage, setSettingsTransferMessage] = useState('')
  const [backupInfo, setBackupInfo] = useState<DatabaseBackupInfo | null>(null)
  const [backups, setBackups] = useState<DatabaseBackupEntry[]>([])
  const [backupMessage, setBackupMessage] = useState('')
  const [backupError, setBackupError] = useState<string | null>(null)
  const [isLoadingBackups, setIsLoadingBackups] = useState(true)
  const [isManagingBackups, setIsManagingBackups] = useState(false)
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

    window.orbit.settings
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

  const refreshBackups = useCallback(async (): Promise<void> => {
    try {
      const [info, entries] = await Promise.all([
        window.orbit.databaseBackups.getInfo(),
        window.orbit.databaseBackups.list(30)
      ])
      setBackupInfo(info)
      setBackups(entries)
    } catch {
      setBackupError('Backup information could not be loaded.')
    } finally {
      setIsLoadingBackups(false)
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    Promise.all([window.orbit.databaseBackups.getInfo(), window.orbit.databaseBackups.list(30)])
      .then(([info, entries]) => {
        if (!isMounted) return
        setBackupInfo(info)
        setBackups(entries)
      })
      .catch(() => {
        if (isMounted) setBackupError('Backup information could not be loaded.')
      })
      .finally(() => {
        if (isMounted) setIsLoadingBackups(false)
      })

    return () => {
      isMounted = false
    }
  }, [])

  const createBackup = async (): Promise<void> => {
    setIsManagingBackups(true)
    setBackupMessage('')
    setBackupError(null)
    try {
      const created = await window.orbit.databaseBackups.create()
      setBackupMessage(`Backup created: ${created.name}`)
      await refreshBackups()
    } catch {
      setBackupError('Backup could not be created. Check available disk space and try again.')
    } finally {
      setIsManagingBackups(false)
    }
  }

  const deleteBackup = async (backup: DatabaseBackupEntry): Promise<void> => {
    setIsManagingBackups(true)
    setBackupMessage('')
    setBackupError(null)
    try {
      const deleted = await window.orbit.databaseBackups.delete(backup.name)
      setBackupMessage(deleted ? `Backup deleted: ${backup.name}` : 'Backup deletion canceled.')
      if (deleted) await refreshBackups()
    } catch {
      setBackupError(`Backup "${backup.name}" could not be deleted.`)
    } finally {
      setIsManagingBackups(false)
    }
  }

  const restoreBackup = async (backup: DatabaseBackupEntry): Promise<void> => {
    setIsManagingBackups(true)
    setBackupMessage('')
    setBackupError(null)
    try {
      const restored = await window.orbit.databaseBackups.restore(backup.name)
      setBackupMessage(
        restored ? `Restored "${restored.name}". ORBIT will restart.` : 'Restore canceled.'
      )
    } catch (restoreError: unknown) {
      setBackupError(
        restoreError instanceof Error
          ? restoreError.message
          : 'Restore failed. ORBIT could not confirm the previous database state.'
      )
    } finally {
      setIsManagingBackups(false)
    }
  }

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
        if (isMounted) setPolicyError(errorMessage(stateError))
      })

    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    let receivedUpdate = false
    const unsubscribe = window.orbit.voice.onStateChanged((state) => {
      receivedUpdate = true
      if (isMounted) setVoiceState(state)
    })
    const unsubscribeCaption = window.orbit.voice.onCaption((caption) => {
      if (isMounted) setVoiceCaption(caption)
    })

    window.orbit.voice
      .getState()
      .then((state) => {
        if (isMounted && !receivedUpdate) setVoiceState(state)
      })
      .catch((stateError: unknown) => {
        if (isMounted) setVoiceMessage(errorMessage(stateError))
      })
    window.orbit.voice
      .listDevices()
      .then((devices) => {
        if (isMounted) setVoiceDevices(devices)
      })
      .catch((deviceError: unknown) => {
        if (isMounted) setVoiceMessage(errorMessage(deviceError))
      })

    return () => {
      isMounted = false
      unsubscribe()
      unsubscribeCaption()
    }
  }, [])

  const saveSettings = async (updates: Partial<SettingsData>): Promise<void> => {
    if (!settings) return

    setIsSaving(true)
    setError(null)
    try {
      const savedSettings = await window.orbit.settings.save({
        ...settings,
        ...updates
      })
      setSettings(savedSettings)
    } catch (saveError: unknown) {
      setError(errorMessage(saveError))
    } finally {
      setIsSaving(false)
    }
  }

  const exportPortableSettings = async (): Promise<void> => {
    setIsTransferringSettings(true)
    setSettingsTransferMessage('')
    try {
      const exported = await window.orbit.settings.exportPortable()
      if (exported) {
        setSettingsTransferMessage(
          'Settings exported. API keys and microphone selection are not included.'
        )
      }
    } catch (exportError: unknown) {
      setError(errorMessage(exportError))
    } finally {
      setIsTransferringSettings(false)
    }
  }

  const importPortableSettings = async (): Promise<void> => {
    setIsTransferringSettings(true)
    setSettingsTransferMessage('')
    try {
      const imported = await window.orbit.settings.importPortable()
      if (imported) {
        setSettings(imported)
        setSettingsTransferMessage(
          'Settings imported. API keys were not included and must be entered on this device.'
        )
      }
    } catch (importError: unknown) {
      setError(errorMessage(importError))
    } finally {
      setIsTransferringSettings(false)
    }
  }

  const setMicrophoneMuted = async (muted: boolean): Promise<void> => {
    setVoiceMessage('')
    try {
      setVoiceState(await window.orbit.voice.setMuted(muted))
    } catch (muteError: unknown) {
      setVoiceMessage(errorMessage(muteError))
      try {
        setVoiceState(await window.orbit.voice.getState())
      } catch (stateError: unknown) {
        setVoiceMessage(errorMessage(stateError))
      }
    }
  }

  const stopVoiceInteraction = async (): Promise<void> => {
    setVoiceMessage('')
    try {
      await window.orbit.voice.stopInteraction()
    } catch (stopError: unknown) {
      setVoiceMessage(errorMessage(stopError))
    }
  }

  const stopEverything = async (): Promise<void> => {
    setVoiceMessage('')
    try {
      await window.orbit.voice.stopEverything()
      setPolicyState(await window.orbit.policy.getState())
    } catch (stopError: unknown) {
      setVoiceMessage(errorMessage(stopError))
    }
  }

  const verifyLog = async (): Promise<void> => {
    setIsVerifying(true)
    setError(null)
    try {
      const result = await window.orbit.audit.verify()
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
      setDiagnostics(await window.orbit.system.runDiagnostics())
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
      const state = await window.orbit.policy.setKillSwitch(!policyState.killSwitchEnabled)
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
      setPolicyMessage(await window.orbit.policy.requestDemoDelete())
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
      const state = await window.orbit.policy.respondToApproval(requestId, actionHash, approved)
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
        <p className="eyebrow">ORBIT DESKTOP</p>
        <h1>Settings</h1>
        <p className="page-description">
          Configure how ORBIT starts and check the integrity of its local activity log.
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
            <span className="setting-description">Open ORBIT automatically when you sign in.</span>
          </span>
          <input
            aria-label="Start with Windows"
            type="checkbox"
            checked={settings?.startWithWindows ?? false}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              void saveSettings({ startWithWindows: event.currentTarget.checked })
            }}
          />
        </label>
      </section>

      <section className="settings-section" aria-labelledby="transfer-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">PORTABILITY</p>
            <h2 id="transfer-heading">Settings transfer</h2>
          </div>
        </div>
        <p className="setting-description">
          Export or import preferences without API keys or machine-specific microphone selection.
          Keys are encrypted for this device and must be entered again on each machine.
        </p>
        <div className="backup-export-preview" aria-label="Settings export preview">
          <h3>Export preview</h3>
          <dl>
            <div>
              <dt>Kill-switch hotkey</dt>
              <dd>{settings?.killSwitchHotkey ?? 'Loading'}</dd>
            </div>
            <div>
              <dt>Mute hotkey</dt>
              <dd>{settings?.muteHotkey ?? 'Loading'}</dd>
            </div>
            <div>
              <dt>Remember voice chat in memory</dt>
              <dd>{settings ? (settings.rememberVoiceChatInMemory ? 'Yes' : 'No') : 'Loading'}</dd>
            </div>
            <div>
              <dt>API keys and machine-specific settings</dt>
              <dd>Not included</dd>
            </div>
          </dl>
        </div>
        <div className="key-actions">
          <button
            className="secondary-button"
            type="button"
            disabled={isTransferringSettings}
            onClick={() => void exportPortableSettings()}
          >
            Export settings
          </button>
          <button
            className="secondary-button"
            type="button"
            disabled={isTransferringSettings}
            onClick={() => void importPortableSettings()}
          >
            Import settings
          </button>
        </div>
        {settingsTransferMessage && (
          <p className="setting-description" role="status">
            {settingsTransferMessage}
          </p>
        )}
      </section>

      <section className="settings-section" aria-labelledby="backups-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">LOCAL DATA</p>
            <h2 id="backups-heading">Backups</h2>
          </div>
          <button
            type="button"
            className="secondary-button"
            disabled={isManagingBackups || isLoadingBackups}
            onClick={() => void createBackup()}
          >
            Create backup
          </button>
        </div>
        <p className="setting-description">
          Backups contain conversations and are not encrypted. Retention highlights backups older
          than 30 days but never deletes them automatically.
        </p>
        <p className="setting-description">
          Restoring requires confirmation, creates a pre-restore backup, and restarts ORBIT after
          success.
        </p>
        {backupInfo && (
          <>
            <p className="setting-description">
              Backup folder: <code>{backupInfo.directoryPath}</code>
            </p>
            {backupInfo.isSyncedFolder && (
              <p className="setting-warning" role="alert">
                This folder appears to be inside a synced folder. Unencrypted conversations may be
                copied to that service.
              </p>
            )}
          </>
        )}
        {isLoadingBackups ? (
          <p role="status">Loading backups…</p>
        ) : backups.length === 0 ? (
          <p className="setting-description">No backups yet. Create one when you need it.</p>
        ) : (
          <ul className="backup-list" aria-label="Database backups">
            {backups.map((backup) => (
              <li key={backup.name}>
                <div>
                  <strong>{backup.name}</strong>
                  <span>
                    {new Date(backup.modifiedAt).toLocaleString()} ·{' '}
                    {(backup.sizeBytes / (1024 * 1024)).toFixed(2)} MB · Schema{' '}
                    {backup.schemaVersion ?? 'unknown'}
                  </span>
                  {backup.retentionEligible && <span>Older than 30 days. Review retention.</span>}
                </div>
                <div className="backup-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    aria-label={`Restore backup ${backup.name}`}
                    disabled={isManagingBackups}
                    onClick={() => void restoreBackup(backup)}
                  >
                    Restore
                  </button>
                  <button
                    type="button"
                    className="danger-button"
                    aria-label={`Delete backup ${backup.name}`}
                    disabled={isManagingBackups}
                    onClick={() => void deleteBackup(backup)}
                  >
                    Delete backup
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {backupMessage && <p role="status">{backupMessage}</p>}
        {backupError && (
          <p className="setting-warning" role="alert">
            {backupError}
          </p>
        )}
      </section>

      <section className="settings-section" aria-labelledby="about-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">ABOUT</p>
            <h2 id="about-heading">ORBIT</h2>
          </div>
        </div>
        <p className="setting-description">One Core. Infinite Intelligence.</p>
        <p className="setting-description" data-testid="chat-history-storage-note">
          Chat history is stored locally on this device and is not encrypted. Voice transcripts are
          saved only when “Remember voice chat in memory” is enabled.
        </p>
        <p className="setting-description">
          Typed prompts are sent to the selected online provider after consent and per-send
          approval. Providers may log or train on prompts, including free tiers. Audio stays on this
          device.
        </p>
      </section>

      <section className="settings-section" aria-labelledby="voice-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">VOICE</p>
            <h2 id="voice-heading">Microphone and hotkeys</h2>
          </div>
          <button
            type="button"
            className={voiceState?.muted ? 'primary-button' : 'danger-button'}
            disabled={voiceState === null}
            aria-pressed={voiceState ? !voiceState.muted : false}
            onClick={() => void setMicrophoneMuted(!voiceState?.muted)}
          >
            {voiceState?.muted ? 'Unmute microphone' : 'Mute microphone'}
          </button>
        </div>
        <p className="setting-description">
          {voiceState?.status === 'listening'
            ? 'Microphone active. Audio stays in the local capture helper; speech recognition is not enabled yet.'
            : voiceState?.status === 'starting'
              ? 'Starting the local microphone helper…'
              : voiceState?.status === 'restarting'
                ? 'Restarting the local microphone helper…'
                : voiceState?.status === 'failed'
                  ? `Microphone unavailable: ${voiceState.message ?? 'helper failed'}`
                  : 'Microphone muted. No audio is being captured.'}
        </p>
        <label className="setting-row">
          <span>
            <span className="setting-title">Input device</span>
            <span className="setting-description">
              Windows microphone privacy permission must allow ORBIT to capture audio.
            </span>
          </span>
          <select
            aria-label="Microphone input device"
            value={settings?.microphoneDeviceId ?? ''}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              const value = event.currentTarget.value
              const device = voiceDevices.find((candidate) => candidate.id === value)
              if (!value) {
                void saveSettings({ microphoneDeviceId: null })
              } else if (device) {
                void saveSettings({ microphoneDeviceId: device.id })
              }
            }}
          >
            <option value="">Windows default microphone</option>
            {voiceDevices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          <span>
            <span className="setting-title">Kill-switch hotkey</span>
            <span className="setting-description">
              Stops actions. It remains separate from microphone mute.
            </span>
          </span>
          <select
            aria-label="Kill-switch hotkey"
            value={settings?.killSwitchHotkey ?? 'Alt+M'}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              const hotkey = HOTKEY_ACCELERATORS.find(
                (candidate) => candidate === event.currentTarget.value
              )
              if (hotkey) void saveSettings({ killSwitchHotkey: hotkey })
            }}
          >
            {HOTKEY_ACCELERATORS.map((hotkey) => (
              <option key={hotkey} value={hotkey}>
                {hotkey}
              </option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          <span>
            <span className="setting-title">Microphone mute hotkey</span>
            <span className="setting-description">
              Hotkeys avoid Ctrl+Alt combinations that can be produced by AltGr.
            </span>
          </span>
          <select
            aria-label="Microphone mute hotkey"
            value={settings?.muteHotkey ?? 'Alt+Shift+M'}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              const hotkey = HOTKEY_ACCELERATORS.find(
                (candidate) => candidate === event.currentTarget.value
              )
              if (hotkey) void saveSettings({ muteHotkey: hotkey })
            }}
          >
            {HOTKEY_ACCELERATORS.map((hotkey) => (
              <option key={hotkey} value={hotkey}>
                {hotkey}
              </option>
            ))}
          </select>
        </label>
        <label className="setting-row">
          <span>
            <span className="setting-title">Remember voice chat in memory</span>
            <span className="setting-description">
              Off by default. When enabled, voice chat text is saved locally and labelled “from
              voice” in Memory, where you can delete it.
            </span>
          </span>
          <input
            aria-label="Remember voice chat in memory"
            type="checkbox"
            checked={settings?.rememberVoiceChatInMemory ?? false}
            disabled={settings === null || isSaving}
            onChange={(event) => {
              void saveSettings({ rememberVoiceChatInMemory: event.currentTarget.checked })
            }}
          />
        </label>
        <div className="brain-plan-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => void stopVoiceInteraction()}
          >
            Stop voice interaction
          </button>
          <button type="button" className="danger-button" onClick={() => void stopEverything()}>
            Stop everything
          </button>
        </div>
        <p className="setting-description">
          “Stop voice interaction” stops speech and the active voice chat only; it does not cancel
          tasks, plan runs, or approvals. “Stop everything” engages the kill switch; the hotkey does
          the same and cancels running work.
        </p>
        <p className="setting-description">
          {voiceCaption
            ? `ORBIT says: ${voiceCaption}`
            : 'Captions for ORBIT’s speech appear here.'}
        </p>
        <p className="error-message" role="alert">
          {voiceMessage}
        </p>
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
        <p className="setting-description policy-status">
          {policyState?.killSwitchEnabled
            ? 'The kill switch is engaged. ORBIT will not execute actions.'
            : `${settings?.killSwitchHotkey ?? 'Alt+M'} engages the kill switch. Re-enable actions here.`}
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
        {policyState?.pendingApprovals.some((request) => request.actionId === 'gemini-chat') && (
          <p className="setting-description policy-status">
            A provider approval is waiting. Open Chat to review the exact prompt before deciding.
          </p>
        )}
        {policyState?.pendingApprovals
          .filter((request) => request.actionId !== 'gemini-chat')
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
        <p className="audit-status">{policyMessage}</p>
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
          <p className="audit-status">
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
        <p className="audit-status">{auditMessage}</p>
      </section>

      <p className="error-message" role="alert">
        {error ?? ''}
      </p>
    </main>
  )
}

export default Settings
