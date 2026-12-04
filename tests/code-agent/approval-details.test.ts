import { describe, expect, it } from 'vitest'
import {
  CODE_AGENT_APPROVAL_MAX_FILES,
  CODE_AGENT_APPROVAL_MAX_PATH_LENGTH,
  CODE_AGENT_DELETE_APPROVAL_PREFIX,
  formatCodeAgentApprovalPath,
  MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH
} from '../../src/shared/code-agent-diff'
import {
  formatApplyApprovalDetails,
  formatRevertApprovalDetails
} from '../../src/main/tools/code-agent/approval-details'

describe('Code Agent approval details', () => {
  it('uses one compact plain-text line for each apply and revert action', () => {
    expect(
      formatApplyApprovalDetails([
        { path: 'deleted.txt', contentHash: null },
        { path: 'updated.txt', contentHash: 'a'.repeat(64) }
      ])
    ).toBe(`${CODE_AGENT_DELETE_APPROVAL_PREFIX}deleted.txt\nAPPLY: updated.txt`)
    expect(
      formatRevertApprovalDetails([
        { path: 'new.txt', action: 'move-to-recycle-bin' },
        { path: 'deleted.txt', action: 'restore-preimage' }
      ])
    ).toBe('MOVE TO RECYCLE BIN: new.txt\nRESTORE PRE-COPY VERSION: deleted.txt')
  })

  it('rejects raw paths and escaped display paths over 1,024 characters', () => {
    expect(() => formatCodeAgentApprovalPath('x'.repeat(1_025))).toThrow(/1,024 characters/i)
    expect(() => formatCodeAgentApprovalPath('é'.repeat(171))).toThrow(/displayed.*1,024/i)
    expect(
      formatCodeAgentApprovalPath('x'.repeat(CODE_AGENT_APPROVAL_MAX_PATH_LENGTH))
    ).toHaveLength(CODE_AGENT_APPROVAL_MAX_PATH_LENGTH)
    expect(() =>
      formatRevertApprovalDetails([{ path: 'x'.repeat(1_025), action: 'restore-preimage' }])
    ).toThrow(/1,024 characters/i)
  })

  it('sets the details cap to exactly 500 maximum-length deletion lines', () => {
    const details = formatApplyApprovalDetails(
      Array.from({ length: CODE_AGENT_APPROVAL_MAX_FILES }, () => ({
        path: 'x'.repeat(CODE_AGENT_APPROVAL_MAX_PATH_LENGTH),
        contentHash: null
      }))
    )

    expect(details.split('\n')).toHaveLength(CODE_AGENT_APPROVAL_MAX_FILES)
    expect(details.length).toBe(MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH)
  })
})
