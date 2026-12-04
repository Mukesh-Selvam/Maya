// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CodeAgentDiffReview } from '../../src/shared/code-agent-diff'
import CodeAgentDiffReviewCard from '../../src/renderer/src/components/CodeAgentDiffReviewCard'

afterEach(cleanup)

describe('Code Agent diff review card', () => {
  it('keeps approval disabled until every page has been displayed', async () => {
    const review: CodeAgentDiffReview = {
      version: 'orbit-code-agent-diff-v1',
      reviewId: '4bfbeded-999a-4df5-b421-39a30f1b3c10',
      taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
      diffHash: 'a'.repeat(64),
      snapshotHash: 'b'.repeat(64),
      targetRootDisplay: 'C:\\Users\\Orbit\\project',
      fileCount: 2,
      textBytes: 32,
      riskFlags: [],
      pages: ['first diff page', 'second diff page']
    }
    const onPageViewed = vi.fn(async () => undefined)
    const onApprove = vi.fn(async () => undefined)
    const onCancel = vi.fn(async () => undefined)
    render(
      <CodeAgentDiffReviewCard
        review={review}
        onPageViewed={onPageViewed}
        onApprove={onApprove}
        onCancel={onCancel}
      />
    )

    const approveButton = screen.getByRole('button', { name: 'Apply reviewed changes (Tier 3)' })
    expect(approveButton.hasAttribute('disabled')).toBe(true)
    await waitFor(() => expect(onPageViewed).toHaveBeenCalledWith(review.reviewId, 0))
    expect(screen.getByText('Page 1 of 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeTruthy())
    await waitFor(() => expect(onPageViewed).toHaveBeenCalledWith(review.reviewId, 1))
    await waitFor(() => expect(approveButton.hasAttribute('disabled')).toBe(false))
    fireEvent.click(approveButton)
    expect(onApprove).toHaveBeenCalledWith(review.reviewId, review.diffHash)
  })

  it('renders diff markup as plain text with no interpreted HTML', () => {
    const review: CodeAgentDiffReview = {
      version: 'orbit-code-agent-diff-v1',
      reviewId: '4bfbeded-999a-4df5-b421-39a30f1b3c10',
      taskId: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
      diffHash: 'a'.repeat(64),
      snapshotHash: 'b'.repeat(64),
      targetRootDisplay: 'C:\\Users\\Orbit\\project',
      fileCount: 1,
      textBytes: 42,
      riskFlags: [],
      pages: ['<img src=x onerror=alert(1)>']
    }
    const onPageViewed = async (): Promise<void> => undefined
    const onApprove = async (): Promise<void> => undefined
    const onCancel = async (): Promise<void> => undefined
    const view = render(
      <CodeAgentDiffReviewCard
        review={review}
        onPageViewed={onPageViewed}
        onApprove={onApprove}
        onCancel={onCancel}
      />
    )

    expect(view.container.querySelector('img')).toBeNull()
    expect(screen.getByLabelText('Plain-text diff page').textContent).toContain('<img')
  })
})
