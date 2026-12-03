import { describe, expect, it } from 'vitest'
import { GeminiAdapter } from '../src/main/gateway/adapters/gemini'
import { OllamaAdapter } from '../src/main/gateway/adapters/ollama'

describe('Gateway provider adapters', () => {
  it('parses Gemini SSE deltas and final token usage', async () => {
    let capturedRequest: Request | undefined
    const request: typeof fetch = async (input, init) => {
      capturedRequest = new Request(input, init)
      return new Response(
        'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
    }
    const adapter = new GeminiAdapter(request)
    const stream = adapter.streamChat('A question', 'do-not-log-this-key')
    const chunks: string[] = []
    let result = await stream.next()
    while (!result.done) {
      chunks.push(result.value)
      result = await stream.next()
    }

    expect(chunks.join('')).toBe('Hello')
    expect(result.value).toEqual({ inputTokens: 3, outputTokens: 2 })
    expect(capturedRequest?.headers.get('x-goog-api-key')).toBe('do-not-log-this-key')
    expect(JSON.stringify(capturedRequest?.headers)).not.toContain('do-not-log-this-key')
  })

  it('parses Ollama NDJSON chunks and completion usage', async () => {
    const request: typeof fetch = async () =>
      new Response(
        [
          JSON.stringify({ message: { content: 'Local ' }, done: false }),
          JSON.stringify({
            message: { content: 'reply' },
            done: true,
            prompt_eval_count: 4,
            eval_count: 2
          }),
          ''
        ].join('\n'),
        { headers: { 'content-type': 'application/x-ndjson' } }
      )
    const adapter = new OllamaAdapter(request)
    const stream = adapter.streamChat('A local question')
    const chunks: string[] = []
    let result = await stream.next()
    while (!result.done) {
      chunks.push(result.value)
      result = await stream.next()
    }

    expect(chunks.join('')).toBe('Local reply')
    expect(result.value).toEqual({ inputTokens: 4, outputTokens: 2 })
  })

  it('sends Ollama structured output schema with deterministic temperature', async () => {
    let requestBody: Record<string, unknown> | undefined
    const adapter = new OllamaAdapter(async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Response.json({
        message: { content: '{"intent":"chat"}' },
        done: true
      })
    })

    await expect(
      adapter.structuredChat('Classify this request', {
        type: 'object',
        properties: { intent: { type: 'string', enum: ['chat'] } },
        required: ['intent'],
        additionalProperties: false
      })
    ).resolves.toBe('{"intent":"chat"}')
    expect(requestBody).toMatchObject({
      stream: false,
      options: { temperature: 0 },
      format: {
        type: 'object',
        properties: { intent: { type: 'string', enum: ['chat'] } },
        required: ['intent'],
        additionalProperties: false
      }
    })
  })

  it('creates local embeddings with the configured embedding model', async () => {
    let requestBody = ''
    const adapter = new OllamaAdapter(async (_input, init) => {
      requestBody = String(init?.body ?? '')
      return Response.json({ model: 'nomic-embed-text', embeddings: [[0.25, -0.5, 1]] })
    })

    await expect(adapter.embed('local memory')).resolves.toEqual([0.25, -0.5, 1])
    expect(requestBody).toContain('"model":"nomic-embed-text"')
    expect(requestBody).toContain('"input":"local memory"')
  })

  it('rejects invalid local embedding responses', async () => {
    const adapter = new OllamaAdapter(async () =>
      Response.json({ embeddings: [[0.25, Number.NaN]] })
    )

    await expect(adapter.embed('invalid')).rejects.toMatchObject({ code: 'invalid_embedding' })
  })

  it('parses Gemini function calls as tool-call chunks', async () => {
    let requestBody = ''
    const request: typeof fetch = async (_input, init) => {
      requestBody = String(init?.body ?? '')
      return new Response(
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"files__search","args":{"path":"C:\\\\approved","query":"notes"}}}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1}}\n\n'
      )
    }
    const adapter = new GeminiAdapter(request)
    const stream = adapter.streamToolChat(
      [{ role: 'user', text: 'Find my notes' }],
      'key-value-not-rendered',
      [
        {
          name: 'files__search',
          description: 'Search approved files',
          parameters: { type: 'object', additionalProperties: false }
        }
      ]
    )
    const call = await stream.next()
    const done = await stream.next()

    expect(call.value).toMatchObject({
      type: 'tool-call',
      name: 'files__search',
      arguments: { path: 'C:\\approved', query: 'notes' }
    })
    expect(done.value).toEqual({ inputTokens: 4, outputTokens: 1 })
    expect(requestBody).not.toContain('key-value-not-rendered')
    expect(requestBody).toContain('files__search')
  })

  it('parses Ollama function calls as tool-call chunks', async () => {
    const request: typeof fetch = async () =>
      new Response(
        `${JSON.stringify({
          message: {
            tool_calls: [
              {
                id: 'tool-call-id',
                function: {
                  name: 'files__read',
                  arguments: { path: 'C:\\approved\\notes.txt' }
                }
              }
            ]
          },
          done: true,
          prompt_eval_count: 7,
          eval_count: 2
        })}\n`
      )
    const adapter = new OllamaAdapter(request)
    const stream = adapter.streamToolChat([{ role: 'user', text: 'Read my notes' }], undefined, [
      {
        name: 'files__read',
        description: 'Read approved text',
        parameters: { type: 'object', additionalProperties: false }
      }
    ])
    const call = await stream.next()
    const done = await stream.next()

    expect(call.value).toMatchObject({
      type: 'tool-call',
      name: 'files__read',
      arguments: { path: 'C:\\approved\\notes.txt' }
    })
    expect(done.value).toEqual({ inputTokens: 7, outputTokens: 2 })
  })

  it('reports Gemini authorization failures as non-retryable key errors', async () => {
    const request: typeof fetch = async () => new Response(null, { status: 401 })
    const adapter = new GeminiAdapter(request)

    await expect(adapter.validate('invalid-key')).rejects.toMatchObject({
      code: 'invalid_key',
      retryable: false
    })
  })

  it.each([
    ['Gemini', 'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n', 'gemini'],
    ['Ollama', '{"message":{"content":"partial"},"done":false}\n', 'ollama']
  ] as const)('%s adapter aborts its pending stream read', async (_name, firstChunk, provider) => {
    const controller = new AbortController()
    let postAbortPulls = 0
    const request: typeof fetch = async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('The adapter did not pass an abort signal.')
      return new Response(
        new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new TextEncoder().encode(firstChunk))
            signal.addEventListener('abort', () => streamController.error(new Error('aborted')), {
              once: true
            })
          },
          pull() {
            if (signal.aborted) {
              postAbortPulls += 1
              throw new Error('The mock observed streaming after abort.')
            }
          }
        })
      )
    }

    const adapter = provider === 'gemini' ? new GeminiAdapter(request) : new OllamaAdapter(request)
    const stream = adapter.streamChat(
      'question',
      provider === 'gemini' ? 'test-key' : undefined,
      controller.signal
    )
    await expect(stream.next()).resolves.toMatchObject({ value: 'partial', done: false })
    const pendingChunk = stream.next()
    controller.abort(new Error('voice chat stopped'))
    await expect(pendingChunk).rejects.toThrow('voice chat stopped')
    await expect(stream.next()).resolves.toMatchObject({ done: true })
    expect(postAbortPulls).toBe(0)
    expect(adapter.id).toBe(provider)
  })
})
