import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { ConversationSummary } from '../../../shared/conversation'
import type { PolicyState } from '../../../shared/policy'
import {
  ORBITAL_DISMISS_ERROR_FAILED_TEXT,
  ORBITAL_DISMISS_ERROR_TEXT,
  ORBITAL_STATUS_UNAVAILABLE_TEXT,
  formatOrbitalStatusText,
  formatOrbitalMicrophoneLabel,
  formatOrbitalProviderAvailability,
  formatOrbitalProviderLabel,
  OrbitalStatusReceiver,
  ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS,
  type OrbitalStatusSnapshot
} from '../../../shared/orbital-status'
import { OrbitalHome, OrbitalMark } from './OrbitalView'

export type AppScreen =
  | 'home'
  | 'chat'
  | 'gateway'
  | 'brain'
  | 'memory'
  | 'tools'
  | 'code-agent'
  | 'timeline'
  | 'settings'

type PaletteAction =
  | { id: string; label: string; hint: string; kind: 'navigate'; screen: AppScreen }
  | { id: 'new-chat'; label: string; hint: string; kind: 'new-chat' }
  | { id: 'search-conversations'; label: string; hint: string; kind: 'search' }

interface AppShellProps {
  activeScreen: AppScreen
  onScreenChange: (screen: AppScreen) => void
  activeConversationId: string | null
  onConversationSelect: (conversation: ConversationSummary | null) => void
  conversationListRevision: number
  actions?: ReactNode
  children: ReactNode
}

const availableScreens: Array<{ id: AppScreen; label: string }> = [
  { id: 'home', label: 'Home' },
  { id: 'chat', label: 'Chat' },
  { id: 'gateway', label: 'Gateway' },
  { id: 'brain', label: 'Brain' },
  { id: 'memory', label: 'Memory' },
  { id: 'tools', label: 'Tools' },
  { id: 'code-agent', label: 'Code Agent' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'settings', label: 'Settings' }
]

const comingSoonScreens = ['Research', 'Scheduler', 'API Studio']

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request could not be completed.'
}

function sortConversations(conversations: ConversationSummary[]): ConversationSummary[] {
  return [...conversations].sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) || right.updatedAt.localeCompare(left.updatedAt)
  )
}

function AppShell({
  activeScreen,
  onScreenChange,
  activeConversationId,
  onConversationSelect,
  conversationListRevision,
  actions,
  children
}: AppShellProps): React.JSX.Element {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [commandPaletteQuery, setCommandPaletteQuery] = useState('')
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [searchText, setSearchText] = useState('')
  const [searchActive, setSearchActive] = useState(false)
  const [isLoadingConversations, setIsLoadingConversations] = useState(true)
  const [isCreatingConversation, setIsCreatingConversation] = useState(false)
  const [conversationError, setConversationError] = useState('')
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [policyError, setPolicyError] = useState('')
  const [isUpdatingPolicy, setIsUpdatingPolicy] = useState(false)
  const [orbitalStatus, setOrbitalStatus] = useState<OrbitalStatusSnapshot | null>(null)
  const [orbitalStatusAvailable, setOrbitalStatusAvailable] = useState(false)
  const [orbitalActionError, setOrbitalActionError] = useState('')
  const orbitalStatusAvailableRef = useRef(false)
  const orbitalStaleTimerRef = useRef<number | null>(null)
  const activeConversationIdRef = useRef(activeConversationId)
  const onConversationSelectRef = useRef(onConversationSelect)
  const createdDuringInitialLoadRef = useRef(new Map<string, ConversationSummary>())
  const commandPaletteInputRef = useRef<HTMLInputElement>(null)
  const commandPaletteDialogRef = useRef<HTMLElement>(null)
  const commandPaletteReturnFocusRef = useRef<HTMLElement | null>(null)
  const conversationSearchInputRef = useRef<HTMLInputElement>(null)
  const focusSearchWhenExpandedRef = useRef(false)

  const closeCommandPalette = useCallback((restoreFocus = true): void => {
    setCommandPaletteOpen(false)
    setCommandPaletteQuery('')
    if (restoreFocus) commandPaletteReturnFocusRef.current?.focus()
  }, [])

  const openCommandPalette = useCallback((returnFocus: HTMLElement | null): void => {
    commandPaletteReturnFocusRef.current = returnFocus
    setCommandPaletteQuery('')
    setCommandPaletteOpen(true)
  }, [])

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId
    onConversationSelectRef.current = onConversationSelect
  }, [activeConversationId, onConversationSelect])

  useEffect(() => {
    if (commandPaletteOpen) commandPaletteInputRef.current?.focus()
  }, [commandPaletteOpen])

  useEffect(() => {
    if (!sidebarCollapsed && focusSearchWhenExpandedRef.current) {
      focusSearchWhenExpandedRef.current = false
      conversationSearchInputRef.current?.focus()
    }
  }, [sidebarCollapsed])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (commandPaletteOpen && event.key === 'Escape') {
        event.preventDefault()
        closeCommandPalette()
        return
      }

      if (
        event.key.toLowerCase() !== 'k' ||
        !event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return
      }

      if (commandPaletteOpen) {
        event.preventDefault()
        closeCommandPalette()
        return
      }

      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))
      ) {
        return
      }

      event.preventDefault()
      openCommandPalette(
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      )
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [closeCommandPalette, commandPaletteOpen, openCommandPalette])

  useEffect(() => {
    let isMounted = true
    let receivedUpdate = false
    const unsubscribe = window.orbit.policy.onStateChanged((state) => {
      receivedUpdate = true
      if (isMounted) setPolicyState(state)
    })
    window.orbit.policy
      .getState()
      .then((state) => {
        if (isMounted && !receivedUpdate) setPolicyState(state)
      })
      .catch((error: unknown) => {
        if (isMounted) setPolicyError(errorMessage(error))
      })
    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    const receiver = new OrbitalStatusReceiver(ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS)
    const setAvailability = (available: boolean): void => {
      if (orbitalStatusAvailableRef.current === available) return
      orbitalStatusAvailableRef.current = available
      setOrbitalStatusAvailable(available)
    }
    const applySnapshot = (snapshot: OrbitalStatusSnapshot): void => {
      const accepted = receiver.receive(snapshot)
      if (!accepted || !isMounted) return
      if (accepted.changed) setOrbitalStatus(accepted.snapshot)
      setAvailability(true)
      const receivedSequence = accepted.snapshot.sequence
      if (orbitalStaleTimerRef.current !== null) {
        window.clearTimeout(orbitalStaleTimerRef.current)
      }
      orbitalStaleTimerRef.current = window.setTimeout(() => {
        if (isMounted && receiver.snapshot?.sequence === receivedSequence) {
          setAvailability(false)
        }
      }, ORBITAL_STATUS_HEARTBEAT_TIMEOUT_MS)
    }
    const unsubscribe = window.orbit.orbital.onStatusChanged(applySnapshot)
    window.orbit.orbital
      .getStatus()
      .then(applySnapshot)
      .catch(() => {
        if (isMounted) setAvailability(receiver.isAvailable)
      })

    return () => {
      isMounted = false
      if (orbitalStaleTimerRef.current !== null) {
        window.clearTimeout(orbitalStaleTimerRef.current)
        orbitalStaleTimerRef.current = null
      }
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    window.orbit.conversations
      .list()
      .then((current) => {
        if (!isMounted) return
        const merged = [
          ...current,
          ...[...createdDuringInitialLoadRef.current.values()].filter(
            ({ id }) => !current.some((conversation) => conversation.id === id)
          )
        ].slice(0, 500)
        const sorted = sortConversations(merged).slice(0, 500)
        createdDuringInitialLoadRef.current.clear()
        setConversations(sorted)
        if (!sorted.some(({ id }) => id === activeConversationIdRef.current)) {
          onConversationSelectRef.current(sorted[0] ?? null)
        }
      })
      .catch((error: unknown) => {
        if (isMounted) setConversationError(errorMessage(error))
      })
      .finally(() => {
        if (isMounted) setIsLoadingConversations(false)
      })
    return () => {
      isMounted = false
    }
  }, [conversationListRevision])

  const createConversation = async (): Promise<void> => {
    if (isCreatingConversation) return
    setIsCreatingConversation(true)
    setConversationError('')
    try {
      const created = await window.orbit.conversations.create()
      createdDuringInitialLoadRef.current.set(created.id, created)
      setSearchText('')
      setSearchActive(false)
      onConversationSelect(created)
      onScreenChange('chat')
      setConversations((current) =>
        sortConversations([created, ...current.filter(({ id }) => id !== created.id)]).slice(0, 500)
      )
    } catch (error: unknown) {
      setConversationError(errorMessage(error))
    } finally {
      setIsCreatingConversation(false)
    }
  }

  const searchConversations = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const query = searchText.trim()
    setConversationError('')
    setIsLoadingConversations(true)
    try {
      const results = query
        ? await window.orbit.conversations.search(query)
        : await window.orbit.conversations.list()
      setConversations(results)
      setSearchActive(Boolean(query))
      if (!results.some(({ id }) => id === activeConversationId)) {
        onConversationSelect(results[0] ?? null)
      }
    } catch (error: unknown) {
      setConversationError(errorMessage(error))
    } finally {
      setIsLoadingConversations(false)
    }
  }

  const setConversationPinned = async (
    conversation: ConversationSummary,
    pinned: boolean
  ): Promise<void> => {
    setConversationError('')
    try {
      const updated = await window.orbit.conversations.setPinned(conversation.id, pinned)
      setConversations((current) =>
        sortConversations(current.map((item) => (item.id === updated.id ? updated : item)))
      )
      if (activeConversationIdRef.current === updated.id) {
        onConversationSelectRef.current(updated)
      }
    } catch (error: unknown) {
      setConversationError(errorMessage(error))
    }
  }

  const focusConversationSearch = (): void => {
    closeCommandPalette(false)
    if (sidebarCollapsed) {
      focusSearchWhenExpandedRef.current = true
      setSidebarCollapsed(false)
    } else {
      conversationSearchInputRef.current?.focus()
    }
  }

  const commandPaletteActions: PaletteAction[] = [
    ...availableScreens.map(({ id, label }) => ({
      id: `navigate-${id}`,
      label,
      hint: `Go to ${label}`,
      kind: 'navigate' as const,
      screen: id
    })),
    {
      id: 'new-chat',
      label: 'New chat',
      hint: 'Create a conversation',
      kind: 'new-chat'
    },
    {
      id: 'search-conversations',
      label: 'Search conversations',
      hint: 'Find conversation history',
      kind: 'search'
    }
  ]
  const filteredPaletteActions = commandPaletteActions.filter(({ label, hint }) => {
    const query = commandPaletteQuery.trim().toLowerCase()
    return !query || `${label} ${hint}`.toLowerCase().includes(query)
  })

  const runCommandPaletteAction = (action: PaletteAction): void => {
    if (action.kind === 'navigate') {
      closeCommandPalette()
      onScreenChange(action.screen)
    } else if (action.kind === 'new-chat') {
      closeCommandPalette()
      void createConversation()
    } else {
      focusConversationSearch()
    }
  }

  const trapCommandPaletteTab = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Tab') return
    const controls = commandPaletteDialogRef.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled)'
    )
    if (!controls || controls.length === 0) return
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  }

  const updateKillSwitch = async (): Promise<void> => {
    if (!policyState || isUpdatingPolicy) return
    setIsUpdatingPolicy(true)
    setPolicyError('')
    try {
      setPolicyState(await window.orbit.policy.setKillSwitch(!policyState.killSwitchEnabled))
    } catch (error: unknown) {
      setPolicyError(errorMessage(error))
    } finally {
      setIsUpdatingPolicy(false)
    }
  }

  const isKillSwitchEnabled = policyState?.killSwitchEnabled === true
  const orbitalStateHasError =
    orbitalStatus?.state === 'error' || orbitalStatus?.alsoActive.includes('error') === true

  const dismissOrbitalError = async (): Promise<void> => {
    setOrbitalActionError('')
    try {
      await window.orbit.orbital.dismissError()
    } catch {
      setOrbitalActionError(ORBITAL_DISMISS_ERROR_FAILED_TEXT)
    }
  }

  return (
    <div className={`orbit-app-shell${sidebarCollapsed ? ' is-collapsed' : ''}`}>
      <aside className="app-sidebar" aria-label="Application sidebar">
        <div className="sidebar-brand">
          <OrbitalMark snapshot={orbitalStatusAvailable ? orbitalStatus : null} />
          {!sidebarCollapsed && <span className="sidebar-wordmark">ORBIT</span>}
          <button
            type="button"
            className="icon-button sidebar-collapse"
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setSidebarCollapsed((current) => !current)}
          >
            <span aria-hidden="true">{sidebarCollapsed ? '›' : '‹'}</span>
          </button>
        </div>

        <button
          type="button"
          className="new-chat-button"
          aria-label="New chat"
          disabled={isCreatingConversation}
          onClick={() => void createConversation()}
        >
          <span className="new-chat-icon" aria-hidden="true">
            +
          </span>
          {!sidebarCollapsed && <span>New chat</span>}
        </button>

        {!sidebarCollapsed && (
          <form
            className="conversation-search-form"
            onSubmit={(event) => void searchConversations(event)}
          >
            <label className="conversation-search-label" htmlFor="conversation-search">
              Search conversations
            </label>
            <div className="conversation-search-control">
              <input
                id="conversation-search"
                ref={conversationSearchInputRef}
                type="search"
                value={searchText}
                maxLength={128}
                placeholder="Search history"
                onChange={(event) => setSearchText(event.currentTarget.value)}
              />
              <button type="submit" className="search-submit-button" aria-label="Search">
                Search
              </button>
            </div>
          </form>
        )}

        <nav className="sidebar-navigation" aria-label="Main navigation">
          <ul>
            {availableScreens.map(({ id, label }) => (
              <li key={id}>
                <button
                  type="button"
                  className="sidebar-nav-item"
                  aria-label={label}
                  aria-current={activeScreen === id ? 'page' : undefined}
                  title={sidebarCollapsed ? label : undefined}
                  onClick={() => onScreenChange(id)}
                >
                  <span className="sidebar-nav-label">{label}</span>
                </button>
              </li>
            ))}
            {comingSoonScreens.map((label) => (
              <li key={label}>
                <button
                  type="button"
                  className="sidebar-nav-item soon-nav-item"
                  aria-label={`${label}, coming soon`}
                  title={sidebarCollapsed ? `${label}, coming soon` : undefined}
                  disabled
                >
                  <span className="sidebar-nav-label">{label}</span>
                  {!sidebarCollapsed && <span className="soon-tag">Soon</span>}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        {!sidebarCollapsed && (
          <section className="conversation-sidebar-section" aria-labelledby="conversation-heading">
            <div className="conversation-section-heading">
              <h2 id="conversation-heading">{searchActive ? 'Search results' : 'Conversations'}</h2>
            </div>
            {isLoadingConversations ? (
              <p className="sidebar-empty-state" aria-live="polite">
                Loading conversations...
              </p>
            ) : conversationError ? (
              <p className="sidebar-error" role="alert">
                {conversationError}
              </p>
            ) : conversations.length === 0 ? (
              <p className="sidebar-empty-state" aria-live="polite">
                {searchActive ? 'No matching conversations.' : 'No conversations yet'}
              </p>
            ) : (
              <ul className="conversation-list">
                {conversations.map((conversation) => (
                  <li
                    className={`conversation-list-item${conversation.pinned ? ' is-pinned' : ''}`}
                    key={conversation.id}
                  >
                    <button
                      type="button"
                      className="conversation-row"
                      aria-current={activeConversationId === conversation.id ? 'true' : undefined}
                      aria-label={`${conversation.title}. ${conversation.preview || 'No messages yet'}`}
                      title={sidebarCollapsed ? conversation.title : undefined}
                      onClick={() => {
                        onConversationSelect(conversation)
                        onScreenChange('chat')
                      }}
                    >
                      <span className="conversation-row-title">{conversation.title}</span>
                      <span className="conversation-row-preview">
                        {conversation.preview || 'No messages yet'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="conversation-pin-button"
                      aria-label={`${conversation.pinned ? 'Unpin' : 'Pin'} ${conversation.title}`}
                      aria-pressed={conversation.pinned}
                      onClick={() => void setConversationPinned(conversation, !conversation.pinned)}
                    >
                      {conversation.pinned ? 'Pinned' : 'Pin'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </aside>

      <div className="app-main">
        <header className="app-topbar" aria-label="Persistent application controls">
          <div className="app-topbar-actions">
            {actions}
            <button
              type="button"
              className="command-palette-trigger"
              aria-label="Open command palette"
              aria-keyshortcuts="Control+K"
              title="Ctrl+K"
              onClick={(event) => openCommandPalette(event.currentTarget)}
            >
              Commands <kbd>Ctrl+K</kbd>
            </button>
          </div>
          <div className="kill-switch-control">
            <span
              className={`kill-switch-state${isKillSwitchEnabled ? ' engaged' : ''}`}
              aria-hidden="true"
            />
            <span className="kill-switch-label">
              Safety {policyState ? (isKillSwitchEnabled ? 'engaged' : 'active') : 'unavailable'}
            </span>
            <button
              type="button"
              className={`kill-switch-button${isKillSwitchEnabled ? ' is-engaged' : ''}`}
              aria-label={isKillSwitchEnabled ? 'Re-enable actions' : 'Engage kill switch'}
              aria-pressed={isKillSwitchEnabled}
              disabled={!policyState || isUpdatingPolicy}
              onClick={() => void updateKillSwitch()}
            >
              {isUpdatingPolicy
                ? 'Updating safety'
                : isKillSwitchEnabled
                  ? 'Re-enable actions'
                  : 'Engage kill switch'}
            </button>
            {policyError && <span className="kill-switch-error">{policyError}</span>}
          </div>
        </header>
        <section className="orbital-status-strip" aria-label="System status">
          <div className="orbital-status-summary" role="status" aria-live="polite">
            {orbitalStatusAvailable && orbitalStatus
              ? formatOrbitalStatusText(orbitalStatus)
              : ORBITAL_STATUS_UNAVAILABLE_TEXT}
          </div>
          <div
            className={`orbital-microphone-indicator${orbitalStatus?.microphoneMuted ? ' is-muted' : ''}`}
            aria-label={`Microphone: ${orbitalStatus ? formatOrbitalMicrophoneLabel(orbitalStatus.microphoneStatus) : ORBITAL_STATUS_UNAVAILABLE_TEXT}`}
          >
            Microphone:{' '}
            {orbitalStatus
              ? formatOrbitalMicrophoneLabel(orbitalStatus.microphoneStatus)
              : ORBITAL_STATUS_UNAVAILABLE_TEXT}
          </div>
          {orbitalStatus && (
            <details className="orbital-provider-details">
              <summary>Provider status</summary>
              <ul>
                {orbitalStatus.providers.map((provider) => (
                  <li key={provider.provider}>
                    <span>{formatOrbitalProviderLabel(provider.provider)}</span>
                    <span>{formatOrbitalProviderAvailability(provider)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {orbitalStatusAvailable && orbitalStateHasError && (
            <button
              type="button"
              className="orbital-dismiss-error"
              onClick={() => void dismissOrbitalError()}
            >
              {ORBITAL_DISMISS_ERROR_TEXT}
            </button>
          )}
          {orbitalActionError && <span className="orbital-action-error">{orbitalActionError}</span>}
        </section>
        <div className="app-screen-content">
          {activeScreen === 'home' ? (
            <OrbitalHome
              snapshot={orbitalStatusAvailable ? orbitalStatus : null}
              onScreenChange={onScreenChange}
            />
          ) : (
            children
          )}
        </div>
      </div>
      {commandPaletteOpen && (
        <div
          className="command-palette-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCommandPalette()
          }}
        >
          <section
            ref={commandPaletteDialogRef}
            className="command-palette-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onKeyDown={trapCommandPaletteTab}
          >
            <header className="command-palette-header">
              <h2>Command palette</h2>
              <button
                type="button"
                className="command-palette-close"
                aria-label="Close command palette"
                onClick={() => closeCommandPalette()}
              >
                Close
              </button>
            </header>
            <label htmlFor="command-palette-search">Filter commands</label>
            <input
              ref={commandPaletteInputRef}
              id="command-palette-search"
              type="search"
              autoComplete="off"
              value={commandPaletteQuery}
              onChange={(event) => setCommandPaletteQuery(event.currentTarget.value)}
            />
            {filteredPaletteActions.length > 0 ? (
              <ul className="command-palette-list" aria-label="Available commands">
                {filteredPaletteActions.map((action) => (
                  <li key={action.id}>
                    <button
                      type="button"
                      data-command-id={action.id}
                      onClick={() => runCommandPaletteAction(action)}
                    >
                      <span>{action.label}</span>
                      <small>{action.hint}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="command-palette-empty" role="status">
                No commands match this search.
              </p>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

export default AppShell
