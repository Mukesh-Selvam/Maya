import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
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

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId
    onConversationSelectRef.current = onConversationSelect
  }, [activeConversationId, onConversationSelect])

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
        ]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, 500)
        createdDuringInitialLoadRef.current.clear()
        setConversations(merged)
        if (!merged.some(({ id }) => id === activeConversationIdRef.current)) {
          onConversationSelectRef.current(merged[0] ?? null)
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
        [created, ...current.filter(({ id }) => id !== created.id)].slice(0, 500)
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
              <p className="sidebar-empty-state">Loading conversations...</p>
            ) : conversationError ? (
              <p className="sidebar-error">{conversationError}</p>
            ) : conversations.length === 0 ? (
              <p className="sidebar-empty-state">
                {searchActive ? 'No matching conversations.' : 'No conversations yet'}
              </p>
            ) : (
              <ul className="conversation-list">
                {conversations.map((conversation) => (
                  <li key={conversation.id}>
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
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </aside>

      <div className="app-main">
        <header className="app-topbar" aria-label="Persistent application controls">
          <div className="app-topbar-actions">{actions}</div>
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
    </div>
  )
}

export default AppShell
