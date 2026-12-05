import { describe, expect, it } from 'vitest'
import { actionHashesEqual, createActionHash } from '../src/main/policy/action-hash'

const action = {
  toolId: 'files',
  actionId: 'move',
  taskId: 'task-1'
}

describe('action hash', () => {
  it('is stable when object keys are ordered differently', () => {
    const first = createActionHash({
      ...action,
      params: { source: 'a', destination: 'b' }
    })
    const reordered = createActionHash({
      ...action,
      params: { destination: 'b', source: 'a' }
    })

    expect(first).toBe(reordered)
    expect(actionHashesEqual(first, reordered)).toBe(true)
  })

  it('changes when a value, action, or task changes', () => {
    const original = createActionHash({ ...action, params: { path: 'a' } })

    expect(createActionHash({ ...action, params: { path: 'b' } })).not.toBe(original)
    expect(createActionHash({ ...action, actionId: 'copy', params: { path: 'a' } })).not.toBe(
      original
    )
    expect(createActionHash({ ...action, taskId: 'task-2', params: { path: 'a' } })).not.toBe(
      original
    )
  })

  it('binds approval details to the action hash', () => {
    const fileApproval = createActionHash({
      ...action,
      params: { prompt: 'send this text' },
      approvalDetails: 'Source type: file content'
    })
    const clipboardApproval = createActionHash({
      ...action,
      params: { prompt: 'send this text' },
      approvalDetails: 'Source type: clipboard'
    })

    expect(clipboardApproval).not.toBe(fileApproval)
  })

  it('rejects non-JSON parameters and malformed hashes', () => {
    expect(() =>
      createActionHash({ ...action, params: { value: Number.POSITIVE_INFINITY } })
    ).toThrow('finite numbers')
    expect(actionHashesEqual('invalid', 'also-invalid')).toBe(false)
  })
})
