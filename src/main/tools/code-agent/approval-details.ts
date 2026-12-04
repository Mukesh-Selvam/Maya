import {
  CODE_AGENT_APPROVAL_MAX_FILES,
  CODE_AGENT_DELETE_APPROVAL_PREFIX,
  formatCodeAgentApprovalPath,
  MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH,
  type CodeAgentRevertStatus
} from '../../../shared/code-agent-diff'
import type { CodeAgentCopyOutPlanEntry } from './diff-review'

type ApplyApprovalFile = Pick<CodeAgentCopyOutPlanEntry, 'path' | 'contentHash'>
type RevertApprovalFile = Pick<CodeAgentRevertStatus['files'][number], 'path' | 'action'>

export function formatApplyApprovalDetails(files: readonly ApplyApprovalFile[]): string {
  return formatFileLines(files, (file) => {
    const path = formatCodeAgentApprovalPath(file.path)
    return file.contentHash === null
      ? `${CODE_AGENT_DELETE_APPROVAL_PREFIX}${path}`
      : `APPLY: ${path}`
  })
}

export function formatRevertApprovalDetails(files: readonly RevertApprovalFile[]): string {
  return formatFileLines(files, (file) => {
    const path = formatCodeAgentApprovalPath(file.path)
    return file.action === 'move-to-recycle-bin'
      ? `MOVE TO RECYCLE BIN: ${path}`
      : `RESTORE PRE-COPY VERSION: ${path}`
  })
}

function formatFileLines<T>(files: readonly T[], render: (file: T) => string): string {
  if (files.length === 0 || files.length > CODE_AGENT_APPROVAL_MAX_FILES) {
    throw new Error(
      `Approval details must contain between 1 and ${CODE_AGENT_APPROVAL_MAX_FILES} files.`
    )
  }
  const details = files.map(render).join('\n')
  if (details.length > MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH) {
    throw new Error('Approval details exceed the supported file-list limit.')
  }
  return details
}
