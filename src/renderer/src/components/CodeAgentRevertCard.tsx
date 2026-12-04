import type { CodeAgentRevertStatus } from '../../../shared/code-agent-diff'

interface CodeAgentRevertCardProps {
  statuses: readonly CodeAgentRevertStatus[]
  busyTransactionId: string | null
  onRefresh: () => void
  onRevert: (transactionId: string, currentHashSetHash: string) => void
  onCancel: (transactionId: string) => void
}

function CodeAgentRevertCard({
  statuses,
  busyTransactionId,
  onRefresh,
  onRevert,
  onCancel
}: CodeAgentRevertCardProps): React.JSX.Element {
  return (
    <section className="settings-section" aria-labelledby="code-agent-revert-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">COPY-OUT HISTORY</p>
          <h2 id="code-agent-revert-title">Revert applied changes</h2>
        </div>
        <button type="button" className="secondary-button" onClick={onRefresh}>
          Refresh status
        </button>
      </div>
      <p className="setting-description">
        Revert requires a Tier 3 on-screen approval. Newly added files are sent to the Recycle Bin;
        if that is unavailable, the revert stops and restores the applied state.
      </p>
      {statuses.length === 0 ? (
        <p className="setting-description" role="status">
          No applied Code Agent transactions are available to revert.
        </p>
      ) : (
        <div className="code-agent-revert-transactions">
          {statuses.map((status) => {
            const busy = busyTransactionId === status.transactionId
            const currentHashSetHash = status.currentHashSetHash
            return (
              <article
                className="code-agent-revert-transaction"
                key={status.transactionId}
                aria-label={`Transaction ${status.transactionId}`}
              >
                <div className="section-heading">
                  <div>
                    <h3>Transaction {status.transactionId}</h3>
                    <p className="setting-description">Applied {status.createdAt}</p>
                  </div>
                  <span className="health-pill" aria-label={`Revert state: ${status.state}`}>
                    {status.state}
                  </span>
                </div>
                <ul className="code-agent-revert-files">
                  {status.files.map((file) => (
                    <li key={file.path}>
                      <code>{file.path}</code>
                      <span>
                        {file.action === 'move-to-recycle-bin'
                          ? 'Move to Recycle Bin'
                          : 'Restore pre-copy version'}
                      </span>
                      <span>{file.state}</span>
                    </li>
                  ))}
                </ul>
                {busy ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => onCancel(status.transactionId)}
                  >
                    Cancel pending revert
                  </button>
                ) : status.state === 'available' && currentHashSetHash ? (
                  <button
                    type="button"
                    className="danger-button"
                    onClick={() => onRevert(status.transactionId, currentHashSetHash)}
                  >
                    Request Tier 3 Revert Approval
                  </button>
                ) : null}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}

export default CodeAgentRevertCard
