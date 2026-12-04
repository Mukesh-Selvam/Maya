import type { OpenAICompatibleProviderConfig } from '../../shared/gateway'

export interface GatewayUsage {
  inputTokens: number
  outputTokens: number
  source?: 'reported' | 'estimate'
}

export interface GatewayConversationMessage {
  role: 'user' | 'assistant' | 'tool'
  text?: string
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>
  toolCallId?: string
  toolName?: string
}

export interface GatewayToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type GatewayProviderChunk =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: unknown }

export interface GatewayProvider {
  readonly id: 'gemini' | 'ollama' | 'openai-compatible'
  readonly model: string
  validate(secret?: string): Promise<void>
  streamChat(
    prompt: string,
    secret?: string,
    signal?: AbortSignal,
    config?: OpenAICompatibleProviderConfig
  ): AsyncGenerator<string, GatewayUsage, void>
  streamToolChat?(
    messages: GatewayConversationMessage[],
    secret: string | undefined,
    tools: GatewayToolDefinition[],
    signal?: AbortSignal
  ): AsyncGenerator<GatewayProviderChunk, GatewayUsage, void>
}

export async function readGatewayChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read()
  if (signal.aborted) throw signal.reason

  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    const onAbort = (): void => {
      cleanup()
      void reader.cancel(signal.reason).catch(() => undefined)
      reject(signal.reason)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (result) => {
        cleanup()
        if (signal.aborted) reject(signal.reason)
        else resolve(result)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      }
    )
  })
}

export class GatewayProviderError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    message: string,
    readonly responseBytesReceived = false
  ) {
    super(message)
    this.name = 'GatewayProviderError'
  }
}

export function providerHttpError(status: number): GatewayProviderError {
  if (status === 401 || status === 403) {
    return new GatewayProviderError(
      'invalid_key',
      false,
      'The provider rejected the API key.',
      true
    )
  }
  if (status === 429) {
    return new GatewayProviderError(
      'rate_limited',
      true,
      'The provider rate limit was reached.',
      true
    )
  }
  if (status >= 500) {
    return new GatewayProviderError(
      'provider_unavailable',
      true,
      'The provider is temporarily unavailable.',
      true
    )
  }
  return new GatewayProviderError(
    'provider_error',
    false,
    'The provider rejected the request.',
    true
  )
}
