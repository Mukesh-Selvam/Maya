// @vitest-environment happy-dom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CodeAgentState } from '../../src/shared/code-agent'
import type { PolicyState } from '../../src/shared/policy'
import CodeAgent from '../../src/renderer/src/components/CodeAgent'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('Code Agent approval card', () => {
  it('shows approval details and hides the dev fake CLI in packaged state', async () => {
    const details = JSON.stringify(
      {
        cli: 'Offline fake CLI',
        verifiedExecutablePath: 'C:\\Orbit\\offline-fake.exe',
        exactArgumentList: ['--task', 'Fix the tests'],
        workspace: 'C:\\Orbit\\tasks\\123',
        network: 'offline, enforced by AppContainer, one Windows build tested'
      },
      null,
      2
    )
    const codeAgentState: CodeAgentState = {
      clis: [],
      tasks: [],
      killSwitchEnabled: false,
      devFakeCliAvailable: false
    }
    const policyState: PolicyState = {
      killSwitchEnabled: false,
      pendingApprovals: [
        {
          id: '39a30f1b-3c11-4c73-8ac2-59e1991200f2',
          taskId: '44ec774c-e325-4f69-a9d5-801a8a6e8f54',
          actionId: 'code-agent.run-task',
          actionName: 'Run Code Agent task',
          description: 'Run in a restricted offline workspace.',
          details,
          tier: 3,
          actionHash: 'a'.repeat(64),
          requestedAt: new Date().toISOString()
        }
      ]
    }
    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        codeAgent: {
          getState: vi.fn(async () => codeAgentState),
          onTaskChanged: vi.fn(() => () => undefined),
          onOutput: vi.fn(() => () => undefined)
        },
        policy: {
          getState: vi.fn(async () => policyState),
          onStateChanged: vi.fn(() => () => undefined)
        }
      }
    })

    render(<CodeAgent />)
    await waitFor(() =>
      expect(document.querySelector('.approval-details pre')?.textContent?.trim()).toBe(details)
    )
    expect(screen.getByText(/TIER\s+3\s+APPROVAL/)).toBeTruthy()
    expect(screen.getByText('Approve')).toBeTruthy()
    expect(screen.getByText('Deny')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Run fake CLI' })).toBeNull()
  })
})
