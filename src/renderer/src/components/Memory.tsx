import { useCallback, useEffect, useState } from 'react'
import type { BrainMemoryEntry } from '../../../shared/brain'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Memory(): React.JSX.Element {
  const [entries, setEntries] = useState<BrainMemoryEntry[]>([])
  const [filter, setFilter] = useState<'all' | BrainMemoryEntry['kind']>('all')
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(async (): Promise<void> => {
    setError('')
    try {
      setEntries(await window.orbit.brain.listMemories())
    } catch (loadError) {
      setError(errorMessage(loadError))
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    window.orbit.brain
      .listMemories()
      .then((data) => {
        if (isMounted) setEntries(data)
      })
      .catch((loadError: unknown) => {
        if (isMounted) setError(errorMessage(loadError))
      })
    return () => {
      isMounted = false
    }
  }, [])

  const deleteEntry = async (entry: BrainMemoryEntry): Promise<void> => {
    setBusyId(entry.id)
    setError('')
    try {
      await window.orbit.brain.deleteMemory(entry.id)
      setEntries((current) => current.filter((candidate) => candidate.id !== entry.id))
    } catch (deleteError) {
      setError(errorMessage(deleteError))
    } finally {
      setBusyId('')
    }
  }

  const saveLongTerm = async (entry: BrainMemoryEntry): Promise<void> => {
    setBusyId(entry.id)
    setError('')
    try {
      const saved = await window.orbit.brain.saveLongTerm(entry.id)
      setEntries((current) => [saved, ...current])
    } catch (saveError) {
      setError(errorMessage(saveError))
    } finally {
      setBusyId('')
    }
  }

  const visibleEntries =
    filter === 'all' ? entries : entries.filter((entry) => entry.kind === filter)

  return (
    <main className="settings-page memory-page">
      <header className="page-header">
        <span className="eyebrow">ORBIT / MEMORY</span>
        <h1>Local memory</h1>
        <p className="page-description">
          Review, keep, or delete conversation context and completed task results stored on this
          device.
        </p>
      </header>

      <section className="settings-section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">STORED LOCALLY</span>
            <h2>
              {visibleEntries.length} entr{visibleEntries.length === 1 ? 'y' : 'ies'}
            </h2>
          </div>
          <button type="button" className="secondary-button" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        <div className="memory-filters" aria-label="Filter memory">
          {(['all', 'short-term', 'long-term', 'episodic'] as const).map((kind) => (
            <button
              type="button"
              key={kind}
              className={filter === kind ? 'active' : ''}
              aria-pressed={filter === kind}
              onClick={() => setFilter(kind)}
            >
              {kind === 'all' ? 'All' : kind.replace('-', ' ')}
            </button>
          ))}
        </div>
        {visibleEntries.length === 0 ? (
          <p className="memory-empty">
            No entries yet. Typed chat context and successful plan results are saved locally. Voice
            chat is not saved unless you opt in under Settings. Choose “Keep long-term” to retain an
            entry.
          </p>
        ) : (
          <div className="memory-list">
            {visibleEntries.map((entry) => (
              <article className="memory-card" key={entry.id}>
                <div className="memory-card-heading">
                  <span className={`memory-kind kind-${entry.kind}`}>
                    {entry.kind.replace('-', ' ')}
                  </span>
                  {entry.source === 'voice' && (
                    <span className="memory-kind" aria-label="From voice">
                      from voice
                    </span>
                  )}
                  <time dateTime={entry.createdAt}>
                    {new Date(entry.createdAt).toLocaleString()}
                  </time>
                </div>
                <p>{entry.content}</p>
                <div className="memory-card-actions">
                  {entry.kind !== 'long-term' && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busyId === entry.id}
                      onClick={() => void saveLongTerm(entry)}
                    >
                      Keep long-term
                    </button>
                  )}
                  <button
                    type="button"
                    className="danger-button"
                    disabled={busyId === entry.id}
                    onClick={() => void deleteEntry(entry)}
                  >
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
        <p className="error-message" role="alert">
          {error}
        </p>
      </section>
    </main>
  )
}

export default Memory
