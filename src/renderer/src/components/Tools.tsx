import { useCallback, useEffect, useState } from 'react'
import type { ApprovedFolder, Reminder, ToolJob } from '../../../shared/tools'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Tools(): React.JSX.Element {
  const [folders, setFolders] = useState<ApprovedFolder[]>([])
  const [jobs, setJobs] = useState<ToolJob[]>([])
  const [reminders, setReminders] = useState<Reminder[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [nextFolders, nextJobs, nextReminders] = await Promise.all([
        window.orbit.tools.listApprovedFolders(),
        window.orbit.tools.listJobs(),
        window.orbit.tools.listReminders()
      ])
      setFolders(nextFolders)
      setJobs(nextJobs)
      setReminders(nextReminders)
    } catch (loadError: unknown) {
      setError(message(loadError))
    }
  }, [])

  useEffect(() => {
    const refreshTimer = window.setTimeout(() => {
      void refresh()
    }, 0)
    const unsubscribe = window.orbit.tools.onJobChanged((job) => {
      setJobs((current) => [job, ...current.filter((item) => item.id !== job.id)].slice(0, 100))
    })
    return () => {
      window.clearTimeout(refreshTimer)
      unsubscribe()
    }
  }, [refresh])

  const addFolder = async (): Promise<void> => {
    setBusy('folder')
    setError('')
    try {
      const folder = await window.orbit.tools.addApprovedFolder()
      if (folder)
        setFolders((current) => [folder, ...current.filter((item) => item.id !== folder.id)])
    } catch (addError: unknown) {
      setError(message(addError))
    } finally {
      setBusy('')
    }
  }

  const removeFolder = async (folder: ApprovedFolder): Promise<void> => {
    if (!window.confirm(`Remove ORBIT’s read access to ${folder.path}?`)) return
    setBusy(folder.id)
    setError('')
    try {
      await window.orbit.tools.removeApprovedFolder(folder.id)
      setFolders((current) => current.filter((item) => item.id !== folder.id))
    } catch (removeError: unknown) {
      setError(message(removeError))
    } finally {
      setBusy('')
    }
  }

  const cancelJob = async (job: ToolJob): Promise<void> => {
    setBusy(job.id)
    setError('')
    try {
      const updated = await window.orbit.tools.cancelJob(job.id)
      setJobs((current) => current.map((item) => (item.id === updated.id ? updated : item)))
    } catch (cancelError: unknown) {
      setError(message(cancelError))
    } finally {
      setBusy('')
    }
  }

  const cancelReminder = async (reminder: Reminder): Promise<void> => {
    setBusy(reminder.id)
    setError('')
    try {
      const updated = await window.orbit.tools.cancelReminder(reminder.id)
      setReminders((current) => current.map((item) => (item.id === updated.id ? updated : item)))
    } catch (cancelError: unknown) {
      setError(message(cancelError))
    } finally {
      setBusy('')
    }
  }

  return (
    <main className="settings-page gateway-page">
      <header className="page-header">
        <p className="eyebrow">ORBIT DESKTOP / CAPABILITIES</p>
        <h1>Tools</h1>
        <p className="page-description">
          ORBIT’s built-in tools run in the main process. File access is restricted to folders you
          explicitly approve.
        </p>
      </header>

      <section className="settings-section" aria-labelledby="folders-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">FILES / READ ONLY</p>
            <h2 id="folders-heading">Approved folders</h2>
          </div>
          <button
            className="primary-button"
            type="button"
            disabled={busy === 'folder'}
            onClick={() => void addFolder()}
          >
            {busy === 'folder' ? 'Opening…' : 'Approve folder'}
          </button>
        </div>
        <p className="setting-description tool-section-description">
          Search, read, and summarize only work within these locations. A file path outside these
          roots is denied and recorded by the policy engine.
        </p>
        <div className="tool-list">
          {folders.map((folder) => (
            <article className="tool-list-row" key={folder.id}>
              <div>
                <h3>{folder.label}</h3>
                <p>{folder.path}</p>
              </div>
              <button
                className="secondary-button"
                type="button"
                disabled={busy === folder.id}
                onClick={() => void removeFolder(folder)}
              >
                Remove access
              </button>
            </article>
          ))}
          {folders.length === 0 && (
            <p className="setting-description">No folders approved. File tools will be denied.</p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="jobs-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">RUNTIME</p>
            <h2 id="jobs-heading">Tool jobs</h2>
          </div>
          <button className="secondary-button" type="button" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        <div className="tool-list">
          {jobs.map((job) => (
            <article className="tool-list-row" key={job.id}>
              <div>
                <h3>
                  {job.toolId} · {job.actionId}
                </h3>
                <p>
                  {job.status} · attempt {job.attempt}/{job.maxAttempts} ·{' '}
                  {new Date(job.updatedAt).toLocaleString()}
                  {job.errorCode ? ` · ${job.errorCode}` : ''}
                </p>
              </div>
              {(job.status === 'pending' || job.status === 'running') && (
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busy === job.id}
                  onClick={() => void cancelJob(job)}
                >
                  Cancel
                </button>
              )}
            </article>
          ))}
          {jobs.length === 0 && <p className="setting-description">No tool jobs have been run.</p>}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="reminders-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">SCHEDULER</p>
            <h2 id="reminders-heading">Reminders</h2>
          </div>
          <button className="secondary-button" type="button" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        <p className="setting-description tool-section-description">
          Ask ORBIT in chat to create a reminder. Scheduled reminders are stored locally and can be
          cancelled here.
        </p>
        <div className="tool-list">
          {reminders.map((reminder) => (
            <article className="tool-list-row" key={reminder.id}>
              <div>
                <h3>{reminder.title}</h3>
                <p>
                  {new Date(reminder.remindAt).toLocaleString()} · {reminder.status}
                </p>
              </div>
              {reminder.status === 'scheduled' && (
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busy === reminder.id}
                  onClick={() => void cancelReminder(reminder)}
                >
                  Cancel reminder
                </button>
              )}
            </article>
          ))}
          {reminders.length === 0 && <p className="setting-description">No reminders scheduled.</p>}
        </div>
      </section>
      <p className="error-message" role="alert">
        {error}
      </p>
    </main>
  )
}

export default Tools
