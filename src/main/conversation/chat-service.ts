import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_LIMITS,
  ConversationSourceSchema,
  ConversationChatRequestSchema,
  type ConversationSource,
  type ConversationStreamEvent
} from '../../shared/conversation'
import type { GatewayChatRequest, GatewayStreamEvent } from '../../shared/gateway'
import { GatewayService } from '../gateway/service'
import { LocalStore } from '../store/database'
import type { GatewayRequestFinishResult } from '../gateway/request-registry'

type FinishRequest = () => GatewayRequestFinishResult

export class ConversationChatService {
  constructor(
    private readonly store: LocalStore,
    private readonly gateway: GatewayService,
    private readonly createId: () => string = randomUUID
  ) {}

  async sendMessage(
    rawRequest: unknown,
    source: ConversationSource,
    controller: AbortController,
    finishRequest: FinishRequest,
    emit: (event: ConversationStreamEvent) => void
  ): Promise<void> {
    const request = ConversationChatRequestSchema.parse(rawRequest)
    const trustedSource = ConversationSourceSchema.parse(source)
    if (trustedSource === 'voice') {
      finishRequest()
      emit({
        requestId: request.requestId,
        type: 'error',
        code: 'voice_not_allowed',
        message: 'Voice-originated requests cannot be sent to an online provider.'
      })
      return
    }
    const conversation = this.store.getConversation(request.conversationId)
    if (!conversation || conversation.archivedAt !== null) {
      throw new Error('The active conversation was not found.')
    }

    let targetConversationId = request.conversationId
    let currentMessage = request.userMessage
    let untrustedSources = request.untrustedSources
    if (request.branch) {
      const branch = this.store.createConversationBranch({
        parentConversationId: request.conversationId,
        sourceMessageId: request.branch.sourceMessageId,
        kind: request.branch.kind
      })
      targetConversationId = branch.conversation.id
      if (request.branch.kind === 'regenerate') currentMessage = branch.userMessage
      untrustedSources = [...new Set([...untrustedSources, ...branch.untrustedSources])]
      emit({
        requestId: request.requestId,
        type: 'branch-created',
        conversationId: targetConversationId
      })
    }

    const targetConversation = this.store.getConversation(targetConversationId)
    if (!targetConversation || targetConversation.archivedAt !== null) {
      throw new Error('The active conversation branch could not be loaded.')
    }
    const history = this.store.getConversationContext(targetConversationId)
    const prompt = this.formatPrompt(history, targetConversation.messageCount, currentMessage)
    const userMessage = this.store.appendConversationUserMessage({
      id: this.createId(),
      conversationId: targetConversationId,
      content: currentMessage,
      source: trustedSource,
      untrustedSources
    })
    const shouldPersist = userMessage !== null
    let assistantMessageId: string | null = null
    if (request.branch && shouldPersist) {
      assistantMessageId =
        this.store.startConversationAssistantMessage({
          id: this.createId(),
          conversationId: targetConversationId,
          source: trustedSource
        })?.id ?? null
    }
    let responseCharacters = 0
    const localFailure: { value: { code: string; message: string } | null } = { value: null }
    let gatewayFailure: Extract<GatewayStreamEvent, { type: 'error' }> | null = null

    const gatewayRequest: GatewayChatRequest =
      request.provider === 'gemini'
        ? {
            requestId: request.requestId,
            taskId: request.taskId,
            provider: 'gemini',
            keyId: request.keyId,
            prompt
          }
        : {
            requestId: request.requestId,
            taskId: request.taskId,
            provider: 'openai-compatible',
            keyId: request.keyId,
            modelId: request.modelId,
            prompt
          }

    try {
      await this.gateway.streamChat(
        gatewayRequest,
        (event) => {
          if (event.type === 'delta') {
            const nextCharacters = responseCharacters + event.text.length
            if (nextCharacters > CONVERSATION_LIMITS.messageChars) {
              const remaining = CONVERSATION_LIMITS.messageChars - responseCharacters
              const boundedText = takeTextPrefix(event.text, remaining)
              if (assistantMessageId && boundedText) {
                this.store.appendConversationAssistantText(
                  assistantMessageId,
                  targetConversationId,
                  boundedText
                )
                responseCharacters += boundedText.length
                emit({ ...event, text: boundedText })
              }
              localFailure.value = {
                code: 'response_too_large',
                message: 'The response exceeded the saved message size limit.'
              }
              controller.abort(new Error(localFailure.value.message))
              return
            }
            if (assistantMessageId) {
              try {
                this.store.appendConversationAssistantText(
                  assistantMessageId,
                  targetConversationId,
                  event.text
                )
              } catch (error) {
                localFailure.value = {
                  code: 'history_storage_error',
                  message:
                    error instanceof Error
                      ? error.message.slice(0, 256)
                      : 'ORBIT could not save the response.'
                }
                controller.abort(new Error(localFailure.value.message))
                return
              }
            }
            responseCharacters = nextCharacters
            emit(event)
            return
          }

          if (event.type === 'reset') {
            if (assistantMessageId) {
              try {
                this.store.resetConversationAssistantText(assistantMessageId, targetConversationId)
              } catch (error) {
                localFailure.value = {
                  code: 'history_storage_error',
                  message:
                    error instanceof Error
                      ? error.message.slice(0, 256)
                      : 'ORBIT could not reset the saved response.'
                }
                controller.abort(new Error(localFailure.value.message))
                return
              }
            }
            responseCharacters = 0
            emit(event)
            return
          }

          if (event.type === 'error') gatewayFailure = event
          if (event.type === 'tool-status') return
        },
        {
          allowTools: false,
          signal: controller.signal,
          source: trustedSource,
          ...(untrustedSources.length
            ? { contentApproval: { sourceTypes: untrustedSources } }
            : {}),
          onStart: () => {
            if (!shouldPersist || assistantMessageId) return
            assistantMessageId =
              this.store.startConversationAssistantMessage({
                id: this.createId(),
                conversationId: targetConversationId,
                source: trustedSource
              })?.id ?? null
          }
        }
      )
    } catch (error) {
      gatewayFailure = {
        requestId: request.requestId,
        type: 'error',
        code: 'gateway_error',
        message:
          error instanceof Error
            ? error.message.slice(0, 256)
            : 'ORBIT could not complete the request.'
      }
    }

    const finish = finishRequest()
    if (finish === 'cancelled' || finish === 'missing' || finish === 'not-owner') {
      this.finishAssistantIfPresent(assistantMessageId, targetConversationId, 'stopped')
      emit({ requestId: request.requestId, type: 'stopped' })
      return
    }

    if (localFailure.value) {
      this.finishAssistantIfPresent(assistantMessageId, targetConversationId, 'incomplete')
      emit({
        requestId: request.requestId,
        type: 'error',
        code: localFailure.value.code,
        message: localFailure.value.message
      })
      return
    }

    if (gatewayFailure) {
      this.finishAssistantIfPresent(assistantMessageId, targetConversationId, 'incomplete')
      emit(gatewayFailure)
      return
    }

    this.finishAssistantIfPresent(assistantMessageId, targetConversationId, 'complete')
    emit({ requestId: request.requestId, type: 'done' })
  }

  private finishAssistantIfPresent(
    messageId: string | null,
    conversationId: string,
    completion: 'complete' | 'stopped' | 'incomplete'
  ): void {
    if (messageId && this.store.getConversation(conversationId)) {
      this.store.finishConversationAssistantMessage(messageId, conversationId, completion)
    }
  }

  private formatPrompt(
    history: ReturnType<LocalStore['getConversationContext']>,
    messageCount: number,
    currentMessage: string
  ): string {
    const messages = [...history, { role: 'user' as const, content: currentMessage }]
    const omitted = messageCount > history.length
    const sections = messages.map((message) => {
      const state =
        message.role === 'assistant' && message.completion !== 'complete'
          ? ` (${message.completion})`
          : ''
      const speaker = message.role === 'user' ? 'User' : `Assistant${state}`
      return `${speaker}:\n${message.content}`
    })
    if (omitted) sections.unshift('[Earlier messages omitted; only recent messages are included.]')
    const prompt = sections.join('\n\n')
    if (prompt.length > CONVERSATION_LIMITS.promptChars) {
      throw new Error('The recent conversation is too long to send. Start a new conversation.')
    }
    return prompt
  }
}

function takeTextPrefix(value: string, maxCodeUnits: number): string {
  const characters: string[] = []
  let codeUnits = 0
  for (const character of value) {
    if (codeUnits + character.length > maxCodeUnits) break
    characters.push(character)
    codeUnits += character.length
  }
  return characters.join('')
}
