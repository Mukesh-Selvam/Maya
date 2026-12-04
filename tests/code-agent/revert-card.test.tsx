// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CodeAgentRevertStatus } from '../../src/shared/code-agent-diff'
import CodeAgentRevertCard from '../../src/renderer/src/components/CodeAgentRevertCard'

afterEach(cleanup)

describe('Code Agent revert card', () => {
  it('shows revert states and requests approval only for available transactions', () => {
    const statuses: CodeAgentRevertStatus[] = [
      {
        transactionId: '4bfbeded-999a-4df5-b421-39a30f1b3c10',
        taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
        createdAt: '2026-01-01T00:00:00.000Z',
        state: 'available',
        currentHashSetHash: 'a'.repeat(64),
        files: [
          {
            path: 'added.txt',
            action: 'move-to-recycle-bin',
            expectedPostimageHash: 'b'.repeat(64),
            currentHash: 'b'.repeat(64),
            currentMode: 0o644,
            state: 'available'
          }
        ]
      },
      {
        transactionId: '4bfbeded-999a-4df5-b421-39a30f1b3c11',
        taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f3',
        createdAt: '2026-01-02T00:00:00.000Z',
        state: 'conflict',
        currentHashSetHash: 'c'.repeat(64),
        files: [
          {
            path: 'edited.txt',
            action: 'restore-preimage',
            expectedPostimageHash: 'd'.repeat(64),
            currentHash: 'e'.repeat(64),
            currentMode: 0o644,
            state: 'conflict'
          }
        ]
      },
      {
        transactionId: '4bfbeded-999a-4df5-b421-39a30f1b3c12',
        taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f4',
        createdAt: '2026-01-03T00:00:00.000Z',
        state: 'expired',
        currentHashSetHash: null,
        files: [
          {
            path: 'expired.txt',
            action: 'restore-preimage',
            expectedPostimageHash: null,
            currentHash: null,
            currentMode: null,
            state: 'expired'
          }
        ]
      },
      {
        transactionId: '4bfbeded-999a-4df5-b421-39a30f1b3c13',
        taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f5',
        createdAt: '2026-01-04T00:00:00.000Z',
        state: 'reverted',
        currentHashSetHash: null,
        files: [
          {
            path: 'reverted.txt',
            action: 'restore-preimage',
            expectedPostimageHash: 'f'.repeat(64),
            currentHash: null,
            currentMode: null,
            state: 'reverted'
          }
        ]
      }
    ]
    const onRevert = vi.fn()
    render(
      <CodeAgentRevertCard
        statuses={statuses}
        busyTransactionId={null}
        onRefresh={vi.fn()}
        onRevert={onRevert}
        onCancel={vi.fn()}
      />
    )

    expect(screen.getByLabelText('Revert state: available')).toBeTruthy()
    expect(screen.getByLabelText('Revert state: conflict')).toBeTruthy()
    expect(screen.getByLabelText('Revert state: expired')).toBeTruthy()
    expect(screen.getByLabelText('Revert state: reverted')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Request Tier 3 Revert Approval' })).toHaveLength(
      1
    )
    fireEvent.click(screen.getByRole('button', { name: 'Request Tier 3 Revert Approval' }))
    expect(onRevert).toHaveBeenCalledWith(statuses[0]!.transactionId, 'a'.repeat(64))
    expect(screen.getByText('Move to Recycle Bin')).toBeTruthy()
  })

  it('renders filenames as text, not markup', () => {
    const status: CodeAgentRevertStatus = {
      transactionId: '4bfbeded-999a-4df5-b421-39a30f1b3c10',
      taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
      createdAt: '2026-01-01T00:00:00.000Z',
      state: 'conflict',
      currentHashSetHash: 'a'.repeat(64),
      files: [
        {
          path: '<img src=x>',
          action: 'restore-preimage',
          expectedPostimageHash: 'b'.repeat(64),
          currentHash: 'c'.repeat(64),
          currentMode: 0o644,
          state: 'conflict'
        }
      ]
    }
    const view = render(
      <CodeAgentRevertCard
        statuses={[status]}
        busyTransactionId={null}
        onRefresh={vi.fn()}
        onRevert={vi.fn()}
        onCancel={vi.fn()}
      />
    )

    expect(view.container.querySelector('img')).toBeNull()
    expect(screen.getByText('<img src=x>').textContent).toBe('<img src=x>')
  })
})
