import Settings from './components/Settings'
import Gateway from './components/Gateway'
import { useState } from 'react'
import { useEffect } from 'react'
import Tools from './components/Tools'
import Timeline from './components/Timeline'
import Brain from './components/Brain'
import Memory from './components/Memory'
import CodeAgent from './components/CodeAgent'
import AppShell, { type AppScreen } from './components/AppShell'
import ChatView from './components/ChatView'
import type { VoiceState } from '../../shared/voice'
import type { ConversationSummary } from '../../shared/conversation'

function VoiceControl(): React.JSX.Element {
  const [state, setState] = useState<VoiceState | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let receivedUpdate = false
    const unsubscribe = window.orbit.voice.onStateChanged((nextState) => {
      receivedUpdate = true
      setState(nextState)
    })
    window.orbit.voice
      .getState()
      .then((currentState) => {
        if (!receivedUpdate) setState(currentState)
      })
      .catch((stateError: unknown) => {
        setError(stateError instanceof Error ? stateError.message : 'Microphone state unavailable.')
      })
    return unsubscribe
  }, [])

  const toggle = async (): Promise<void> => {
    if (!state) return
    setError('')
    try {
      setState(await window.orbit.voice.setMuted(!state.muted))
    } catch (toggleError: unknown) {
      setError(toggleError instanceof Error ? toggleError.message : 'Microphone toggle failed.')
    }
  }

  return (
    <button
      type="button"
      className="secondary-button"
      aria-pressed={state ? !state.muted : false}
      aria-label={
        state?.muted
          ? 'Microphone muted. Unmute microphone'
          : `Microphone ${state?.status ?? 'unavailable'}. Mute microphone`
      }
      title={error || state?.message || 'Microphone status'}
      disabled={state === null}
      onClick={() => void toggle()}
    >
      {state?.status === 'listening'
        ? 'Mic active'
        : state?.status === 'starting'
          ? 'Mic starting'
          : state?.status === 'restarting'
            ? 'Mic restarting'
            : state?.status === 'failed'
              ? 'Mic unavailable'
              : 'Mic muted'}
    </button>
  )
}

function LiveCaption(): React.JSX.Element {
  const [caption, setCaption] = useState('')
  useEffect(() => window.orbit.voice.onCaption(setCaption), [])
  return <p className="setting-description">{caption ? `ORBIT says: ${caption}` : ''}</p>
}

function App(): React.JSX.Element {
  const [page, setPage] = useState<AppScreen>('chat')
  const [conversationListRevision, setConversationListRevision] = useState(0)
  const [activeConversation, setActiveConversation] = useState<ConversationSummary | null>(null)
  const activeConversationId = activeConversation?.id ?? null

  return (
    <AppShell
      activeScreen={page}
      onScreenChange={setPage}
      activeConversationId={activeConversationId}
      onConversationSelect={setActiveConversation}
      conversationListRevision={conversationListRevision}
      actions={<VoiceControl />}
    >
      <LiveCaption />
      <div hidden={page !== 'chat'}>
        <ChatView
          key={activeConversationId ?? 'new-chat'}
          isActive={page === 'chat'}
          conversationId={activeConversationId}
          conversation={activeConversation}
          onConversationSelect={setActiveConversation}
          onConversationListChanged={() => setConversationListRevision((revision) => revision + 1)}
          onScreenChange={setPage}
        />
      </div>
      <div hidden={page !== 'brain'}>
        <Brain />
      </div>
      <div hidden={page !== 'memory'}>
        <Memory />
      </div>
      <div hidden={page !== 'gateway'}>
        <Gateway />
      </div>
      <div hidden={page !== 'settings'}>
        <Settings />
      </div>
      <div hidden={page !== 'tools'}>
        <Tools />
      </div>
      <div hidden={page !== 'code-agent'}>
        <CodeAgent />
      </div>
      <div hidden={page !== 'timeline'}>
        <Timeline />
      </div>
    </AppShell>
  )
}

export default App
