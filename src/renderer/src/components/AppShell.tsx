import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { ConversationSummary } from '../../../shared/conversation'
import type { PolicyState } from '../../../shared/policy'

export type AppScreen =
  'gateway' | 'brain' | 'memory' | 'tools' | 'code-agent' | 'timeline' | 'settings'

interface AppShellProps {
  activeScreen: AppScreen
  onScreenChange: (screen: AppScreen) => void
  actions?: ReactNode
  children: ReactNode
}

const availableScreens: Array<{ id: AppScreen; label: string }> = [
  { id: 'gateway', label: 'Gateway' },
  { id: 'brain', label: 'Brain' },
  { id: 'memory', label: 'Memory' },
  { id: 'tools', label: 'Tools' },
  { id: 'code-agent', label: 'Code Agent' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'settings', label: 'Settings' }
]

const comingSoonScreens = ['Chat', 'Home', 'Research', 'Scheduler', 'API Studio']

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request could not be completed.'
}

function AppShell({
  activeScreen,
  onScreenChange,
  actions,
  children
}: AppShellProps): React.JSX.Element {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [searchText, setSearchText] = useState('')
  const [searchActive, setSearchActive] = useState(false)
  const [isLoadingConversations, setIsLoadingConversations] = useState(true)
  const [isCreatingConversation, setIsCreatingConversation] = useState(false)
  const [conversationError, setConversationError] = useState('')
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [policyError, setPolicyError] = useState('')
  const [isUpdatingPolicy, setIsUpdatingPolicy] = useState(false)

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
    window.orbit.conversations
      .list()
      .then((current) => {
        if (!isMounted) return
        setConversations(current)
        setActiveConversationId(current[0]?.id ?? null)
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
  }, [])

  const createConversation = async (): Promise<void> => {
    if (isCreatingConversation) return
    setIsCreatingConversation(true)
    setConversationError('')
    try {
      const created = await window.orbit.conversations.create()
      setSearchText('')
      setSearchActive(false)
      setActiveConversationId(created.id)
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
      setActiveConversationId((current) =>
        current && results.some(({ id }) => id === current) ? current : (results[0]?.id ?? null)
      )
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

  return (
    <div className={`orbit-app-shell${sidebarCollapsed ? ' is-collapsed' : ''}`}>
      <aside className="app-sidebar" aria-label="Application sidebar">
        <div className="sidebar-brand">
          <span className="orbit-mark" aria-hidden="true">
            <span />
          </span>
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
                      onClick={() => setActiveConversationId(conversation.id)}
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
        <div className="app-screen-content">{children}</div>
      </div>
    </div>
  )
}

export default AppShell
