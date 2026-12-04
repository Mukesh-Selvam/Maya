import { useMemo, useState } from 'react'
import type { ApprovalRequest } from '../../../shared/policy'

const APPROVAL_DETAILS_PAGE_SIZE = 128 * 1024

interface ApprovalCardProps {
  request: ApprovalRequest
  busy: boolean
  details?: string
  onDecision: (requestId: string, actionHash: string, approved: boolean) => void
}

function ApprovalCard({
  request,
  busy,
  details,
  onDecision
}: ApprovalCardProps): React.JSX.Element {
  return (
    <ApprovalCardContent
      key={request.id}
      request={request}
      busy={busy}
      details={details}
      onDecision={onDecision}
    />
  )
}

function ApprovalCardContent({
  request,
  busy,
  details,
  onDecision
}: ApprovalCardProps): React.JSX.Element {
  const detailPages = useMemo(
    () => (details === undefined ? [] : paginateDetails(details)),
    [details]
  )
  const [currentPage, setCurrentPage] = useState(0)
  const [viewedPages, setViewedPages] = useState<ReadonlySet<number>>(() => new Set([0]))
  const allDetailsViewed = details === undefined || viewedPages.size === detailPages.length

  const showPage = (page: number): void => {
    setCurrentPage(page)
    setViewedPages((previous) => new Set(previous).add(page))
  }

  return (
    <article className="approval-card" aria-labelledby={`approval-${request.id}`}>
      <div className="approval-card-heading">
        <div>
          <p className="eyebrow">TIER {request.tier} APPROVAL</p>
          <h3 id={`approval-${request.id}`}>{request.actionName}</h3>
        </div>
        <span className="approval-badge">On-screen decision required</span>
      </div>
      <p className="setting-description">{request.description}</p>
      {details !== undefined && (
        <div className="approval-details">
          <span>Approval details</span>
          <pre>{detailPages[currentPage]}</pre>
          {detailPages.length > 1 && (
            <div className="approval-details-pagination">
              <button
                type="button"
                className="secondary-button"
                aria-label="Previous approval details page"
                disabled={currentPage === 0}
                onClick={() => showPage(currentPage - 1)}
              >
                Previous
              </button>
              <span aria-live="polite">
                Page {currentPage + 1} of {detailPages.length}
              </span>
              <button
                type="button"
                className="secondary-button"
                aria-label="Next approval details page"
                disabled={currentPage === detailPages.length - 1}
                onClick={() => showPage(currentPage + 1)}
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}
      <div className="approval-actions">
        <button
          className="secondary-button"
          type="button"
          disabled={busy}
          onClick={() => onDecision(request.id, request.actionHash, false)}
        >
          Deny
        </button>
        <button
          className="primary-button"
          type="button"
          disabled={busy || !allDetailsViewed}
          onClick={() => onDecision(request.id, request.actionHash, true)}
        >
          Approve
        </button>
      </div>
    </article>
  )
}

function paginateDetails(details: string): string[] {
  const pages: string[] = []
  for (let start = 0; start < details.length;) {
    let end = Math.min(start + APPROVAL_DETAILS_PAGE_SIZE, details.length)
    if (
      end < details.length &&
      isHighSurrogate(details.charCodeAt(end - 1)) &&
      isLowSurrogate(details.charCodeAt(end))
    ) {
      end -= 1
    }
    pages.push(details.slice(start, end))
    start = end
  }
  return pages.length > 0 ? pages : ['']
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff
}

export default ApprovalCard
