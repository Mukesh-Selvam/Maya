import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { GatewayProviderError, providerHttpError, readGatewayChunk } from '../provider'
import type {
  GatewayConversationMessage,
  GatewayProvider,
  GatewayProviderChunk,
  GatewayToolDefinition,
  GatewayUsage
} from '../provider'

const GeminiResponseSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            content: z
              .object({
                parts: z.array(
                  z
                    .object({
                      text: z.string().optional(),
                      functionCall: z
                        .object({
                          name: z.string().min(1),
                          args: z.record(z.string(), z.unknown()).optional()
                        })
                        .passthrough()
                        .optional()
                    })
                    .passthrough()
                )
              })
              .passthrough()
              .optional()
          })
          .passthrough()
      )
      .optional(),
    usageMetadata: z
      .object({
        promptTokenCount: z.number().int().nonnegative().optional(),
        candidatesTokenCount: z.number().int().nonnegative().optional(),
        thoughtsTokenCount: z.number().int().nonnegative().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

const GeminiModelSchema = z.object({ name: z.string() }).passthrough()

export const GEMINI_MODEL = 'gemini-4-hydrogen'
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

export class GeminiAdapter implements GatewayProvider {
  readonly id = 'gemini' as const
  readonly model = GEMINI_MODEL

  constructor(private readonly request: typeof fetch = fetch) {}

  async validate(secret?: string): Promise<void> {
    if (!secret) throw new GatewayProviderError('invalid_key', false, 'An API key is required.')
    let response: Response
    try {
      response = await this.request(`${GEMINI_BASE_URL}/models/${this.model}`, {
        headers: { 'x-goog-api-key': secret }
      })
    } catch {
      throw new GatewayProviderError('network_error', true, 'Could not reach the Gemini API.')
    }

    if (!response.ok) throw providerHttpError(response.status)
    try {
      GeminiModelSchema.parse(await response.json())
    } catch {
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'Gemini returned an unexpected validation response.'
      )
    }
  }

  async *streamChat(
    prompt: string,
    secret?: string,
    signal?: AbortSignal
  ): AsyncGenerator<string, GatewayUsage, void> {
    const response = await this.requestSse(
      [{ role: 'user', parts: [{ text: prompt }] }],
      secret,
      undefined,
      signal
    )
    const reader = response.body?.getReader()
    if (!reader)
      throw new GatewayProviderError('invalid_response', false, 'Gemini returned no body.', true)
    const decoder = new TextDecoder()
    let buffer = ''
    let usage: GatewayUsage | undefined
    let responseBytesReceived = false
    try {
      while (true) {
        const { value, done } = await readGatewayChunk(reader, signal)
        if (signal?.aborted) throw signal.reason
        responseBytesReceived ||= (value?.byteLength ?? 0) > 0
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (signal?.aborted) throw signal.reason
          const parsed = this.parseEventLine(line)
          if (!parsed) continue
          const text = parsed.candidates?.[0]?.content?.parts
            .map((part) => part.text ?? '')
            .join('')
          if (text) yield text
          usage = this.readUsage(parsed) ?? usage
        }
        if (done) break
      }
      if (signal?.aborted) throw signal.reason
      usage = this.readUsage(this.parseEventLine(buffer) ?? {}) ?? usage
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      throw streamReadError(error, responseBytesReceived)
    } finally {
      reader.releaseLock()
    }
    if (!usage)
      throw new GatewayProviderError(
        'usage_missing',
        false,
        'Gemini omitted token usage.',
        responseBytesReceived
      )
    return usage
  }

  async *streamToolChat(
    messages: GatewayConversationMessage[],
    secret: string | undefined,
    tools: GatewayToolDefinition[],
    signal?: AbortSignal
  ): AsyncGenerator<GatewayProviderChunk, GatewayUsage, void> {
    const contents = messages.map((message) => {
      if (message.role === 'tool') {
        return {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: message.toolName,
                response: { result: message.text ?? '' }
              }
            }
          ]
        }
      }
      if (message.role === 'assistant' && message.toolCalls?.length) {
        return {
          role: 'model',
          parts: message.toolCalls.map((toolCall) => ({
            functionCall: { name: toolCall.name, args: toolCall.arguments }
          }))
        }
      }
      return {
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.text ?? '' }]
      }
    })
    const response = await this.requestSse(
      contents,
      secret,
      tools.map((tool) => ({
        functionDeclarations: [
          { name: tool.name, description: tool.description, parameters: tool.parameters }
        ]
      })),
      signal
    )
    const reader = response.body?.getReader()
    if (!reader)
      throw new GatewayProviderError('invalid_response', false, 'Gemini returned no body.', true)
    const decoder = new TextDecoder()
    let buffer = ''
    let usage: GatewayUsage | undefined
    let responseBytesReceived = false
    try {
      while (true) {
        const { value, done } = await readGatewayChunk(reader, signal)
        if (signal?.aborted) throw signal.reason
        responseBytesReceived ||= (value?.byteLength ?? 0) > 0
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (signal?.aborted) throw signal.reason
          const parsed = this.parseEventLine(line)
          if (!parsed) continue
          for (const part of parsed.candidates?.[0]?.content?.parts ?? []) {
            if (signal?.aborted) throw signal.reason
            if (part.text) yield { type: 'text', text: part.text }
            if (part.functionCall) {
              yield {
                type: 'tool-call',
                id: randomUUID(),
                name: part.functionCall.name,
                arguments: part.functionCall.args ?? {}
              }
            }
          }
          usage = this.readUsage(parsed) ?? usage
        }
        if (done) break
      }
      if (signal?.aborted) throw signal.reason
      usage = this.readUsage(this.parseEventLine(buffer) ?? {}) ?? usage
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      throw streamReadError(error, responseBytesReceived)
    } finally {
      reader.releaseLock()
    }
    if (!usage)
      throw new GatewayProviderError(
        'usage_missing',
        false,
        'Gemini omitted token usage.',
        responseBytesReceived
      )
    return usage
  }

  private async requestSse(
    contents: unknown[],
    secret: string | undefined,
    tools?: unknown[],
    signal?: AbortSignal
  ): Promise<Response> {
    if (!secret) throw new GatewayProviderError('invalid_key', false, 'An API key is required.')
    let response: Response
    try {
      response = await this.request(
        `${GEMINI_BASE_URL}/models/${this.model}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': secret
          },
          body: JSON.stringify({
            contents,
            ...(tools ? { tools } : {}),
            generationConfig: { maxOutputTokens: 512 }
          }),
          ...(signal ? { signal } : {})
        }
      )
    } catch {
      if (signal?.aborted) throw signal.reason
      throw new GatewayProviderError('network_error', true, 'Could not reach the Gemini API.')
    }
    if (!response.ok) throw providerHttpError(response.status)
    if (!response.body) {
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'Gemini returned no response body.',
        true
      )
    }
    return response
  }

  private readUsage(parsed: z.infer<typeof GeminiResponseSchema>): GatewayUsage | undefined {
    const inputTokens = parsed.usageMetadata?.promptTokenCount
    const outputTokens =
      (parsed.usageMetadata?.candidatesTokenCount ?? 0) +
      (parsed.usageMetadata?.thoughtsTokenCount ?? 0)
    if (inputTokens === undefined && outputTokens === 0) return undefined
    return { inputTokens: inputTokens ?? 0, outputTokens }
  }

  private parseEventLine(line: string): z.infer<typeof GeminiResponseSchema> | undefined {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return undefined
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return undefined
    try {
      return GeminiResponseSchema.parse(JSON.parse(payload))
    } catch {
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'Gemini returned an invalid streaming response.',
        true
      )
    }
  }
}

function streamReadError(error: unknown, responseBytesReceived: boolean): GatewayProviderError {
  if (error instanceof GatewayProviderError) {
    return new GatewayProviderError(
      error.code,
      error.retryable && !responseBytesReceived,
      error.message,
      error.responseBytesReceived || responseBytesReceived
    )
  }
  return new GatewayProviderError(
    'network_error',
    !responseBytesReceived,
    responseBytesReceived
      ? 'The provider stream ended unexpectedly.'
      : 'Could not receive a response from the provider.',
    responseBytesReceived
  )
}
