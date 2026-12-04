// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatView from '../src/renderer/src/components/ChatView'
import type {
  ChatApi,
  ConversationApi,
  ConversationMessage,
  ConversationStreamEvent,
  ConversationSummary
} from '../src/shared/conversation'
import type { GatewayApi, GatewayDashboard, GatewayModel } from '../src/shared/gateway'
import type { PolicyApi, PolicyState } from '../src/shared/policy'

const conversation: ConversationSummary = {
  id: '98b8892e-fae1-4512-9999-747bd306f50a',
  title: 'A conversation',
  preview: '',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  messageCount: 0
}

const ollamaModel: GatewayModel = {
  id: 'ollama',
  provider: 'ollama',
  model: 'qwen2.5:7b',
  keyIds: [],
  localOnly: true,
  requiresApproval: false
}

const geminiKeyId = 'c5945c9b-e6db-449c-b226-1da159531146'
const compatibleKeyId = 'b8145c9b-e6db-449c-b226-1da159531147'
const geminiModel: GatewayModel = {
  id: 'gemini',
  provider: 'gemini',
  model: 'gemini-2.5-flash',
  keyIds: [geminiKeyId],
  localOnly: false,
  requiresApproval: true
}

const compatibleModel: GatewayModel = {
  id: 'openai-compatible:configured-model',
  provider: 'openai-compatible',
  model: 'configured-model',
  keyIds: [compatibleKeyId],
  localOnly: false,
  requiresApproval: true
}

const compatibleEndpoint = {
  endpointUrl: 'https://provider.example.test/v1',
  origin: 'https://provider.example.test',
  host: 'provider.example.test',
  modelId: 'configured-model',
  freeNotBilled: false,
  inputPriceNanoUsdPerMillion: 100_000,
  outputPriceNanoUsdPerMillion: 200_000
}

const dashboard: GatewayDashboard = {
  keys: [
    {
      id: geminiKeyId,
      provider: 'gemini',
      label: 'Personal',
      maskedKey: '••••••••',
      status: 'enabled',
      health: 'healthy',
      monthlyBudgetNanoUsd: 1_000_000_000,
      monthSpendNanoUsd: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastValidatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      id: compatibleKeyId,
      provider: 'openai-compatible',
      origin: compatibleEndpoint.origin,
      label: 'Compatible test key',
      maskedKey: '••••••••',
      status: 'enabled',
      health: 'healthy',
      monthlyBudgetNanoUsd: 1_000_000_000,
      monthSpendNanoUsd: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastValidatedAt: '2026-01-01T00:00:00.000Z'
    }
  ],
  requests: [],
  dailyCosts: [],
  costByProvider: [],
  costByTool: [],
  costByKey: [],
  ollamaHealth: 'available'
}

const emptyPolicy: PolicyState = { killSwitchEnabled: false, pendingApprovals: [] }

function makeMessage(
  content: string,
  overrides: Partial<ConversationMessage> = {}
): ConversationMessage {
  return {
    id: 'a2c15a86-e0d1-4f89-9d3e-131d36a63977',
    conversationId: conversation.id,
    role: 'assistant',
    content,
    source: 'typed',
    completion: 'complete',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function renderChat({
  models = [ollamaModel],
  messages = [],
  summaries = [conversation],
  endpoint = null,
  policyState = emptyPolicy
}: {
  models?: GatewayModel[]
  messages?: ConversationMessage[]
  summaries?: ConversationSummary[]
  endpoint?: typeof compatibleEndpoint | null
  policyState?: PolicyState
} = {}): {
  sendMessage: ReturnType<typeof vi.fn<ChatApi['sendMessage']>>
  cancel: ReturnType<typeof vi.fn<ChatApi['cancel']>>
  rename: ReturnType<typeof vi.fn<ConversationApi['rename']>>
  list: ReturnType<typeof vi.fn<ConversationApi['list']>>
  archive: ReturnType<typeof vi.fn<ConversationApi['archive']>>
  restore: ReturnType<typeof vi.fn<ConversationApi['restore']>>
  deleteConversation: ReturnType<typeof vi.fn<ConversationApi['delete']>>
  clearAll: ReturnType<typeof vi.fn<ConversationApi['clearAll']>>
  onConversationSelect: ReturnType<typeof vi.fn>
  onConversationListChanged: ReturnType<typeof vi.fn>
  onScreenChange: ReturnType<typeof vi.fn>
  container: HTMLElement
} {
  const sendMessage = vi.fn<ChatApi['sendMessage']>(async (request, onEvent) => {
    onEvent({ requestId: request.requestId, type: 'delta', text: 'Assistant answer' })
    onEvent({ requestId: request.requestId, type: 'done' })
  })
  const cancel = vi.fn<ChatApi['cancel']>(async () => true)
  const rename = vi.fn<ConversationApi['rename']>(async (id, title) => ({
    ...conversation,
    id,
    title: title.trim()
  }))
  const clearAll = vi.fn<ConversationApi['clearAll']>(async () => undefined)
  const onConversationSelect = vi.fn()
  const onConversationListChanged = vi.fn()
  const onScreenChange = vi.fn()
  let archived = false
  let deleted = false
  const list = vi.fn<ConversationApi['list']>(async (includeArchived = false) => {
    if (deleted) return []
    if (includeArchived) return summaries
    return archived ? summaries.filter(({ id }) => id !== conversation.id) : summaries
  })
  const archive = vi.fn<ConversationApi['archive']>(async (id) => {
    if (id === conversation.id) archived = true
  })
  const restore = vi.fn<ConversationApi['restore']>(async (id) => {
    if (id === conversation.id) archived = false
  })
  const deleteConversation = vi.fn<ConversationApi['delete']>(async () => {
    deleted = true
  })

  const conversations: Partial<ConversationApi> = {
    list,
    search: vi.fn(async () => summaries),
    create: vi.fn(async () => conversation),
    rename,
    loadMessages: vi.fn(async () => messages),
    archive,
    restore,
    delete: deleteConversation,
    clearAll
  }
  const gateway: Partial<GatewayApi> = {
    getModels: vi.fn(async () => models),
    getDashboard: vi.fn(async () => dashboard),
    getCompatibleEndpoint: vi.fn(async () => endpoint)
  }
  const policy: Partial<PolicyApi> = {
    getState: vi.fn(async () => policyState),
    setKillSwitch: vi.fn(async (enabled) => ({ ...emptyPolicy, killSwitchEnabled: enabled })),
    requestDemoDelete: vi.fn(async () => 'Completed'),
    respondToApproval: vi.fn(async () => emptyPolicy),
    onStateChanged: vi.fn(() => () => undefined)
  }

  Object.defineProperty(window, 'orbit', {
    configurable: true,
    value: {
      conversations,
      gateway,
      policy,
      chat: { sendMessage, cancel }
    }
  })

  const { container } = render(
    <ChatView
      isActive
      conversationId={conversation.id}
      conversation={conversation}
      onConversationSelect={onConversationSelect}
      onConversationListChanged={onConversationListChanged}
      onScreenChange={onScreenChange}
    />
  )

  return {
    sendMessage,
    cancel,
    rename,
    list,
    archive,
    restore,
    deleteConversation,
    clearAll,
    onConversationSelect,
    onConversationListChanged,
    onScreenChange,
    container
  }
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
  vi.restoreAllMocks()
})

describe('ChatView', () => {
  it('defaults to the configured local model and streams a completed response', async () => {
    const { sendMessage } = renderChat()
    const composer = await screen.findByRole('textbox', { name: 'Message' })
    fireEvent.change(composer, { target: { value: 'A local question' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText('Assistant answer')).toBeTruthy()
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      conversationId: conversation.id,
      userMessage: 'A local question',
      provider: 'ollama'
    })
    expect((screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).value).toBe(
      'ollama'
    )
    expect(document.activeElement).toBe(composer)
    expect(screen.getByText('Sent to local Ollama')).toBeTruthy()
  })

  it('shows a real empty model state and links to Brain without inventing a response', async () => {
    const { sendMessage, onScreenChange } = renderChat({ models: [], summaries: [] })
    expect(await screen.findByText('No model connected')).toBeTruthy()
    expect(
      screen.getByText(
        'This chat does not run tools yet. For plans or actions, open the Brain screen.'
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Brain' }))
    expect(onScreenChange).toHaveBeenCalledWith('brain')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('calls the real cancel bridge and marks the persisted partial response stopped', async () => {
    let emitEvent: ((event: ConversationStreamEvent) => void) | null = null
    let completeRequest: (() => void) | null = null
    const { sendMessage, cancel } = renderChat()
    sendMessage.mockImplementation((async (request, onEvent) => {
      emitEvent = onEvent
      await new Promise<void>((resolve) => {
        completeRequest = resolve
      })
      onEvent({ requestId: request.requestId, type: 'stopped' })
    }) satisfies ChatApi['sendMessage'])
    const composer = await screen.findByRole('textbox', { name: 'Message' })
    fireEvent.change(composer, { target: { value: 'Stop this' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(emitEvent).not.toBeNull())
    const requestId = sendMessage.mock.calls[0]?.[0].requestId
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(cancel).toHaveBeenCalledWith(requestId))
    emitEvent?.({ requestId: requestId ?? '', type: 'delta', text: 'Partial response' })
    completeRequest?.()
    expect(await screen.findByText('Stopped')).toBeTruthy()
    expect(screen.getByText('Partial response')).toBeTruthy()
  })

  it('sends only a selected catalog model to its configured provider and displays the provider', async () => {
    const { sendMessage } = renderChat({ models: [ollamaModel, geminiModel] })
    await screen.findByRole('textbox', { name: 'Message' })
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'gemini' }
    })
    expect(screen.getByText('Provider: Google Gemini')).toBeTruthy()
    expect(screen.getByText('Approval required before sending to Google Gemini.')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Cloud question' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await screen.findByText('Sent to Google Gemini')
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      provider: 'gemini',
      keyId: geminiKeyId,
      userMessage: 'Cloud question'
    })
  })

  it('only exposes configured compatible models and routes chat with the model ID and origin-bound key', async () => {
    const { sendMessage } = renderChat({
      models: [ollamaModel, compatibleModel],
      endpoint: compatibleEndpoint
    })
    await screen.findByRole('textbox', { name: 'Message' })
    const picker = screen.getByRole('combobox', { name: 'Model' })
    expect(picker.textContent).toContain('configured-model')

    fireEvent.change(picker, { target: { value: compatibleModel.id } })
    expect(screen.getByText('Provider: OpenAI-compatible provider')).toBeTruthy()
    expect(screen.getByText('Host: provider.example.test')).toBeTruthy()
    expect(screen.getByText('Model ID: configured-model')).toBeTruthy()

    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Compatible question' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(
      await screen.findByText(/Sent to OpenAI-compatible provider at provider\.example\.test/)
    ).toBeTruthy()
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      provider: 'openai-compatible',
      keyId: compatibleKeyId,
      modelId: 'configured-model',
      userMessage: 'Compatible question'
    })
  })

  it('keeps hostile model names as bounded plain text and shows compatible approval details', async () => {
    const hostileModel: GatewayModel = {
      ...compatibleModel,
      id: 'hostile-compatible',
      model: '<img src=x onerror=alert(1)>'.repeat(12)
    }
    const details =
      'Provider: OpenAI-compatible\nHost: provider.example.test\nModel ID: configured-model\nPrompt: private text'
    const approvalState: PolicyState = {
      killSwitchEnabled: false,
      pendingApprovals: [
        {
          id: 'dc4343cb-cb68-4f4d-8a5c-b9e67a27d142',
          taskId: conversation.id,
          actionId: 'openai-compatible-chat',
          actionName: 'Compatible cloud chat',
          description: 'Send this prompt to the configured provider.',
          details,
          tier: 3,
          actionHash: 'a'.repeat(64),
          requestedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    }
    const { container } = renderChat({
      models: [hostileModel],
      endpoint: compatibleEndpoint,
      policyState: approvalState
    })
    await screen.findByRole('textbox', { name: 'Message' })

    expect(screen.getByRole('option', { name: hostileModel.model.slice(0, 128) })).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('.approval-details pre')?.textContent).toBe(details)
    expect(screen.getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(false)
  })

  it('renders hostile content as plain text and escapes bidi controls visibly', async () => {
    const hostile = '<script>alert(1)</script> [link](https://bad.invalid) \u202e'
    const { container } = renderChat({ messages: [makeMessage(hostile)] })
    const content = await screen.findByText(/<script>alert\(1\)<\/script>/)

    expect(content.textContent).toContain('\\u202e')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
  })

  it('announces only completed assistant messages with aria-live', async () => {
    const userMessage = makeMessage('Question', { role: 'user' })
    const completed = makeMessage('Finished response')
    const streaming = makeMessage('Partial response', {
      id: 'b2c15a86-e0d1-4f89-9d3e-131d36a63977',
      completion: 'streaming'
    })
    renderChat({ messages: [userMessage, completed, streaming] })

    await screen.findByText('Finished response')
    expect(screen.getByText('Finished response').getAttribute('aria-live')).toBe('polite')
    expect(screen.getByText('Question').hasAttribute('aria-live')).toBe(false)
    expect(screen.getByText('Partial response').hasAttribute('aria-live')).toBe(false)
  })

  it('caps a 5 MB paste at 100,000 characters and shows the counter', async () => {
    renderChat()
    const composer = await screen.findByRole('textbox', { name: 'Message' })
    const oversizedPaste = 'x'.repeat(5 * 1024 * 1024)
    fireEvent.paste(composer, {
      clipboardData: { getData: () => oversizedPaste }
    })

    expect((composer as HTMLTextAreaElement).value).toHaveLength(100_000)
    const counter = document.getElementById('chat-composer-hint')
    expect(counter?.textContent?.replace(/\D/g, '')).toBe('100000100000')
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy()
  })

  it('collapses long messages but copies the full original content on click', async () => {
    const longMessage = makeMessage('x'.repeat(5_000))
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    renderChat({ messages: [longMessage] })

    expect(await screen.findByRole('button', { name: 'Show full message' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy message from ORBIT' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(longMessage.content))
    fireEvent.click(screen.getByRole('button', { name: 'Show full message' }))
    expect(screen.getByText('Show less')).toBeTruthy()
  })

  it('renames, archives with undo, and deletes through the conversation store', async () => {
    const { rename, archive, restore, deleteConversation, onConversationSelect } = renderChat()
    await screen.findByRole('textbox', { name: 'Message' })

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const titleInput = screen.getByRole('textbox', { name: 'Conversation name' })
    fireEvent.change(titleInput, { target: { value: 'Renamed conversation' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() =>
      expect(rename).toHaveBeenCalledWith(conversation.id, 'Renamed conversation')
    )
    expect(onConversationSelect).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Renamed conversation' })
    )

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(archive).toHaveBeenCalledWith(conversation.id))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(restore).toHaveBeenCalledWith(conversation.id))

    const confirm = vi.fn(() => true)
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirm })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteConversation).toHaveBeenCalledWith(conversation.id))
  })

  it('clears all conversations only after explicit confirmation', async () => {
    const { clearAll } = renderChat()
    await screen.findByRole('textbox', { name: 'Message' })
    const confirm = vi.fn(() => false)
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirm })
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    expect(clearAll).not.toHaveBeenCalled()

    confirm.mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect(clearAll).toHaveBeenCalledOnce())
  })

  it('submits with Ctrl+Enter and keeps Enter available for multiline text', async () => {
    const { sendMessage } = renderChat()
    const composer = (await screen.findByRole('textbox', {
      name: 'Message'
    })) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: 'Keyboard message' } })
    fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(sendMessage.mock.calls[0]?.[0].userMessage).toBe('Keyboard message')
  })
})
