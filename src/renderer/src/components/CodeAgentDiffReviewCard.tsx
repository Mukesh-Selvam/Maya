import { useEffect, useState } from 'react'
import type { CodeAgentDiffReview } from '../../../shared/code-agent-diff'

interface CodeAgentDiffReviewCardProps {
  review: CodeAgentDiffReview
  busy?: boolean
  approved?: boolean
  onPageViewed: (reviewId: string, pageIndex: number) => Promise<void>
  onApprove: (reviewId: string, diffHash: string) => Promise<void>
  onCancel: (reviewId: string) => Promise<void>
}

function CodeAgentDiffReviewCard({
  review,
  busy = false,
  approved = false,
  onPageViewed,
  onApprove,
  onCancel
}: CodeAgentDiffReviewCardProps): React.JSX.Element {
  const [pageIndex, setPageIndex] = useState(0)
  const [viewedPages, setViewedPages] = useState<Set<number>>(() => new Set())
  const [markingPage, setMarkingPage] = useState(true)
  const [error, setError] = useState('')
  const pageCount = review.pages.length

  useEffect(() => {
    let active = true
    void onPageViewed(review.reviewId, pageIndex)
      .then(() => {
        if (active) setViewedPages((current) => new Set(current).add(pageIndex))
      })
      .catch((pageError: unknown) => {
        if (active) {
          setError(
            pageError instanceof Error ? pageError.message : 'Could not record this review page.'
          )
        }
      })
      .finally(() => {
        if (active) setMarkingPage(false)
      })
    return () => {
      active = false
    }
  }, [onPageViewed, pageIndex, review.reviewId])

  const allPagesViewed = viewedPages.size === pageCount

  return (
    <section className="code-agent-diff-review" aria-labelledby={`diff-review-${review.reviewId}`}>
      <header>
        <p className="eyebrow">UNTRUSTED CODE CHANGES</p>
        <h3 id={`diff-review-${review.reviewId}`}>Review diff</h3>
        <p>Source folder: {review.targetRootDisplay}</p>
        <p>
          {review.fileCount} changed {review.fileCount === 1 ? 'file' : 'files'} · Tier 3 copy-out
          approval
        </p>
        <p>
          Diff SHA-256: <code>{review.diffHash}</code>
        </p>
      </header>

      {review.riskFlags.length > 0 && (
        <div className="code-agent-diff-risks" role="note" aria-label="Tier 3 risk flags">
          <strong>Risk flags</strong>
          <ul>
            {review.riskFlags.map((flag) => (
              <li key={flag}>{flag}</li>
            ))}
          </ul>
        </div>
      )}

      <p className="code-agent-diff-page-count" aria-live="polite">
        Page {pageIndex + 1} of {pageCount}
      </p>
      <pre className="code-agent-diff-page" aria-label="Plain-text diff page">
        {review.pages[pageIndex]}
      </pre>
      <div className="code-agent-diff-navigation">
        <button
          className="secondary-button"
          type="button"
          disabled={pageIndex === 0 || markingPage || busy}
          onClick={() => {
            setMarkingPage(true)
            setError('')
            setPageIndex((current) => Math.max(0, current - 1))
          }}
        >
          Previous page
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={pageIndex + 1 >= pageCount || markingPage || busy}
          onClick={() => {
            setMarkingPage(true)
            setError('')
            setPageIndex((current) => Math.min(pageCount - 1, current + 1))
          }}
        >
          Next page
        </button>
      </div>
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {review.fileCount === 0 ? (
        <p className="setting-description" role="status">
          No changes are available for approval.
        </p>
      ) : approved ? (
        <p className="code-agent-review-approved" role="status">
          Approved changes were applied and verified. Preimage backups are retained for recovery.
        </p>
      ) : (
        <>
          <button
            className="primary-button"
            type="button"
            disabled={!allPagesViewed || markingPage || busy || Boolean(error)}
            onClick={() => void onApprove(review.reviewId, review.diffHash)}
          >
            {busy ? 'Waiting for Tier 3 approval…' : 'Apply reviewed changes (Tier 3)'}
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void onCancel(review.reviewId)}
          >
            Cancel copy-out approval
          </button>
          {!allPagesViewed && (
            <p className="setting-description">
              Display every page in order before approval can be requested.
            </p>
          )}
        </>
      )}
      <p className="setting-description">
        Plain text review. Copy-out creates verified preimage backups and can be rolled back on
        failure or kill-switch activation.
      </p>
    </section>
  )
}

export default CodeAgentDiffReviewCard
