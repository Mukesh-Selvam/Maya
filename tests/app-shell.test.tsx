// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AppShell, { type AppScreen } from '../src/renderer/src/components/AppShell'
import type { ConversationSummary } from '../src/shared/conversation'
import type { PolicyState } from '../src/shared/policy'

const firstConversation: ConversationSummary = {
  id: '98b8892e-fae1-4512-9999-747bd306f50a',
  title: 'Build desktop shell',
  preview: 'Wire the trusted conversation list',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  messageCount: 2
}

const secondConversation: ConversationSummary = {
  ...firstConversation,
  id: '98b8892e-fae1-4512-9999-747bd306f50b',
  title: 'Review policy',
  preview: 'Check the kill switch behavior'
}

const initialPolicy: PolicyState = { killSwitchEnabled: false, pendingApprovals: [] }

function renderShell({
  conversations = [],
  policy = initialPolicy
}: {
  conversations?: ConversationSummary[]
  policy?: PolicyState
} = {}): {
  onScreenChange: ReturnType<typeof vi.fn>
  setKillSwitch: ReturnType<typeof vi.fn>
  list: ReturnType<typeof vi.fn>
  search: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
} {
  const list = vi.fn(async () => conversations)
  const search = vi.fn(async () => conversations)
  const create = vi.fn(async () => firstConversation)
  const setKillSwitch = vi.fn(async (enabled: boolean) => ({
    ...policy,
    killSwitchEnabled: enabled
  }))
  const onScreenChange = vi.fn()
  const onConversationSelect = vi.fn()

  Object.defineProperty(window, 'orbit', {
    configurable: true,
    value: {
      conversations: { list, search, create },
      policy: {
        getState: vi.fn(async () => policy),
        setKillSwitch,
        onStateChanged: vi.fn(() => () => undefined)
      }
    }
  })

  render(
    <AppShell
      activeScreen="gateway"
      onScreenChange={onScreenChange}
      activeConversationId={conversations[0]?.id ?? null}
      onConversationSelect={onConversationSelect}
      conversationListRevision={0}
    >
      <main>Current screen</main>
    </AppShell>
  )

  return { onScreenChange, setKillSwitch, list, search, create }
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('ORBIT application shell', () => {
  it('loads the conversation list, previews, and highlights the active row', async () => {
    const { onScreenChange, list } = renderShell({
      conversations: [firstConversation, secondConversation]
    })

    expect(await screen.findByText('Build desktop shell')).toBeTruthy()
    expect(screen.getByText('Wire the trusted conversation list')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /Build desktop shell/ }).getAttribute('aria-current')
    ).toBe('true')
    expect(list).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }))
    expect(onScreenChange).toHaveBeenCalledWith('brain')
  })

  it('calls the real create API when New chat is clicked', async () => {
    const { create } = renderShell()

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(await screen.findByText('Build desktop shell')).toBeTruthy()
  })

  it('searches through the parameterized conversation API', async () => {
    const { search } = renderShell({ conversations: [secondConversation] })
    const searchInput = screen.getByRole('searchbox', { name: 'Search conversations' })
    fireEvent.change(searchInput, { target: { value: 'policy' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))

    await waitFor(() => expect(search).toHaveBeenCalledWith('policy'))
    expect(await screen.findByText('Review policy')).toBeTruthy()
    expect(screen.queryByText('No conversations yet')).toBeNull()
  })

  it('shows the empty state when there are no conversations', async () => {
    renderShell()
    expect(await screen.findByText('No conversations yet')).toBeTruthy()
  })

  it('collapses and expands the sidebar without losing navigation', async () => {
    renderShell()
    const shell = document.querySelector('.orbit-app-shell')
    expect(shell).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(shell?.classList.contains('is-collapsed')).toBe(true)
    expect(screen.getByRole('button', { name: 'Gateway' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(shell?.classList.contains('is-collapsed')).toBe(false)
  })

  it('keeps unbuilt sections disabled and labelled Soon', () => {
    renderShell()
    const soonButton = screen.getByRole('button', { name: 'Research, coming soon' })
    expect((soonButton as HTMLButtonElement).disabled).toBe(true)
    expect(within(soonButton).getByText('Soon')).toBeTruthy()
  })

  it('keeps the kill switch visible across screens and requires explicit release', async () => {
    const { setKillSwitch, onScreenChange } = renderShell()
    const engage = await screen.findByRole('button', { name: 'Engage kill switch' })
    expect(engage).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }))
    expect(onScreenChange).toHaveBeenCalledWith('brain')
    expect(screen.getByRole('button', { name: 'Engage kill switch' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Engage kill switch' }))
    await screen.findByRole('button', { name: 'Re-enable actions' })
    expect(setKillSwitch).toHaveBeenNthCalledWith(1, true)

    fireEvent.click(screen.getByRole('button', { name: 'Re-enable actions' }))
    await screen.findByRole('button', { name: 'Engage kill switch' })
    expect(setKillSwitch).toHaveBeenNthCalledWith(2, false)
  })

  it('places enabled sidebar and safety controls in a predictable keyboard order', async () => {
    renderShell()
    await screen.findByText('No conversations yet')
    const focusableControls = [
      ...document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
        'button:not(:disabled), input:not(:disabled)'
      )
    ].map(
      (element) =>
        element.getAttribute('aria-label') ??
        (element instanceof HTMLInputElement ? element.labels?.[0]?.textContent?.trim() : '') ??
        element.textContent?.trim() ??
        ''
    )

    expect(focusableControls.indexOf('Collapse sidebar')).toBeLessThan(
      focusableControls.indexOf('New chat')
    )
    expect(focusableControls.indexOf('New chat')).toBeLessThan(
      focusableControls.indexOf('Search conversations')
    )
    expect(focusableControls.indexOf('Search conversations')).toBeLessThan(
      focusableControls.indexOf('Gateway')
    )
    expect(focusableControls.indexOf('Settings')).toBeLessThan(
      focusableControls.indexOf('Engage kill switch')
    )
  })

  it('keeps the kill switch visible on every screen', async () => {
    const onScreenChange = vi.fn()
    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        conversations: {
          list: vi.fn(async () => []),
          search: vi.fn(async () => []),
          create: vi.fn(async () => firstConversation)
        },
        policy: {
          getState: vi.fn(async () => initialPolicy),
          setKillSwitch: vi.fn(async (enabled: boolean) => ({
            ...initialPolicy,
            killSwitchEnabled: enabled
          })),
          onStateChanged: vi.fn(() => () => undefined)
        }
      }
    })
    const { rerender } = render(
      <AppShell
        activeScreen="gateway"
        onScreenChange={onScreenChange}
        activeConversationId={null}
        onConversationSelect={vi.fn()}
        conversationListRevision={0}
      >
        <main>Active view</main>
      </AppShell>
    )
    const screens: AppScreen[] = [
      'chat',
      'gateway',
      'brain',
      'memory',
      'tools',
      'code-agent',
      'timeline',
      'settings'
    ]
    for (const activeScreen of screens) {
      rerender(
        <AppShell
          activeScreen={activeScreen}
          onScreenChange={onScreenChange}
          activeConversationId={null}
          onConversationSelect={vi.fn()}
          conversationListRevision={0}
        >
          <main>{activeScreen} view</main>
        </AppShell>
      )
      expect(await screen.findByRole('button', { name: 'Engage kill switch' })).toBeTruthy()
    }
  })
})
