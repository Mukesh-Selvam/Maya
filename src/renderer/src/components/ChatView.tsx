import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, FormEvent, KeyboardEvent } from 'react'
import { CONVERSATION_LIMITS } from '../../../shared/conversation'
import type {
  ConversationChatRequest,
  ConversationBranch,
  ConversationBranchOperation,
  ConversationMessage,
  ConversationSummary
} from '../../../shared/conversation'
import type { GatewayModel, OpenAICompatibleEndpointView } from '../../../shared/gateway'
import type { ApprovalRequest, PolicyState } from '../../../shared/policy'
import ApprovalCard from './ApprovalCard'
import ChatMarkdown from './ChatMarkdown'
import { makeChatTextVisible } from './chat-markdown'

const MESSAGE_COLLAPSE_THRESHOLD = 2_000
const ASSISTANT_ROLE = 'assistant'

interface ChatViewProps {
  isActive: boolean
  conversationId: string | null
  conversation: ConversationSummary | null
  onConversationSelect: (conversation: ConversationSummary | null) => void
  onConversationListChanged: () => void
  onScreenChange: (screen: 'brain' | 'gateway') => void
}

interface ActiveRequest {
  requestId: string
  messageId: string
  conversationId: string
  provider: GatewayModel['provider']
  providerName: string
  terminal: boolean
  branchConversationId?: string
}

function providerLabel(model: GatewayModel): string {
  return model.provider === 'openai-compatible' ? 'OpenAI-compatible provider' : 'Google Gemini'
}

function safeTextPrefix(value: string, maximum: number): string {
  const prefix = value.slice(0, maximum)
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix
}

function normalizeProviderText(value: string, maximum: number): string {
  const escaped = Array.from(safeTextPrefix(value, maximum), (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(character)
    ) {
      return `\\u${codePoint.toString(16).padStart(4, '0')}`
    }
    return character
  }).join('')
  return safeTextPrefix(escaped, maximum)
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? normalizeProviderText(error.message, 256)
    : 'The request could not be completed.'
}

function ConversationMessageView({
  message,
  onCopy,
  onCopyCode,
  onOpenLink,
  onEditAndResend,
  onRegenerate
}: {
  message: ConversationMessage
  onCopy: (message: ConversationMessage) => void
  onCopyCode: (code: string) => void
  onOpenLink: (url: string, linkText: string) => void
  onEditAndResend: (message: ConversationMessage) => void
  onRegenerate: (message: ConversationMessage) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const isLong = message.content.length > MESSAGE_COLLAPSE_THRESHOLD
  const content =
    isLong && !expanded
      ? `${message.content.slice(0, MESSAGE_COLLAPSE_THRESHOLD)}\n...`
      : message.content
  const shouldFormat = message.completion === 'complete' && (!isLong || expanded)
  const completionLabel =
    message.completion === 'stopped'
      ? 'Stopped'
      : message.completion === 'incomplete'
        ? 'Incomplete'
        : null

  return (
    <article className={`chat-message-card ${message.role}`} data-testid="chat-message">
      <header className="chat-message-heading">
        <span>{message.role === 'user' ? 'You' : 'ORBIT'}</span>
        <div className="chat-message-actions">
          {completionLabel && <span className="chat-completion-label">{completionLabel}</span>}
          <button
            type="button"
            className="chat-copy-button"
            aria-label={`Copy message from ${message.role === 'user' ? 'you' : 'ORBIT'}`}
            onClick={() => onCopy(message)}
          >
            Copy
          </button>
          {message.role === 'user' && message.completion === 'complete' && (
            <button
              type="button"
              className="chat-edit-resend-button"
              aria-label="Edit and resend message"
              onClick={() => onEditAndResend(message)}
            >
              Edit &amp; resend
            </button>
          )}
          {message.role === 'assistant' && message.completion === 'complete' && (
            <button
              type="button"
              className="chat-regenerate-button"
              aria-label="Regenerate response"
              onClick={() => onRegenerate(message)}
            >
              Regenerate
            </button>
          )}
        </div>
      </header>
      <div
        className="chat-message-content"
        {...(message.role === ASSISTANT_ROLE && message.completion === 'complete'
          ? { 'aria-live': 'polite' as const }
          : {})}
      >
        {shouldFormat ? (
          <ChatMarkdown value={content} onCopyCode={onCopyCode} onOpenLink={onOpenLink} />
        ) : (
          makeChatTextVisible(content)
        )}
      </div>
      {isLong && (
        <button
          type="button"
          className="chat-expand-button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? 'Show less' : 'Show full message'}
        </button>
      )}
    </article>
  )
}

const MemoizedConversationMessage = memo(ConversationMessageView)

function ChatView({
  isActive,
  conversationId,
  conversation,
  onConversationSelect,
  onConversationListChanged,
  onScreenChange
}: ChatViewProps): React.JSX.Element {
  const [messages, setMessages] = useState<ConversationMessage[]>([])
  const [branches, setBranches] = useState<ConversationBranch[]>([])
  const [branchOperation, setBranchOperation] = useState<ConversationBranchOperation | null>(null)
  const [branchOperationConversationId, setBranchOperationConversationId] = useState<string | null>(
    null
  )
  const [branchError, setBranchError] = useState('')
  const [draft, setDraft] = useState('')
  const [models, setModels] = useState<GatewayModel[]>([])
  const [compatibleEndpoint, setCompatibleEndpoint] = useState<OpenAICompatibleEndpointView | null>(
    null
  )
  const [isLoadingModels, setIsLoadingModels] = useState(true)
  const [selectedModelId, setSelectedModelId] = useState('')
  const [selectedKeyId, setSelectedKeyId] = useState('')
  const [clipboardPasted, setClipboardPasted] = useState(false)
  const [keys, setKeys] = useState<
    Array<{
      id: string
      label: string
      maskedKey: string
      provider: 'gemini' | 'openai-compatible'
      origin: string | null | undefined
    }>
  >([])
  const [policyState, setPolicyState] = useState<PolicyState | null>(null)
  const [isLoadingMessages, setIsLoadingMessages] = useState(() => Boolean(conversationId))
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false)
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const [isRenaming, setIsRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [titleOverride, setTitleOverride] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const [archivedConversationId, setArchivedConversationId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [copyError, setCopyError] = useState('')
  const [modelError, setModelError] = useState('')
  const [approvalError, setApprovalError] = useState('')
  const [lastSentProvider, setLastSentProvider] = useState('')
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const activeRequestRef = useRef<ActiveRequest | null>(null)
  const conversationIdRef = useRef(conversationId)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  useEffect(() => {
    if (!conversationId) {
      return
    }
    let isMounted = true
    window.orbit.conversations
      .listBranches(conversationId)
      .then((items) => {
        if (isMounted && conversationIdRef.current === conversationId) setBranches(items)
      })
      .catch((loadError: unknown) => {
        if (isMounted && conversationIdRef.current === conversationId) {
          setBranchError(errorMessage(loadError))
        }
      })
    return () => {
      isMounted = false
    }
  }, [conversationId])

  const selectedModel = models.find(({ id }) => id === selectedModelId) ?? null
  const title = titleOverride || conversation?.title || 'Conversation'
  const matchingKeys = selectedModel
    ? keys.filter(
        (key) =>
          key.provider === selectedModel.provider &&
          selectedModel.keyIds.includes(key.id) &&
          (selectedModel.provider !== 'openai-compatible' ||
            key.origin === compatibleEndpoint?.origin)
      )
    : []
  const selectedKey = matchingKeys.find(({ id }) => id === selectedKeyId) ?? matchingKeys[0] ?? null
  const pendingApprovals =
    policyState?.pendingApprovals.filter(({ actionId }) =>
      ['gemini-chat', 'openai-compatible-chat', 'delete', 'clear'].includes(actionId)
    ) ?? []

  useEffect(() => {
    if (!isActive) return
    let isMounted = true
    window.orbit.gateway
      .getModels()
      .then((availableModels) => {
        if (!isMounted) return
        setModels(availableModels)
        setSelectedModelId((current) => {
          if (current && availableModels.some(({ id }) => id === current)) return current
          return availableModels[0]?.id ?? ''
        })
      })
      .catch((modelLoadError: unknown) => {
        if (isMounted) setModelError(errorMessage(modelLoadError))
      })
      .finally(() => {
        if (isMounted) setIsLoadingModels(false)
      })
    window.orbit.gateway
      .getCompatibleEndpoint()
      .then((endpoint) => {
        if (isMounted) setCompatibleEndpoint(endpoint)
      })
      .catch((endpointError: unknown) => {
        if (isMounted) setModelError(errorMessage(endpointError))
      })
    window.orbit.gateway
      .getDashboard()
      .then((dashboard) => {
        if (!isMounted) return
        setKeys(
          dashboard.keys
            .filter((key) => key.status === 'enabled' && key.health === 'healthy')
            .map(({ id, label, maskedKey, provider, origin }) => ({
              id,
              label: safeTextPrefix(label, 64),
              maskedKey,
              provider,
              origin
            }))
        )
      })
      .catch((dashboardError: unknown) => {
        if (isMounted) setModelError(errorMessage(dashboardError))
      })
    return () => {
      isMounted = false
    }
  }, [isActive])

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
      .catch((policyLoadError: unknown) => {
        if (isMounted) setApprovalError(errorMessage(policyLoadError))
      })
    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    if (!conversationId) return
    window.orbit.conversations
      .loadMessages(conversationId, undefined, CONVERSATION_LIMITS.defaultPageSize)
      .then((loadedMessages) => {
        if (!isMounted || conversationIdRef.current !== conversationId) return
        setMessages(loadedMessages)
        setHasEarlierMessages(loadedMessages.length === CONVERSATION_LIMITS.defaultPageSize)
      })
      .catch((loadError: unknown) => {
        if (isMounted && conversationIdRef.current === conversationId) {
          setError(errorMessage(loadError))
        }
      })
      .finally(() => {
        if (isMounted && conversationIdRef.current === conversationId) {
          setIsLoadingMessages(false)
        }
      })
    return () => {
      isMounted = false
      const activeRequest = activeRequestRef.current
      if (activeRequest?.conversationId === conversationId) {
        activeRequestRef.current = null
        void window.orbit.chat.cancel(activeRequest.requestId).catch((cancelError: unknown) => {
          if (mountedRef.current) {
            setError(errorMessage(cancelError))
          } else {
            console.error('Chat cancellation failed after conversation change.', cancelError)
          }
        })
      }
    }
  }, [conversationId])

  useEffect(() => {
    const composer = composerRef.current
    if (!composer) return
    composer.style.height = 'auto'
    composer.style.height = `${Math.min(composer.scrollHeight, 240)}px`
  }, [draft])

  const refreshSelectedConversation = useCallback(async (): Promise<void> => {
    if (!conversationId) return
    const conversations = await window.orbit.conversations.list(true)
    const updated = conversations.find(({ id }) => id === conversationId)
    if (updated) onConversationSelect(updated)
    onConversationListChanged()
  }, [conversationId, onConversationListChanged, onConversationSelect])

  const copyMessage = useCallback(async (message: ConversationMessage): Promise<void> => {
    setCopyError('')
    try {
      await navigator.clipboard.writeText(message.content)
    } catch (copyFailure: unknown) {
      setCopyError(errorMessage(copyFailure))
    }
  }, [])

  const copyCodeBlock = useCallback(async (code: string): Promise<void> => {
    setCopyError('')
    try {
      await navigator.clipboard.writeText(code)
    } catch (copyFailure: unknown) {
      setCopyError(errorMessage(copyFailure))
    }
  }, [])

  const openExternalLink = useCallback(async (url: string, linkText: string): Promise<void> => {
    setError('')
    try {
      await window.orbit.links.openExternal(url, linkText)
    } catch (linkFailure: unknown) {
      setError(errorMessage(linkFailure))
    }
  }, [])

  const loadEarlierMessages = async (): Promise<void> => {
    if (!conversationId || isLoadingEarlier || messages.length === 0) return
    setIsLoadingEarlier(true)
    setError('')
    try {
      const earlier = await window.orbit.conversations.loadMessages(
        conversationId,
        messages[0]?.id,
        CONVERSATION_LIMITS.maxPageSize
      )
      if (conversationIdRef.current !== conversationId) return
      setMessages((current) => [...earlier, ...current])
      setHasEarlierMessages(earlier.length === CONVERSATION_LIMITS.maxPageSize)
    } catch (loadError: unknown) {
      setError(errorMessage(loadError))
    } finally {
      setIsLoadingEarlier(false)
    }
  }

  const prepareEditBranch = (message: ConversationMessage): void => {
    if (!conversationId || isSending) return
    setBranchOperation({ kind: 'edit', sourceMessageId: message.id })
    setBranchOperationConversationId(conversationId)
    setDraft(message.content)
    setError('')
    composerRef.current?.focus()
  }

  const prepareRegenerateBranch = (message: ConversationMessage): void => {
    if (!conversationId || isSending) return
    const messageIndex = messages.findIndex(({ id }) => id === message.id)
    const sourceUserMessage = messages
      .slice(0, messageIndex)
      .reverse()
      .find(({ role }) => role === 'user')
    if (!sourceUserMessage) {
      setError('Load the earlier user message before regenerating this response.')
      return
    }
    setBranchOperation({ kind: 'regenerate', sourceMessageId: message.id })
    setBranchOperationConversationId(conversationId)
    setDraft(sourceUserMessage.content)
    setError('')
    composerRef.current?.focus()
  }

  const handleStreamEvent = (
    activeRequest: ActiveRequest,
    event: Parameters<Parameters<typeof window.orbit.chat.sendMessage>[1]>[0]
  ): void => {
    if (
      event.requestId !== activeRequest.requestId ||
      conversationIdRef.current !== activeRequest.conversationId
    ) {
      return
    }
    if (event.type === 'branch-created') {
      activeRequest.branchConversationId = event.conversationId
      return
    }
    if (event.type === 'delta') {
      setMessages((current) =>
        current.map((message) =>
          message.id === activeRequest.messageId
            ? { ...message, content: message.content + event.text }
            : message
        )
      )
    } else if (event.type === 'reset') {
      setMessages((current) =>
        current.map((message) =>
          message.id === activeRequest.messageId ? { ...message, content: '' } : message
        )
      )
    } else if (event.type === 'done') {
      activeRequest.terminal = true
      setLastSentProvider(activeRequest.providerName)
      setMessages((current) =>
        current.map((message) =>
          message.id === activeRequest.messageId ? { ...message, completion: 'complete' } : message
        )
      )
    } else if (event.type === 'stopped') {
      activeRequest.terminal = true
      setMessages((current) =>
        current.map((message) =>
          message.id === activeRequest.messageId ? { ...message, completion: 'stopped' } : message
        )
      )
    } else if (event.type === 'error') {
      activeRequest.terminal = true
      setError(`${normalizeProviderText(event.message, 256)} (${event.code})`)
      setMessages((current) =>
        current.map((message) =>
          message.id === activeRequest.messageId
            ? { ...message, completion: 'incomplete' }
            : message
        )
      )
    }
  }

  const sendMessage = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const userMessage = draft.trim()
    if (!conversationId || !userMessage || !selectedModel || isSending) return
    if (!selectedKey) {
      setError('Select a configured provider key in Gateway.')
      return
    }

    const host =
      selectedModel.provider === 'openai-compatible'
        ? (compatibleEndpoint?.host ?? 'Loading endpoint')
        : 'generativelanguage.googleapis.com'
    const compatibleDestination = ` at ${normalizeProviderText(host, 255)} (model ${normalizeProviderText(selectedModel.model, 128)})`
    const activeBranchOperation =
      branchOperationConversationId === conversationId ? branchOperation : null
    const activeRequest: ActiveRequest = {
      requestId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      conversationId,
      provider: selectedModel.provider,
      providerName: `${providerLabel(selectedModel)}${compatibleDestination}`,
      terminal: false
    }
    const taskId = crypto.randomUUID()
    const untrustedSources: ConversationChatRequest['untrustedSources'] = clipboardPasted
      ? ['clipboard_string']
      : []
    setClipboardPasted(false)
    activeRequestRef.current = activeRequest
    setDraft('')
    setError('')
    setCopyError('')
    setIsSending(true)
    setLastSentProvider('')
    setMessages((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        conversationId,
        role: 'user',
        content: userMessage,
        source: 'typed',
        completion: 'complete',
        createdAt: new Date().toISOString()
      },
      {
        id: activeRequest.messageId,
        conversationId,
        role: 'assistant',
        content: '',
        source: 'typed',
        completion: 'streaming',
        createdAt: new Date().toISOString()
      }
    ])

    try {
      const base = {
        conversationId,
        requestId: activeRequest.requestId,
        taskId,
        userMessage,
        untrustedSources,
        ...(activeBranchOperation ? { branch: activeBranchOperation } : {})
      }
      const request: ConversationChatRequest =
        selectedModel.provider === 'gemini'
          ? {
              ...base,
              provider: 'gemini',
              keyId: selectedKey.id
            }
          : {
              ...base,
              provider: 'openai-compatible',
              keyId: selectedKey.id,
              modelId: selectedModel.model
            }
      await window.orbit.chat.sendMessage(request, (streamEvent) =>
        handleStreamEvent(activeRequest, streamEvent)
      )
      if (activeRequest.branchConversationId) {
        const updatedBranches = await window.orbit.conversations.listBranches(conversationId)
        setBranches(updatedBranches)
        setBranchError('')
        const createdBranch = updatedBranches.find(
          ({ conversation: branchConversation }) =>
            branchConversation.id === activeRequest.branchConversationId
        )
        if (createdBranch) onConversationSelect(createdBranch.conversation)
        onConversationListChanged()
      } else {
        await refreshSelectedConversation()
      }
    } catch (sendError: unknown) {
      setError(errorMessage(sendError))
      if (!activeRequest.terminal && conversationIdRef.current === conversationId) {
        setMessages((current) =>
          current.map((message) =>
            message.id === activeRequest.messageId
              ? { ...message, completion: 'incomplete' }
              : message
          )
        )
      }
    } finally {
      if (activeRequestRef.current === activeRequest) activeRequestRef.current = null
      if (mountedRef.current) {
        setIsSending(false)
        setIsStopping(false)
        composerRef.current?.focus()
      }
      onConversationListChanged()
    }
  }

  const stopMessage = async (): Promise<void> => {
    const activeRequest = activeRequestRef.current
    if (!activeRequest || isStopping) return
    setIsStopping(true)
    setError('')
    try {
      const cancelled = await window.orbit.chat.cancel(activeRequest.requestId)
      if (!cancelled) setIsStopping(false)
    } catch (cancelError: unknown) {
      setError(errorMessage(cancelError))
      setIsStopping(false)
    }
  }

  const loadConversationListAndSelectFirst = async (): Promise<void> => {
    const available = await window.orbit.conversations.list()
    onConversationSelect(available[0] ?? null)
    onConversationListChanged()
  }

  const renameConversation = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!conversationId || !titleDraft.trim() || busyAction) return
    setBusyAction('rename')
    setError('')
    try {
      const updated = await window.orbit.conversations.rename(conversationId, titleDraft)
      setTitleOverride(updated.title)
      onConversationSelect(updated)
      onConversationListChanged()
      setIsRenaming(false)
    } catch (renameError: unknown) {
      setError(errorMessage(renameError))
    } finally {
      setBusyAction('')
    }
  }

  const archiveConversation = async (): Promise<void> => {
    if (!conversationId || busyAction) return
    setBusyAction('archive')
    setError('')
    try {
      await window.orbit.conversations.archive(conversationId)
      setArchivedConversationId(conversationId)
      await loadConversationListAndSelectFirst()
    } catch (archiveError: unknown) {
      setError(errorMessage(archiveError))
    } finally {
      setBusyAction('')
    }
  }

  const undoArchive = async (): Promise<void> => {
    if (!archivedConversationId || busyAction) return
    setBusyAction('restore')
    setError('')
    try {
      await window.orbit.conversations.restore(archivedConversationId)
      const conversations = await window.orbit.conversations.list(true)
      const restored = conversations.find(({ id }) => id === archivedConversationId) ?? null
      setArchivedConversationId(null)
      onConversationSelect(restored)
      onConversationListChanged()
    } catch (restoreError: unknown) {
      setError(errorMessage(restoreError))
    } finally {
      setBusyAction('')
    }
  }

  const deleteConversation = async (): Promise<void> => {
    if (!conversationId || busyAction) return
    if (
      !window.confirm(`Delete “${title}” and all of its saved messages? This cannot be undone.`)
    ) {
      return
    }
    setBusyAction('delete')
    setError('')
    try {
      await window.orbit.conversations.delete(conversationId)
      await loadConversationListAndSelectFirst()
    } catch (deleteError: unknown) {
      setError(errorMessage(deleteError))
    } finally {
      setBusyAction('')
    }
  }

  const clearAllConversations = async (): Promise<void> => {
    if (busyAction) return
    setBusyAction('clear')
    setError('')
    try {
      const allConversations = await window.orbit.conversations.list(true)
      if (allConversations.length === 0) return
      if (
        !window.confirm(
          `Delete all ${allConversations.length} conversations and their saved messages? This cannot be undone.`
        )
      ) {
        return
      }
      await window.orbit.conversations.clearAll()
      onConversationSelect(null)
      onConversationListChanged()
    } catch (clearError: unknown) {
      setError(errorMessage(clearError))
    } finally {
      setBusyAction('')
    }
  }

  const chooseModel = (modelId: string): void => {
    const next = models.find(({ id }) => id === modelId)
    setSelectedModelId(modelId)
    setLastSentProvider('')
    if (next) {
      setSelectedKeyId(next.keyIds[0] ?? '')
    }
  }

  const submitWithKeyboard = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || !event.ctrlKey) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  const pasteIntoDraft = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    event.preventDefault()
    const textarea = event.currentTarget
    const start = textarea.selectionStart ?? draft.length
    const end = textarea.selectionEnd ?? start
    const pastedText = event.clipboardData.getData('text')
    if (pastedText) setClipboardPasted(true)
    const nextDraft = `${draft.slice(0, start)}${pastedText}${draft.slice(end)}`
    setDraft(safeTextPrefix(nextDraft, CONVERSATION_LIMITS.composerChars))
  }

  const approvalDecision = async (request: ApprovalRequest, approved: boolean): Promise<void> => {
    setBusyApprovalId(request.id)
    setApprovalError('')
    try {
      setPolicyState(
        await window.orbit.policy.respondToApproval(request.id, request.actionHash, approved)
      )
    } catch (decisionError: unknown) {
      setApprovalError(errorMessage(decisionError))
    } finally {
      setBusyApprovalId(null)
    }
  }

  const seenMessageKeys = new Set<string>()
  const messageRenderKeys = messages.map((message, index) => {
    const baseKey = `${message.id}:${message.role}`
    const key = seenMessageKeys.has(baseKey) ? `${baseKey}:${index}` : baseKey
    seenMessageKeys.add(key)
    return key
  })

  return (
    <main className="settings-page conversation-chat-page">
      <header className="chat-page-header">
        <div className="chat-title-area">
          {isRenaming && conversationId ? (
            <form className="chat-rename-form" onSubmit={(event) => void renameConversation(event)}>
              <label htmlFor="conversation-title">Conversation name</label>
              <input
                id="conversation-title"
                value={titleDraft}
                maxLength={CONVERSATION_LIMITS.titleChars}
                onChange={(event) => setTitleDraft(event.currentTarget.value)}
                autoFocus
              />
              <button className="primary-button" type="submit" disabled={!titleDraft.trim()}>
                Save name
              </button>
              <button
                className="secondary-button"
                type="button"
                onClick={() => {
                  setTitleDraft(title)
                  setIsRenaming(false)
                }}
              >
                Cancel
              </button>
            </form>
          ) : (
            <>
              <h1>{conversationId ? title : 'Chat'}</h1>
              <p className="setting-description">History is stored locally without encryption.</p>
            </>
          )}
        </div>
        <div className="chat-conversation-actions">
          {conversationId && (
            <>
              <button
                className="secondary-button"
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => {
                  setTitleDraft(title)
                  setIsRenaming(true)
                }}
              >
                Rename
              </button>
              <button
                className="secondary-button"
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => void archiveConversation()}
              >
                Archive
              </button>
              <button
                className="danger-button"
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => void deleteConversation()}
              >
                Delete
              </button>
            </>
          )}
          <button
            className="secondary-button"
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => void clearAllConversations()}
          >
            Clear all
          </button>
        </div>
      </header>

      {conversationId && branches.length > 0 && (
        <div className="chat-branch-control">
          <label htmlFor="conversation-branch">Conversation branch</label>
          <select
            id="conversation-branch"
            value={
              branches.some(({ conversation: item }) => item.id === conversationId)
                ? conversationId
                : ''
            }
            onChange={(event) => {
              const selected = branches.find(
                ({ conversation: item }) => item.id === event.currentTarget.value
              )
              if (selected) onConversationSelect(selected.conversation)
            }}
          >
            {branches.map((branch, index) => {
              const label =
                branch.kind === null
                  ? `Original conversation: ${branch.conversation.title}`
                  : `Branch ${index}: ${branch.kind === 'edit' ? 'edited' : 'regenerated'} response`
              return (
                <option key={branch.conversation.id} value={branch.conversation.id}>
                  {label}
                </option>
              )
            })}
          </select>
          {branchOperation && branchOperationConversationId === conversationId && (
            <p className="chat-branch-notice" role="status">
              {branchOperation.kind === 'edit'
                ? 'Editing a new branch. The original conversation will remain unchanged.'
                : 'A new response branch will be created. The original conversation will remain unchanged.'}
            </p>
          )}
        </div>
      )}

      {branchError && (
        <p className="error-message" role="alert">
          {branchError}
        </p>
      )}

      {archivedConversationId && (
        <div className="chat-undo-banner">
          <span>Conversation archived.</span>
          <button type="button" className="chat-expand-button" onClick={() => void undoArchive()}>
            Undo
          </button>
        </div>
      )}

      {modelError && (
        <p className="error-message" role="alert">
          {modelError}
        </p>
      )}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {copyError && (
        <p className="error-message" role="alert">
          {copyError}
        </p>
      )}
      {approvalError && (
        <p className="error-message" role="alert">
          {approvalError}
        </p>
      )}

      {pendingApprovals.map((request) => (
        <ApprovalCard
          key={request.id}
          request={request}
          busy={busyApprovalId !== null}
          details={request.details}
          onDecision={(requestId, actionHash, approved) => {
            const current = pendingApprovals.find(({ id }) => id === requestId)
            if (current?.actionHash === actionHash) void approvalDecision(current, approved)
          }}
        />
      ))}

      <section className="chat-thread" aria-label="Conversation messages">
        {isLoadingMessages ? (
          <p className="chat-thread-empty">Loading conversation...</p>
        ) : !conversationId ? (
          <div className="chat-thread-empty">
            <h2>Start a conversation</h2>
            <p>This chat does not run tools yet. Use Brain for plans and tool actions.</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => onScreenChange('brain')}
            >
              Open Brain
            </button>
          </div>
        ) : messages.length === 0 ? (
          <div className="chat-thread-empty">
            <h2>Ask ORBIT a question</h2>
            <p>This chat does not run tools yet. For plans or actions, open the Brain screen.</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => onScreenChange('brain')}
            >
              Open Brain
            </button>
          </div>
        ) : (
          <>
            {hasEarlierMessages && (
              <button
                className="chat-load-earlier"
                type="button"
                disabled={isLoadingEarlier}
                onClick={() => void loadEarlierMessages()}
              >
                {isLoadingEarlier ? 'Loading earlier messages...' : 'Load earlier messages'}
              </button>
            )}
            {messages.map((message, index) => (
              <MemoizedConversationMessage
                key={messageRenderKeys[index]}
                message={message}
                onCopy={copyMessage}
                onCopyCode={copyCodeBlock}
                onOpenLink={openExternalLink}
                onEditAndResend={prepareEditBranch}
                onRegenerate={prepareRegenerateBranch}
              />
            ))}
            {isSending && <p className="chat-stream-status">Generating response...</p>}
          </>
        )}
      </section>

      <section className="chat-composer-section" aria-label="Message composer">
        {isLoadingModels ? (
          <p className="chat-model-empty">Loading configured models...</p>
        ) : models.length === 0 ? (
          <div className="chat-model-empty">
            <p>Add a model provider to start</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => onScreenChange('gateway')}
            >
              Open Gateway
            </button>
          </div>
        ) : (
          <>
            <div className="chat-provider-row">
              {selectedModel && (
                <div
                  className="chat-selected-model-chip"
                  role="group"
                  aria-label="Selected provider and model"
                >
                  <span>{providerLabel(selectedModel)}</span>
                  <span>{normalizeProviderText(selectedModel.model, 128)}</span>
                </div>
              )}
              <label className="chat-model-picker">
                Model
                <select
                  aria-label="Model"
                  value={selectedModelId}
                  onChange={(event) => chooseModel(event.currentTarget.value)}
                  disabled={isSending}
                >
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {normalizeProviderText(model.model, 128)}
                    </option>
                  ))}
                </select>
              </label>
              {selectedModel && (
                <div className="chat-provider-indicator">
                  <span>Provider: {providerLabel(selectedModel)}</span>
                  <span>
                    Host:{' '}
                    {selectedModel.provider === 'openai-compatible'
                      ? compatibleEndpoint
                        ? normalizeProviderText(compatibleEndpoint.host, 255)
                        : 'Loading endpoint'
                      : 'generativelanguage.googleapis.com'}
                  </span>
                  <span>Model ID: {normalizeProviderText(selectedModel.model, 128)}</span>
                  <span className="chat-privacy-note">
                    Prompts are sent to the selected provider. Free tiers may log or train on them.
                  </span>
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => onScreenChange('gateway')}
                  >
                    Review provider consent
                  </button>
                  {matchingKeys.length > 1 && (
                    <label className="chat-key-picker">
                      {providerLabel(selectedModel)} key
                      <select
                        aria-label={`${providerLabel(selectedModel)} key`}
                        value={selectedKey?.id ?? ''}
                        onChange={(event) => setSelectedKeyId(event.currentTarget.value)}
                      >
                        {matchingKeys.map((key) => (
                          <option key={key.id} value={key.id}>
                            {normalizeProviderText(key.label, 64)} · {key.maskedKey}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}
              {lastSentProvider && (
                <span className="chat-sent-indicator">Sent to {lastSentProvider}</span>
              )}
            </div>
            <form className="chat-composer-form" onSubmit={(event) => void sendMessage(event)}>
              <label className="chat-composer-label" htmlFor="chat-composer">
                Message
              </label>
              <textarea
                id="chat-composer"
                ref={composerRef}
                value={draft}
                rows={1}
                maxLength={CONVERSATION_LIMITS.composerChars}
                placeholder="Write a message"
                aria-describedby="chat-composer-hint"
                onChange={(event) =>
                  setDraft(
                    safeTextPrefix(event.currentTarget.value, CONVERSATION_LIMITS.composerChars)
                  )
                }
                onKeyDown={submitWithKeyboard}
                onPaste={pasteIntoDraft}
              />
              <div className="chat-composer-footer">
                <p id="chat-composer-hint" className="chat-composer-hint">
                  <span>Ctrl+Enter to send</span>
                  <span aria-label="Character count">
                    {draft.length.toLocaleString('en-US')} /{' '}
                    {CONVERSATION_LIMITS.composerChars.toLocaleString('en-US')} characters
                  </span>
                </p>
                <div className="chat-composer-actions">
                  {branchOperation && branchOperationConversationId === conversationId && (
                    <button
                      className="secondary-button"
                      type="button"
                      disabled={isSending}
                      onClick={() => {
                        setBranchOperation(null)
                        setBranchOperationConversationId(null)
                        setDraft('')
                      }}
                    >
                      Cancel branch edit
                    </button>
                  )}
                  <button
                    className="chat-attach-button"
                    type="button"
                    aria-label="Attach, Soon"
                    title="Soon"
                    disabled
                  >
                    <span>Attach</span>
                    <span className="chat-attach-soon">Soon</span>
                  </button>
                  {isSending ? (
                    <button
                      className="danger-button"
                      type="button"
                      disabled={isStopping}
                      onClick={() => void stopMessage()}
                    >
                      {isStopping ? 'Stopping...' : 'Stop'}
                    </button>
                  ) : (
                    <button
                      className="primary-button"
                      type="submit"
                      disabled={
                        !conversationId ||
                        isLoadingMessages ||
                        !draft.trim() ||
                        !selectedModel ||
                        !selectedKey ||
                        busyAction !== ''
                      }
                    >
                      {branchOperation && branchOperationConversationId === conversationId
                        ? branchOperation.kind === 'edit'
                          ? 'Create edited branch'
                          : 'Regenerate in branch'
                        : 'Send'}
                    </button>
                  )}
                </div>
              </div>
            </form>
          </>
        )}
      </section>
    </main>
  )
}

export default ChatView
