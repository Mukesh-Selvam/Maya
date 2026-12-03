// @vitest-environment happy-dom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Gateway from '../src/renderer/src/components/Gateway'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('Gateway provider default', () => {
  it('preselects local Ollama on a fresh Gateway screen', async () => {
    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        gateway: {
          getDashboard: vi.fn(async () => ({
            keys: [],
            requests: [],
            dailyCosts: [],
            costByProvider: [],
            costByTool: [],
            costByKey: [],
            ollamaHealth: 'available'
          })),
          onRequestLogged: vi.fn(() => () => undefined)
        },
        policy: {
          getState: vi.fn(async () => ({ killSwitchEnabled: false, pendingApprovals: [] })),
          onStateChanged: vi.fn(() => () => undefined)
        }
      }
    })

    render(<Gateway />)
    await waitFor(() => {
      expect((screen.getByLabelText('Provider') as HTMLSelectElement).value).toBe('ollama')
    })
  })
})
