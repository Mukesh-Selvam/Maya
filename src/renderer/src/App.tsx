import Settings from './components/Settings'
import Gateway from './components/Gateway'
import { useState } from 'react'
import { useEffect } from 'react'
import Tools from './components/Tools'
import Timeline from './components/Timeline'
import Brain from './components/Brain'
import Memory from './components/Memory'
import CodeAgent from './components/CodeAgent'
import type { VoiceState } from '../../shared/voice'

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
  return (
    <p className="setting-description" aria-live="polite">
      {caption ? `ORBIT says: ${caption}` : ''}
    </p>
  )
}

function App(): React.JSX.Element {
  const [page, setPage] = useState<
    'brain' | 'memory' | 'gateway' | 'tools' | 'timeline' | 'settings' | 'code-agent'
  >('gateway')
  return (
    <>
      <nav className="app-navigation" aria-label="Main navigation">
        <span className="app-wordmark">ORBIT</span>
        <button
          type="button"
          className={page === 'brain' ? 'active' : ''}
          aria-current={page === 'brain' ? 'page' : undefined}
          onClick={() => setPage('brain')}
        >
          Brain
        </button>
        <button
          type="button"
          className={page === 'memory' ? 'active' : ''}
          aria-current={page === 'memory' ? 'page' : undefined}
          onClick={() => setPage('memory')}
        >
          Memory
        </button>
        <button
          type="button"
          className={page === 'tools' ? 'active' : ''}
          aria-current={page === 'tools' ? 'page' : undefined}
          onClick={() => setPage('tools')}
        >
          Tools
        </button>
        <button
          type="button"
          className={page === 'code-agent' ? 'active' : ''}
          aria-current={page === 'code-agent' ? 'page' : undefined}
          onClick={() => setPage('code-agent')}
        >
          Code Agent
        </button>
        <button
          type="button"
          className={page === 'timeline' ? 'active' : ''}
          aria-current={page === 'timeline' ? 'page' : undefined}
          onClick={() => setPage('timeline')}
        >
          Timeline
        </button>
        <button
          type="button"
          className={page === 'gateway' ? 'active' : ''}
          aria-current={page === 'gateway' ? 'page' : undefined}
          onClick={() => setPage('gateway')}
        >
          Gateway
        </button>
        <button
          type="button"
          className={page === 'settings' ? 'active' : ''}
          aria-current={page === 'settings' ? 'page' : undefined}
          onClick={() => setPage('settings')}
        >
          Settings
        </button>
        <VoiceControl />
      </nav>
      <LiveCaption />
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
    </>
  )
}

export default App
