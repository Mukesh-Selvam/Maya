// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Memory from '../src/renderer/src/components/Memory'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('voice memory screen', () => {
  it('labels voice entries and keeps their delete action available', async () => {
    const deleteMemory = vi.fn(async () => undefined)
    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        brain: {
          listMemories: vi.fn(async () => [
            {
              id: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
              kind: 'short-term',
              source: 'voice',
              content: 'User: voice transcript',
              sourceTaskId: null,
              createdAt: new Date().toISOString()
            }
          ]),
          deleteMemory
        }
      }
    })

    render(<Memory />)
    await screen.findByText('User: voice transcript')
    expect(screen.getByLabelText('From voice')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(deleteMemory).toHaveBeenCalledWith('39a30f1b-3c11-4c73-8ac2-59e1991200f2')
    )
    await waitFor(() => expect(screen.queryByText('User: voice transcript')).toBeNull())
  })
})
