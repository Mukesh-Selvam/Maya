import type { ApprovalRequest } from '../../../shared/policy'

interface ApprovalCardProps {
  request: ApprovalRequest
  busy: boolean
  onDecision: (requestId: string, actionHash: string, approved: boolean) => void
}

function ApprovalCard({ request, busy, onDecision }: ApprovalCardProps): React.JSX.Element {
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
          disabled={busy}
          onClick={() => onDecision(request.id, request.actionHash, true)}
        >
          Approve
        </button>
      </div>
    </article>
  )
}

export default ApprovalCard
