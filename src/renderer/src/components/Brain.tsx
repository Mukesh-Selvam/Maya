import { useState } from 'react'
import { useEffect } from 'react'
import type { FormEvent } from 'react'
import type { BrainPlan, BrainProgressEvent } from '../../../shared/brain'
import type { VoiceTranscript } from '../../../shared/voice'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
}

interface PendingClarification {
  request: string
  source: 'typed' | 'voice'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.'
}

function Brain(): React.JSX.Element {
  const [prompt, setPrompt] = useState('')
  const [promptSource, setPromptSource] = useState<'typed' | 'voice'>('typed')
  const [heardTranscript, setHeardTranscript] = useState<VoiceTranscript | null>(null)
  const [reviewedTranscript, setReviewedTranscript] = useState('')
  const [voiceCaption, setVoiceCaption] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(
    null
  )
  const [plan, setPlan] = useState<BrainPlan | null>(null)
  const [progress, setProgress] = useState<BrainProgressEvent[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const unsubscribeTranscript = window.orbit.voice.onTranscript((transcript) => {
      setHeardTranscript(transcript)
      setReviewedTranscript(transcript.text)
    })
    const unsubscribeCaption = window.orbit.voice.onCaption(setVoiceCaption)
    return () => {
      unsubscribeTranscript()
      unsubscribeCaption()
    }
  }, [])

  const appendAssistantText = (messageId: string, text: string): void => {
    setMessages((current) =>
      current.map((message) =>
        message.id === messageId ? { ...message, text: message.text + text } : message
      )
    )
  }

  const submitRequest = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const userText = prompt.trim()
    if (!userText || busy) return

    const requestId = crypto.randomUUID()
    const fullPrompt = pendingClarification
      ? `${pendingClarification.request}\n\nClarification: ${userText}`
      : userText
    const source = pendingClarification?.source ?? promptSource
    setPrompt('')
    setPromptSource('typed')
    setError('')
    setBusy(true)
    setPlan(null)
    setProgress([])
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: 'user', text: userText }
    ])
    setPendingClarification(null)

    try {
      const request = { requestId, prompt: fullPrompt, source }
      const route = await window.orbit.brain.route(request)
      if (route.intent === 'cancelled') {
        setMessages((current) => [
          ...current,
          { id: crypto.randomUUID(), role: 'assistant', text: 'Voice interaction cancelled.' }
        ])
      } else if (route.intent === 'clarification') {
        setPendingClarification({ request: fullPrompt, source })
        setMessages((current) => [
          ...current,
          { id: crypto.randomUUID(), role: 'assistant', text: route.question }
        ])
      } else if (route.intent === 'chat') {
        setMessages((current) => [...current, { id: requestId, role: 'assistant', text: '' }])
        await window.orbit.brain.chat(request, (progressEvent) => {
          if (progressEvent.type === 'chat-delta') {
            appendAssistantText(progressEvent.requestId, progressEvent.text)
          } else if (progressEvent.type === 'chat-reset') {
            setMessages((current) =>
              current.map((message) =>
                message.id === progressEvent.requestId ? { ...message, text: '' } : message
              )
            )
          } else if (progressEvent.type === 'chat-error') {
            setError(progressEvent.message)
          } else if (progressEvent.type === 'chat-cancelled') {
            setMessages((current) => [
              ...current,
              {
                id: crypto.randomUUID(),
                role: 'assistant',
                text: 'Voice interaction cancelled.'
              }
            ])
          }
        })
      } else {
        setPlan(route.plan)
        setMessages((current) => [
          ...current,
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            text: 'I prepared a plan for review. Nothing will run until you choose Run plan.'
          }
        ])
      }
    } catch (routeError) {
      setError(errorMessage(routeError))
    } finally {
      setBusy(false)
    }
  }

  const startPlan = async (): Promise<void> => {
    if (!plan || busy) return
    setError('')
    setProgress([])
    setBusy(true)
    try {
      await window.orbit.brain.runPlan(plan.id, (event) => {
        setProgress((current) => [...current, event])
        if (event.type === 'run-completed') {
          setPlan(null)
          setMessages((current) => [
            ...current,
            {
              id: crypto.randomUUID(),
              role: 'assistant',
              text: 'Plan completed and saved to episodic memory.'
            }
          ])
        } else if (event.type === 'run-cancelled') {
          setPlan(null)
          setMessages((current) => [
            ...current,
            {
              id: crypto.randomUUID(),
              role: 'assistant',
              text: 'Plan cancelled. Completed steps were not rolled back.'
            }
          ])
        } else if (event.type === 'run-failed') {
          setPlan(null)
        }
      })
    } catch (runError) {
      setError(errorMessage(runError))
    } finally {
      setBusy(false)
    }
  }

  const cancelPlan = async (): Promise<void> => {
    if (!plan) return
    setError('')
    try {
      await window.orbit.brain.cancelPlan(plan.id)
    } catch (cancelError) {
      setError(errorMessage(cancelError))
    }
  }

  return (
    <main className="settings-page brain-page">
      <header className="page-header">
        <span className="eyebrow">ORBIT / BRAIN</span>
        <h1>What can I help with?</h1>
        <p className="page-description">
          Typed requests use a configured online provider. Tool plans are shown before running, and
          every step still passes through the permission policy.
        </p>
      </header>

      <section className="brain-conversation" aria-label="Conversation">
        {messages.length === 0 ? (
          <div className="brain-empty">
            <span className="eyebrow">ONLINE MODEL</span>
            <p>
              Ask a question, request a tool action, or describe a goal that needs several steps.
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <article className={`brain-message ${message.role}`} key={message.id}>
              <span className="eyebrow">{message.role === 'user' ? 'YOU' : 'ORBIT'}</span>
              <p aria-live={message.role === 'assistant' && !busy ? 'polite' : 'off'}>
                {message.text || (busy ? 'Thinking…' : '')}
              </p>
            </article>
          ))
        )}
      </section>
      <p className="setting-description">{voiceCaption ? `ORBIT says: ${voiceCaption}` : ''}</p>

      {plan && (
        <section className="settings-section brain-plan" aria-labelledby="plan-title">
          <div className="section-heading">
            <div>
              <span className="eyebrow">REVIEW BEFORE RUNNING</span>
              <h2 id="plan-title">{plan.title}</h2>
            </div>
            <span className="health-pill">
              {plan.steps.length} step{plan.steps.length === 1 ? '' : 's'}
            </span>
          </div>
          <ol className="brain-plan-list">
            {plan.steps.map((step, index) => (
              <li key={`${step.toolName}-${index}`}>
                <div className="brain-plan-step-heading">
                  <strong>
                    {index + 1}. {step.purpose}
                  </strong>
                  <span className={`tier-badge tier-${step.tier}`}>Tier {step.tier}</span>
                </div>
                <p className="setting-description">
                  {step.actionName} — {step.description}
                </p>
                <pre>{JSON.stringify(step.parameters, null, 2)}</pre>
              </li>
            ))}
          </ol>
          <p className="setting-description">
            Tier 2 and Tier 3 actions still require separate on-screen approval. Cancelling stops
            future steps; it does not undo actions already completed.
          </p>
          <div className="brain-plan-actions">
            <button
              type="button"
              className="primary-button"
              disabled={busy}
              onClick={() => void startPlan()}
            >
              Run plan
            </button>
            {busy && (
              <button type="button" className="danger-button" onClick={() => void cancelPlan()}>
                Cancel
              </button>
            )}
          </div>
        </section>
      )}

      {heardTranscript && (
        <section className="settings-section" aria-labelledby="transcript-review-title">
          <div className="section-heading">
            <div>
              <span className="eyebrow">VOICE / REVIEW FIRST</span>
              <h2 id="transcript-review-title">Heard transcript</h2>
            </div>
          </div>
          <label htmlFor="voice-transcript" className="setting-title">
            Correct the words before ORBIT routes this request.
          </label>
          <textarea
            id="voice-transcript"
            value={reviewedTranscript}
            maxLength={19_000}
            rows={3}
            onChange={(event) => setReviewedTranscript(event.target.value)}
          />
          <div className="brain-plan-actions">
            <button
              type="button"
              className="primary-button"
              disabled={!reviewedTranscript.trim() || busy}
              onClick={() => {
                setPrompt(reviewedTranscript)
                setPromptSource('voice')
                setHeardTranscript(null)
              }}
            >
              Use reviewed transcript
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setHeardTranscript(null)
                setReviewedTranscript('')
              }}
            >
              Discard
            </button>
          </div>
        </section>
      )}

      {progress.length > 0 && (
        <section className="settings-section brain-progress">
          <div className="section-heading">
            <div>
              <span className="eyebrow">LIVE PROGRESS</span>
              <h2>Plan execution</h2>
            </div>
          </div>
          <ol>
            {progress.map((event, index) => (
              <li key={`${event.type}-${index}`}>
                {event.type === 'step-started' &&
                  `Running step ${event.step} of ${event.total}: ${event.purpose}`}
                {event.type === 'step-succeeded' &&
                  `Completed step ${event.step} of ${event.total}: ${event.purpose}`}
                {event.type === 'run-completed' && 'All steps completed.'}
                {event.type === 'run-cancelled' && 'Cancellation acknowledged.'}
                {event.type === 'run-failed' && `Stopped: ${event.message}`}
              </li>
            ))}
          </ol>
        </section>
      )}

      <form
        className="settings-section brain-composer"
        onSubmit={(event) => void submitRequest(event)}
      >
        <label htmlFor="brain-prompt" className="setting-title">
          {pendingClarification ? 'Answer ORBIT’s clarification' : 'Message ORBIT'}
        </label>
        <textarea
          id="brain-prompt"
          value={prompt}
          maxLength={9_500}
          rows={3}
          placeholder={
            pendingClarification ? 'Add the missing detail…' : 'Ask a question or describe a goal…'
          }
          onChange={(event) => setPrompt(event.target.value)}
        />
        <div className="brain-composer-footer">
          <span className="setting-description">
            Brain uses the configured free / not billed online provider. Requests require on-screen
            approval.
          </span>
          <button type="submit" className="primary-button" disabled={busy || !prompt.trim()}>
            {busy ? 'Working…' : 'Send'}
          </button>
        </div>
        <p className="error-message" role="alert">
          {error}
        </p>
      </form>
    </main>
  )
}

export default Brain
