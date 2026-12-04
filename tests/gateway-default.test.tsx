// @vitest-environment happy-dom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatView from '../src/renderer/src/components/ChatView'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('Chat provider default', () => {
  it('preselects local Ollama on a fresh conversation', async () => {
    const conversation = {
      id: '98b8892e-fae1-4512-9999-747bd306f50a',
      title: 'A conversation',
      preview: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
      messageCount: 0
    }

    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        gateway: {
          getModels: vi.fn(async () => [
            {
              id: 'ollama',
              provider: 'ollama',
              model: 'qwen2.5:7b',
              keyIds: [],
              localOnly: true,
              requiresApproval: false
            }
          ]),
          getCompatibleEndpoint: vi.fn(async () => null),
          getDashboard: vi.fn(async () => ({
            keys: [],
            requests: [],
            dailyCosts: [],
            costByProvider: [],
            costByTool: [],
            costByKey: [],
            ollamaHealth: 'available'
          })),
          onRequestLogged: vi.fn(() => () => undefined)
        },
        policy: {
          getState: vi.fn(async () => ({ killSwitchEnabled: false, pendingApprovals: [] })),
          onStateChanged: vi.fn(() => () => undefined)
        },
        conversations: {
          loadMessages: vi.fn(async () => [])
        },
        chat: {
          sendMessage: vi.fn(async () => undefined),
          cancel: vi.fn(async () => true)
        }
      }
    })

    render(
      <ChatView
        isActive
        conversationId={conversation.id}
        conversation={conversation}
        onConversationSelect={vi.fn()}
        onConversationListChanged={vi.fn()}
        onScreenChange={vi.fn()}
      />
    )
    await waitFor(() => {
      expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('ollama')
    })
  })
})
