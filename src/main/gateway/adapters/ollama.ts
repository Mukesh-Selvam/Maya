import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { GatewayProviderError, readGatewayChunk } from '../provider'
import type {
  GatewayConversationMessage,
  GatewayProvider,
  GatewayProviderChunk,
  GatewayToolDefinition,
  GatewayUsage
} from '../provider'

const OllamaResponseSchema = z
  .object({
    message: z
      .object({
        content: z.string().optional(),
        tool_calls: z
          .array(
            z
              .object({
                id: z.string().optional(),
                function: z
                  .object({
                    name: z.string(),
                    arguments: z.record(z.string(), z.unknown())
                  })
                  .passthrough()
              })
              .passthrough()
          )
          .optional()
      })
      .passthrough()
      .optional(),
    done: z.boolean(),
    prompt_eval_count: z.number().int().nonnegative().optional(),
    eval_count: z.number().int().nonnegative().optional()
  })
  .passthrough()

const OllamaTagsSchema = z
  .object({ models: z.array(z.object({ name: z.string() }).passthrough()) })
  .passthrough()

const OllamaEmbeddingResponseSchema = z
  .object({
    embeddings: z.array(z.array(z.number().finite()).min(1).max(8192)).length(1)
  })
  .passthrough()

export const OLLAMA_MODEL = 'llama3.2'
export const OLLAMA_EMBEDDING_MODEL = 'nomic-embed-text'
const OLLAMA_CHAT_URL = 'http://127.0.0.1:11434/api/chat'
const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags'
const OLLAMA_EMBED_URL = 'http://127.0.0.1:11434/api/embed'

export class OllamaAdapter implements GatewayProvider {
  readonly id = 'ollama' as const
  readonly model: string

  constructor(
    private readonly request: typeof fetch = fetch,
    model: string = OLLAMA_MODEL
  ) {
    this.model = model
  }

  async validate(): Promise<void> {
    let response: Response
    try {
      response = await this.request(OLLAMA_TAGS_URL)
    } catch {
      throw new GatewayProviderError(
        'ollama_unavailable',
        true,
        'Ollama is not running on this computer.'
      )
    }
    if (!response.ok) {
      throw new GatewayProviderError(
        'ollama_unavailable',
        true,
        'Ollama is not available on this computer.'
      )
    }

    let data: z.infer<typeof OllamaTagsSchema>
    try {
      data = OllamaTagsSchema.parse(await response.json())
    } catch {
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'Ollama returned an unexpected model list.'
      )
    }
    if (
      !data.models.some(
        (model) =>
          model.name === this.model ||
          (!this.model.includes(':') && model.name.split(':')[0] === this.model)
      )
    ) {
      throw new GatewayProviderError(
        'model_missing',
        false,
        `Pull the ${this.model} model in Ollama before using it.`
      )
    }
  }

  async embed(text: string): Promise<number[]> {
    let response: Response
    try {
      response = await this.request(OLLAMA_EMBED_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: OLLAMA_EMBEDDING_MODEL, input: text }),
        signal: AbortSignal.timeout(30_000)
      })
    } catch {
      throw new GatewayProviderError(
        'embedding_unavailable',
        true,
        `Ollama embeddings are unavailable. Pull ${OLLAMA_EMBEDDING_MODEL} locally and try again.`
      )
    }

    if (!response.ok) {
      throw new GatewayProviderError(
        'embedding_unavailable',
        response.status >= 500,
        `Ollama could not create an embedding. Ensure ${OLLAMA_EMBEDDING_MODEL} is installed.`
      )
    }

    let data: z.infer<typeof OllamaEmbeddingResponseSchema>
    try {
      data = OllamaEmbeddingResponseSchema.parse(await response.json())
    } catch {
      throw new GatewayProviderError(
        'invalid_embedding',
        false,
        'Ollama returned an invalid embedding vector.'
      )
    }
    return data.embeddings[0]
  }

  async *streamChat(
    prompt: string,
    _secret?: string,
    signal?: AbortSignal
  ): AsyncGenerator<string, GatewayUsage, void> {
    const response = await this.requestChat(
      {
        messages: [{ role: 'user', content: prompt }],
        stream: true
      },
      signal
    )
    for await (const item of this.readNdjson(response, signal)) {
      if (signal?.aborted) throw signal.reason
      if (item.message?.content) yield item.message.content
      if (item.done)
        return { inputTokens: item.prompt_eval_count ?? 0, outputTokens: item.eval_count ?? 0 }
    }
    throw new GatewayProviderError(
      'usage_missing',
      false,
      'Ollama did not complete the streaming response.'
    )
  }

  async structuredChat(prompt: string, schema: Record<string, unknown>): Promise<string> {
    const response = await this.requestChat(
      {
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        format: schema,
        options: { temperature: 0 }
      },
      AbortSignal.timeout(90_000)
    )

    let raw: unknown
    try {
      raw = await response.json()
    } catch {
      throw new GatewayProviderError(
        'invalid_response',
        true,
        'Ollama returned an invalid structured response.'
      )
    }

    const parsed = OllamaResponseSchema.safeParse(raw)
    if (!parsed.success) {
      throw new GatewayProviderError(
        'invalid_response',
        true,
        'Ollama returned an empty or invalid structured response.'
      )
    }
    const content = parsed.data.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new GatewayProviderError(
        'invalid_response',
        true,
        'Ollama returned an empty or invalid structured response.'
      )
    }
    return content
  }

  async *streamToolChat(
    messages: GatewayConversationMessage[],
    _secret: string | undefined,
    tools: GatewayToolDefinition[],
    signal?: AbortSignal
  ): AsyncGenerator<GatewayProviderChunk, GatewayUsage, void> {
    const response = await this.requestChat(
      {
        messages: messages.map((message) => ({
          role: message.role,
          content: message.text ?? '',
          ...(message.toolName ? { tool_name: message.toolName } : {}),
          ...(message.toolCalls
            ? {
                tool_calls: message.toolCalls.map((toolCall) => ({
                  id: toolCall.id,
                  function: { name: toolCall.name, arguments: toolCall.arguments }
                }))
              }
            : {})
        })),
        tools: tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
          }
        })),
        stream: true
      },
      signal
    )

    for await (const item of this.readNdjson(response, signal)) {
      if (signal?.aborted) throw signal.reason
      if (item.message?.content) yield { type: 'text', text: item.message.content }
      for (const toolCall of item.message?.tool_calls ?? []) {
        yield {
          type: 'tool-call',
          id: toolCall.id ?? randomUUID(),
          name: toolCall.function.name,
          arguments: toolCall.function.arguments
        }
      }
      if (item.done) {
        return {
          inputTokens: item.prompt_eval_count ?? 0,
          outputTokens: item.eval_count ?? 0
        }
      }
    }
    throw new GatewayProviderError(
      'usage_missing',
      false,
      'Ollama did not complete the tool-enabled response.'
    )
  }

  private async requestChat(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    let response: Response
    try {
      response = await this.request(OLLAMA_CHAT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, ...body }),
        ...(signal ? { signal } : {})
      })
    } catch {
      if (signal?.aborted) throw signal.reason
      throw new GatewayProviderError(
        'ollama_unavailable',
        true,
        'Ollama is not running on this computer.'
      )
    }
    if (!response.ok) {
      throw new GatewayProviderError(
        'ollama_error',
        response.status >= 500,
        'Ollama rejected the request.'
      )
    }
    if (!response.body) {
      throw new GatewayProviderError('invalid_response', true, 'Ollama returned no response body.')
    }
    return response
  }

  private async *readNdjson(
    response: Response,
    signal?: AbortSignal
  ): AsyncGenerator<z.infer<typeof OllamaResponseSchema>> {
    const reader = response.body?.getReader()
    if (!reader)
      throw new GatewayProviderError('invalid_response', true, 'Ollama returned no body.')
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { value, done } = await readGatewayChunk(reader, signal)
        if (signal?.aborted) throw signal.reason
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (signal?.aborted) throw signal.reason
          const item = this.parseLine(line)
          if (item) yield item
        }
        if (done) break
      }
      if (buffer.trim()) {
        if (signal?.aborted) throw signal.reason
        const item = this.parseLine(buffer)
        if (item) yield item
      }
    } finally {
      reader.releaseLock()
    }
  }

  private parseLine(line: string): z.infer<typeof OllamaResponseSchema> | undefined {
    const trimmed = line.trim()
    if (!trimmed) return undefined
    try {
      return OllamaResponseSchema.parse(JSON.parse(trimmed))
    } catch {
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'Ollama returned an invalid streaming response.'
      )
    }
  }
}
