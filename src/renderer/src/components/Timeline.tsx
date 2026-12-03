import { useCallback, useEffect, useState } from 'react'
import type { ClipboardHistoryResult, TimelineData } from '../../../shared/system'
import type { AuditVerification } from '../../../shared/settings'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Timeline(): React.JSX.Element {
  const [timeline, setTimeline] = useState<TimelineData>({
    entries: [],
    undoEntries: [],
    screenshots: []
  })
  const [clipboard, setClipboard] = useState<ClipboardHistoryResult | null>(null)
  const [selectedScreenshot, setSelectedScreenshot] = useState<string | null>(null)
  const [screenshotData, setScreenshotData] = useState<string | null>(null)
  const [verification, setVerification] = useState<AuditVerification | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setTimeline(await window.orbit.system.getTimeline())
      setError('')
    } catch (loadError: unknown) {
      setError(message(loadError))
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refresh()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [refresh])

  const undo = async (id: string): Promise<void> => {
    setBusy(id)
    setError('')
    try {
      await window.orbit.system.undo(id)
      await refresh()
    } catch (undoError: unknown) {
      setError(message(undoError))
    } finally {
      setBusy('')
    }
  }

  const readClipboardHistory = async (): Promise<void> => {
    setBusy('clipboard')
    setError('')
    try {
      setClipboard(await window.orbit.system.getClipboardHistory())
    } catch (clipboardError: unknown) {
      setError(message(clipboardError))
    } finally {
      setBusy('')
    }
  }

  const viewScreenshot = async (id: string): Promise<void> => {
    setBusy(id)
    setError('')
    try {
      const dataUrl = await window.orbit.system.getScreenshot(id)
      if (!dataUrl) throw new Error('This screenshot is no longer available in memory.')
      setSelectedScreenshot(id)
      setScreenshotData(dataUrl)
    } catch (screenshotError: unknown) {
      setError(message(screenshotError))
    } finally {
      setBusy('')
    }
  }

  const verifyAuditLog = async (): Promise<void> => {
    setBusy('verify')
    setError('')
    try {
      setVerification(await window.orbit.audit.verify())
    } catch (verifyError: unknown) {
      setError(message(verifyError))
    } finally {
      setBusy('')
    }
  }

  return (
    <main className="settings-page gateway-page">
      <header className="page-header">
        <p className="eyebrow">ORBIT DESKTOP / ACTIVITY</p>
        <h1>Timeline</h1>
        <p className="page-description">
          Review policy-recorded actions, undo reversible changes, and inspect local captures.
        </p>
      </header>

      <section className="settings-section" aria-labelledby="undo-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">REVERSIBLE ACTIONS</p>
            <h2 id="undo-heading">Available undo</h2>
          </div>
          <button className="secondary-button" type="button" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        <div className="tool-list">
          {timeline.undoEntries.map((entry) => (
            <article className="tool-list-row" key={entry.id}>
              <div>
                <h3>{entry.description}</h3>
                <p>{entry.actionId}</p>
              </div>
              <button
                className="secondary-button"
                type="button"
                disabled={busy === entry.id}
                onClick={() => void undo(entry.id)}
              >
                {busy === entry.id ? 'Undoing…' : 'Undo'}
              </button>
            </article>
          ))}
          {timeline.undoEntries.length === 0 && (
            <p className="setting-description">No reversible actions are currently available.</p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="activity-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">APPEND-ONLY AUDIT</p>
            <h2 id="activity-heading">Recent actions</h2>
          </div>
          <button
            className="secondary-button"
            type="button"
            disabled={busy === 'verify'}
            onClick={() => void verifyAuditLog()}
          >
            {busy === 'verify' ? 'Verifying…' : 'Verify log'}
          </button>
        </div>
        {verification && (
          <p className="setting-description" role="status">
            {verification.valid
              ? `Audit chain valid · ${verification.entries} entries`
              : `Audit chain invalid at entry ${verification.firstInvalidSequence ?? 'unknown'}`}
          </p>
        )}
        <div className="tool-list">
          {timeline.entries.map((entry) => (
            <article className="tool-list-row timeline-row" key={entry.id}>
              <div>
                <h3>{entry.actionName ?? `${entry.toolId}.${entry.actionId}`}</h3>
                <p>
                  {new Date(entry.createdAt).toLocaleString()} · Tier {entry.tier ?? '?'} ·{' '}
                  {entry.outcome}
                  {entry.denialReason ? ` · ${entry.denialReason}` : ''}
                </p>
              </div>
            </article>
          ))}
          {timeline.entries.length === 0 && (
            <p className="setting-description">No policy actions have been recorded.</p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="clipboard-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">LOCAL OBSERVATION</p>
            <h2 id="clipboard-heading">Clipboard history</h2>
          </div>
          <button
            className="secondary-button"
            type="button"
            disabled={busy === 'clipboard'}
            onClick={() => void readClipboardHistory()}
          >
            {busy === 'clipboard' ? 'Reading…' : 'Read history'}
          </button>
        </div>
        {clipboard && (
          <div className="tool-list">
            {!clipboard.available && (
              <p className="setting-description">
                Clipboard history unavailable ({clipboard.reason ?? 'unknown'}).
              </p>
            )}
            {clipboard.items.map((item) => (
              <article className="tool-list-row" key={item.id}>
                <div>
                  <h3>
                    {item.copiedAt ? new Date(item.copiedAt).toLocaleString() : 'Clipboard item'}
                  </h3>
                  <p className="clipboard-history-text">{item.text ?? 'No text content.'}</p>
                </div>
              </article>
            ))}
            {clipboard.available && clipboard.items.length === 0 && (
              <p className="setting-description">No text entries are available.</p>
            )}
          </div>
        )}
      </section>

      <section className="settings-section" aria-labelledby="screenshots-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">LOCAL CAPTURES</p>
            <h2 id="screenshots-heading">Screenshots</h2>
          </div>
        </div>
        <div className="tool-list">
          {timeline.screenshots.map((screenshot) => (
            <article className="tool-list-row" key={screenshot.id}>
              <div>
                <h3>{new Date(screenshot.capturedAt).toLocaleString()}</h3>
                <p>
                  {screenshot.width} × {screenshot.height}
                </p>
              </div>
              <button
                className="secondary-button"
                type="button"
                disabled={busy === screenshot.id}
                onClick={() => void viewScreenshot(screenshot.id)}
              >
                {busy === screenshot.id ? 'Loading…' : 'View'}
              </button>
            </article>
          ))}
          {timeline.screenshots.length === 0 && (
            <p className="setting-description">No screenshots captured this session.</p>
          )}
        </div>
        {selectedScreenshot && screenshotData && (
          <figure className="timeline-screenshot">
            <img src={screenshotData} alt={`Screenshot ${selectedScreenshot}`} />
          </figure>
        )}
      </section>
      <p className="error-message" role="alert">
        {error}
      </p>
    </main>
  )
}

export default Timeline
