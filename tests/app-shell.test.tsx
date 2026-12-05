// @vitest-environment happy-dom

import { Profiler } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AppShell, { type AppScreen } from '../src/renderer/src/components/AppShell'
import type { ConversationSummary } from '../src/shared/conversation'
import type { PolicyState } from '../src/shared/policy'
import type { OrbitalStatusSnapshot } from '../src/shared/orbital-status'
import { ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS } from '../src/shared/orbital-status'

const firstConversation: ConversationSummary = {
  id: '98b8892e-fae1-4512-9999-747bd306f50a',
  title: 'Build desktop shell',
  preview: 'Wire the trusted conversation list',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  pinned: false,
  messageCount: 2
}

const secondConversation: ConversationSummary = {
  ...firstConversation,
  id: '98b8892e-fae1-4512-9999-747bd306f50b',
  title: 'Review policy',
  preview: 'Check the kill switch behavior'
}

const initialPolicy: PolicyState = { killSwitchEnabled: false, pendingApprovals: [] }
const initialOrbitalStatus: OrbitalStatusSnapshot = {
  version: 2,
  sequence: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
  state: 'idle',
  alsoActive: [],
  pendingApprovalCount: 0,
  killSwitchEnabled: false,
  microphoneMuted: true,
  microphoneStatus: 'muted',
  networkAvailable: true,
  offline: true,
  providers: [
    { provider: 'gemini', configured: false, availability: 'unknown' },
    { provider: 'openai-compatible', configured: false, availability: 'unknown' }
  ]
}

function renderShell({
  conversations = [],
  policy = initialPolicy,
  orbitalStatus = initialOrbitalStatus,
  orbitalStatusUnavailable = false,
  activeScreen = 'gateway',
  listPending = false,
  listError = null,
  searchError = null,
  searchResult
}: {
  conversations?: ConversationSummary[]
  policy?: PolicyState
  orbitalStatus?: OrbitalStatusSnapshot
  orbitalStatusUnavailable?: boolean
  activeScreen?: AppScreen
  listPending?: boolean
  listError?: Error | null
  searchError?: Error | null
  searchResult?: ConversationSummary[]
} = {}): {
  onScreenChange: ReturnType<typeof vi.fn>
  setKillSwitch: ReturnType<typeof vi.fn>
  list: ReturnType<typeof vi.fn>
  search: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  setPinned: ReturnType<typeof vi.fn>
  dismissOrbitalError: ReturnType<typeof vi.fn>
  emitStatus: (snapshot: OrbitalStatusSnapshot) => void
  resolveList: (items: ConversationSummary[]) => void
  getRenderCount: () => number
} {
  let conversationState = [...conversations]
  let resolveList: (items: ConversationSummary[]) => void = () => undefined
  const list = vi.fn(() => {
    if (listError) return Promise.reject(listError)
    if (listPending) {
      return new Promise<ConversationSummary[]>((resolve) => {
        resolveList = resolve
      })
    }
    return Promise.resolve(conversationState)
  })
  const search = vi.fn(async () => {
    if (searchError) throw searchError
    return searchResult ?? conversationState
  })
  const create = vi.fn(async () => firstConversation)
  const setPinned = vi.fn(async (conversationId: string, pinned: boolean) => {
    const conversation = conversationState.find(({ id }) => id === conversationId)
    if (!conversation) throw new Error('Conversation not found')
    const updated = { ...conversation, pinned }
    conversationState = conversationState.map((item) =>
      item.id === conversationId ? updated : item
    )
    return updated
  })
  const setKillSwitch = vi.fn(async (enabled: boolean) => ({
    ...policy,
    killSwitchEnabled: enabled
  }))
  const dismissOrbitalError = vi.fn(async () => undefined)
  const onScreenChange = vi.fn()
  const onConversationSelect = vi.fn()
  let statusListener: ((snapshot: OrbitalStatusSnapshot) => void) | null = null
  let renderCount = 0

  Object.defineProperty(window, 'orbit', {
    configurable: true,
    value: {
      conversations: { list, search, create, setPinned },
      policy: {
        getState: vi.fn(async () => policy),
        setKillSwitch,
        onStateChanged: vi.fn(() => () => undefined)
      },
      orbital: {
        getStatus: orbitalStatusUnavailable
          ? vi.fn(async () => {
              throw new Error('Status unavailable')
            })
          : vi.fn(async () => orbitalStatus),
        onStatusChanged: vi.fn((callback: (snapshot: OrbitalStatusSnapshot) => void) => {
          statusListener = callback
          return () => {
            statusListener = null
          }
        }),
        dismissError: dismissOrbitalError
      }
    }
  })

  render(
    <Profiler id="app-shell" onRender={() => (renderCount += 1)}>
      <AppShell
        activeScreen={activeScreen}
        onScreenChange={onScreenChange}
        activeConversationId={conversations[0]?.id ?? null}
        onConversationSelect={onConversationSelect}
        conversationListRevision={0}
      >
        <main>Current screen</main>
      </AppShell>
    </Profiler>
  )

  return {
    onScreenChange,
    setKillSwitch,
    list,
    search,
    create,
    setPinned,
    dismissOrbitalError,
    emitStatus: (snapshot) => statusListener?.(snapshot),
    resolveList: (items) => resolveList(items),
    getRenderCount: () => renderCount
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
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
      document.querySelector('.conversation-row[aria-current="true"]')?.getAttribute('aria-current')
    ).toBe('true')
    expect(list).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }))
    expect(onScreenChange).toHaveBeenCalledWith('brain')
  })

  it('marks the active Home screen in the sidebar', () => {
    const { onScreenChange } = renderShell({ activeScreen: 'home' })
    const home = screen.getByRole('button', { name: 'Home' })

    expect(home.getAttribute('aria-current')).toBe('page')
    fireEvent.click(home)
    expect(onScreenChange).toHaveBeenCalledWith('home')
  })

  it('calls the real create API when New chat is clicked', async () => {
    const { create } = renderShell()

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(await screen.findByText('Build desktop shell')).toBeTruthy()
  })

  it('pins conversations from the sidebar and moves them ahead of unpinned rows', async () => {
    const { setPinned } = renderShell({ conversations: [firstConversation, secondConversation] })
    const pinButton = await screen.findByRole('button', { name: 'Pin Review policy' })

    fireEvent.click(pinButton)

    await waitFor(() => expect(setPinned).toHaveBeenCalledWith(secondConversation.id, true))
    expect(
      screen.getByRole('button', { name: 'Unpin Review policy' }).getAttribute('aria-pressed')
    ).toBe('true')
    expect(
      Array.from(document.querySelectorAll('.conversation-list-item .conversation-row-title')).map(
        (node) => node.textContent
      )
    ).toEqual(['Review policy', 'Build desktop shell'])
  })

  it('opens a keyboard-accessible palette with only navigation, New chat, and Search actions', async () => {
    const { onScreenChange } = renderShell()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' })
    const input = within(dialog).getByRole('searchbox', { name: 'Filter commands' })
    expect(document.activeElement).toBe(input)

    const commandButtons = within(dialog).getAllByRole('button')
    const commandIds = commandButtons
      .map((button) => button.getAttribute('data-command-id'))
      .filter((id): id is string => id !== null)
    expect(commandIds).toEqual([
      'navigate-home',
      'navigate-chat',
      'navigate-gateway',
      'navigate-brain',
      'navigate-memory',
      'navigate-tools',
      'navigate-code-agent',
      'navigate-timeline',
      'navigate-settings',
      'new-chat',
      'search-conversations'
    ])
    expect(onScreenChange).not.toHaveBeenCalled()

    const searchCommand = within(dialog).getByRole('button', { name: /Search conversations/ })
    searchCommand.focus()
    fireEvent.keyDown(searchCommand, { key: 'Tab' })
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Close command palette' })
    )

    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open command palette' }))
    const navigationDialog = await screen.findByRole('dialog', { name: 'Command palette' })
    fireEvent.click(within(navigationDialog).getByRole('button', { name: /^Home/ }))
    expect(onScreenChange).toHaveBeenCalledWith('home')
  })

  it('does not open the palette while typing, closes it with Ctrl+K, and leaves Alt+M untouched', async () => {
    renderShell()
    const searchInput = screen.getByRole('searchbox', { name: 'Search conversations' })
    searchInput.focus()
    fireEvent.keyDown(searchInput, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()

    const opener = screen.getByRole('button', { name: 'Open command palette' })
    fireEvent.click(opener)
    const paletteInput = await screen.findByRole('searchbox', { name: 'Filter commands' })
    fireEvent.keyDown(paletteInput, { key: 'k', ctrlKey: true })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
    )
    expect(document.activeElement).toBe(opener)

    const killSwitchEvent = new KeyboardEvent('keydown', {
      key: 'm',
      altKey: true,
      bubbles: true,
      cancelable: true
    })
    window.dispatchEvent(killSwitchEvent)
    expect(killSwitchEvent.defaultPrevented).toBe(false)
  })

  it('runs New chat and Search palette commands only through their existing navigation APIs', async () => {
    const { create, onScreenChange } = renderShell()
    fireEvent.click(screen.getByRole('button', { name: 'Open command palette' }))
    const dialog = await screen.findByRole('dialog', { name: 'Command palette' })
    fireEvent.click(within(dialog).getByRole('button', { name: /^New chat/ }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(onScreenChange).toHaveBeenCalledWith('chat')
    const screenChangeCount = onScreenChange.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: 'Open command palette' }))
    const searchDialog = await screen.findByRole('dialog', { name: 'Command palette' })
    fireEvent.click(within(searchDialog).getByRole('button', { name: /Search conversations/ }))
    expect(document.activeElement).toBe(
      screen.getByRole('searchbox', { name: 'Search conversations' })
    )
    expect(create).toHaveBeenCalledOnce()
    expect(onScreenChange).toHaveBeenCalledTimes(screenChangeCount)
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

  it('shows a loading state, a search empty state, and an explicit list error', async () => {
    const pending = renderShell({ listPending: true })
    expect(screen.getByText('Loading conversations...')).toBeTruthy()
    pending.resolveList([])
    expect(await screen.findByText('No conversations yet')).toBeTruthy()

    cleanup()
    renderShell({ conversations: [firstConversation], searchResult: [] })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search conversations' }), {
      target: { value: 'absent' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByText('No matching conversations.')).toBeTruthy()

    cleanup()
    renderShell({ listError: new Error('Conversation storage is unavailable.') })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Conversation storage is unavailable.'
    )
  })

  it('shows winning and secondary status, microphone state, and provider details', async () => {
    renderShell({
      orbitalStatus: {
        ...initialOrbitalStatus,
        state: 'needs-approval',
        alsoActive: ['acting', 'listening'],
        pendingApprovalCount: 1,
        microphoneMuted: false,
        microphoneStatus: 'listening',
        offline: true,
        networkAvailable: true,
        providers: [
          { provider: 'gemini', configured: false, availability: 'unknown' },
          { provider: 'openai-compatible', configured: true, availability: 'unreachable' }
        ]
      }
    })

    expect((await screen.findByRole('status')).textContent).toBe(
      'Needs approval. Also active: Acting, Listening. Offline: no configured provider is reachable.'
    )
    expect(screen.getByLabelText('Microphone: Listening')).toBeTruthy()
    fireEvent.click(screen.getByText('Provider status'))
    expect(screen.getAllByText('Unreachable')).toHaveLength(1)
  })

  it('shows status unavailable when no initial snapshot arrives and keeps the mic indicator visible', async () => {
    renderShell({ orbitalStatusUnavailable: true })

    expect((await screen.findByRole('status')).textContent).toBe('Status unavailable')
    expect(screen.getByLabelText('Microphone: Status unavailable')).toBeTruthy()
  })

  it('switches to status unavailable when the heartbeat expires', async () => {
    vi.useFakeTimers()
    renderShell()

    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('status').textContent).toBe(
      'Idle. Offline: no configured provider is reachable.'
    )

    await act(async () => {
      vi.advanceTimersByTime(ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS + 500)
    })
    expect(screen.getByRole('status').textContent).toBe('Status unavailable')
  })

  it('does not re-render the shell for an unchanged heartbeat snapshot', async () => {
    const { emitStatus, getRenderCount } = renderShell()
    await screen.findByText('No conversations yet')
    await act(async () => {
      await Promise.resolve()
    })
    const beforeHeartbeat = getRenderCount()

    await act(async () => {
      emitStatus({
        ...initialOrbitalStatus,
        sequence: initialOrbitalStatus.sequence + 1,
        updatedAt: '2026-01-01T00:00:05.000Z'
      })
    })

    expect(getRenderCount()).toBe(beforeHeartbeat)
  })

  it('dismisses persistent errors through the status API', async () => {
    const { dismissOrbitalError } = renderShell({
      orbitalStatus: { ...initialOrbitalStatus, state: 'error' }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss error' }))
    await waitFor(() => expect(dismissOrbitalError).toHaveBeenCalledOnce())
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
        },
        orbital: {
          getStatus: vi.fn(async () => initialOrbitalStatus),
          onStatusChanged: vi.fn(() => () => undefined),
          dismissError: vi.fn(async () => undefined)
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
      'home',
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
