// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatView from '../src/renderer/src/components/ChatView'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
})

describe('Chat provider default', () => {
  it('directs a fresh conversation to Gateway when no provider is configured', async () => {
    const conversation = {
      id: '98b8892e-fae1-4512-9999-747bd306f50a',
      title: 'A conversation',
      preview: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
      pinned: false,
      messageCount: 0
    }

    Object.defineProperty(window, 'orbit', {
      configurable: true,
      value: {
        gateway: {
          getModels: vi.fn(async () => []),
          getCompatibleEndpoint: vi.fn(async () => null),
          getDashboard: vi.fn(async () => ({
            keys: [],
            requests: [],
            dailyCosts: [],
            costByProvider: [],
            costByTool: [],
            costByKey: []
          })),
          onRequestLogged: vi.fn(() => () => undefined)
        },
        policy: {
          getState: vi.fn(async () => ({ killSwitchEnabled: false, pendingApprovals: [] })),
          onStateChanged: vi.fn(() => () => undefined)
        },
        conversations: {
          loadMessages: vi.fn(async () => []),
          listBranches: vi.fn(async () => [
            {
              conversation,
              rootConversationId: conversation.id,
              parentConversationId: null,
              anchorMessageId: null,
              kind: null,
              depth: 0
            }
          ])
        },
        chat: {
          sendMessage: vi.fn(async () => undefined),
          cancel: vi.fn(async () => true)
        }
      }
    })

    const onScreenChange = vi.fn()
    render(
      <ChatView
        isActive
        conversationId={conversation.id}
        conversation={conversation}
        onConversationSelect={vi.fn()}
        onConversationListChanged={vi.fn()}
        onScreenChange={onScreenChange}
      />
    )
    expect(await screen.findByText('Add a model provider to start')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Gateway' }))
    expect(onScreenChange).toHaveBeenCalledWith('gateway')
    expect(screen.queryByLabelText('Model')).toBeNull()
  })
})
