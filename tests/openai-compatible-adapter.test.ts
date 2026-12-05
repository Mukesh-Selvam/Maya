import { describe, expect, it, vi } from 'vitest'
import {
  OPENAI_COMPATIBLE_LIMITS,
  OpenAICompatibleAdapter
} from '../src/main/gateway/adapters/openai-compatible'
import type {
  OpenAICompatibleHostResolver,
  OpenAICompatibleHttpRequest,
  OpenAICompatibleHttpRequestInput,
  OpenAICompatibleHttpResponse
} from '../src/main/gateway/adapters/openai-compatible'
import { GatewayProviderError } from '../src/main/gateway/provider'
import type { GatewayUsage } from '../src/main/gateway/provider'
import {
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleProviderConfigSchema
} from '../src/shared/gateway'
import type { OpenAICompatibleEndpointInput } from '../src/shared/gateway'

const publicAddress = { address: '1.1.1.1', family: 4 }
const endpoint: OpenAICompatibleEndpointInput = {
  endpointUrl: 'https://api.example.test/v1',
  modelId: 'configured-model',
  privateAddressConfirmation: null,
  freeNotBilled: true,
  inputPriceNanoUsdPerMillion: null,
  outputPriceNanoUsdPerMillion: null
}

function createAdapter(
  request: OpenAICompatibleHttpRequest,
  resolveHost: OpenAICompatibleHostResolver = async () => [publicAddress]
): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter(resolveHost, request)
}

function makeResponse(
  statusCode: number,
  chunks: string[],
  dispose = vi.fn()
): OpenAICompatibleHttpResponse {
  return {
    statusCode,
    body: (async function* () {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk)
    })(),
    dispose
  }
}

async function collect(
  adapter: OpenAICompatibleAdapter,
  config: Awaited<ReturnType<OpenAICompatibleAdapter['normalizeAndValidateEndpoint']>>,
  signal?: AbortSignal
): Promise<{ text: string; usage: GatewayUsage }> {
  const iterator = adapter.streamChat('hello', 'safe-test-key-value', signal, config)
  let text = ''
  while (true) {
    const item = await iterator.next()
    if (item.done) return { text, usage: item.value }
    text += item.value
  }
}

describe('OpenAI-compatible adapter', () => {
  it('streams valid SSE text and uses reported usage', async () => {
    const request = vi.fn(async () =>
      makeResponse(200, [
        'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
        'data: [DONE]\n\n'
      ])
    )
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)

    const result = await collect(adapter, config)

    expect(result.text).toBe('hello world')
    expect(result.usage).toEqual({ inputTokens: 4, outputTokens: 2, source: 'reported' })
    expect(request).toHaveBeenCalledWith(
      new URL('https://api.example.test/v1/chat/completions'),
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('drops malformed and oversized SSE events while preserving later valid events', async () => {
    const hugeEvent = `data: ${'x'.repeat(OPENAI_COMPATIBLE_LIMITS.maxEventBytes + 1)}\n\n`
    const request = vi.fn(async () =>
      makeResponse(200, [
        'data: not-json\n\n',
        hugeEvent,
        'data: {"choices":[{"delta":{"content":"kept"}}]}\n\n',
        'data: [DONE]\n\n'
      ])
    )
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)

    const result = await collect(adapter, config)

    expect(result.text).toBe('kept')
    expect(result.usage).toMatchObject({ source: 'estimate', inputTokens: 2, outputTokens: 1 })
  })

  it('rejects a response that exceeds the total byte limit', async () => {
    const request = vi.fn(async () =>
      makeResponse(200, ['x'.repeat(OPENAI_COMPATIBLE_LIMITS.maxResponseBytes + 1)])
    )
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)

    await expect(collect(adapter, config)).rejects.toMatchObject({
      code: 'response_too_large'
    })
  })

  it.each([
    [401, 'invalid_key'],
    [429, 'rate_limited'],
    [503, 'provider_unavailable'],
    [302, 'redirect_blocked']
  ])('maps HTTP %s to a safe status error', async (status, code) => {
    const secret = 'sk-secret-shaped-value-that-must-not-leak'
    const request = vi.fn(async () => makeResponse(status, [`provider body contains ${secret}`]))
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)

    await expect(collect(adapter, config)).rejects.toMatchObject<Partial<GatewayProviderError>>({
      code,
      responseBytesReceived: true,
      message:
        status === 302
          ? 'The provider redirected the request. Redirects are not followed.'
          : expect.not.stringContaining(secret)
    })
  })

  it('stops consuming the response when the caller cancels the stream', async () => {
    const controller = new AbortController()
    let responseStopped = false
    const request: OpenAICompatibleHttpRequest = async (_url, input) => ({
      statusCode: 200,
      body: (async function* () {
        yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
        if (!input.signal?.aborted) {
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
        }
        responseStopped = true
      })(),
      dispose: vi.fn()
    })
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)
    const iterator = adapter.streamChat('hello', 'safe-test-key-value', controller.signal, config)

    expect((await iterator.next()).value).toBe('first')
    controller.abort(new Error('cancelled'))
    await expect(iterator.next()).rejects.toThrow('cancelled')
    expect(responseStopped).toBe(true)
  })

  it('pins each request to its first validated DNS result', async () => {
    let resolutionCount = 0
    const resolveHost: OpenAICompatibleHostResolver = async () => {
      resolutionCount += 1
      return resolutionCount === 1 ? [publicAddress] : [{ address: '10.1.2.3', family: 4 }]
    }
    const request: OpenAICompatibleHttpRequest = async (_url, input) => {
      expect(input.addresses).toEqual([publicAddress])
      return makeResponse(200, ['data: [DONE]\n\n'])
    }
    const requestSpy = vi.fn(request)
    const adapter = createAdapter(requestSpy, resolveHost)
    const config = OpenAICompatibleProviderConfigSchema.parse({
      ...endpoint,
      origin: 'https://api.example.test'
    })

    await collect(adapter, config)

    expect(resolutionCount).toBe(1)
    expect(requestSpy).toHaveBeenCalledOnce()
  })

  it('rejects zero, negative and fractional entered prices', () => {
    const paidEndpoint: OpenAICompatibleEndpointInput = {
      ...endpoint,
      freeNotBilled: false,
      inputPriceNanoUsdPerMillion: 100_000,
      outputPriceNanoUsdPerMillion: 200_000
    }
    for (const invalidPrice of [0, -1, 1.5]) {
      expect(
        OpenAICompatibleEndpointSchema.safeParse({
          ...paidEndpoint,
          inputPriceNanoUsdPerMillion: invalidPrice
        }).success
      ).toBe(false)
    }
    expect(
      OpenAICompatibleEndpointSchema.safeParse({
        ...paidEndpoint,
        freeNotBilled: true,
        inputPriceNanoUsdPerMillion: null,
        outputPriceNanoUsdPerMillion: null
      }).success
    ).toBe(true)
    expect(
      OpenAICompatibleEndpointSchema.safeParse({
        ...paidEndpoint,
        freeNotBilled: true
      }).success
    ).toBe(false)
  })

  it('keeps prompt and output-token limits in force for a not-billed endpoint', async () => {
    let requestBody: string | undefined
    const request: OpenAICompatibleHttpRequest = async (
      _url,
      input: OpenAICompatibleHttpRequestInput
    ) => {
      requestBody = input.body
      return makeResponse(200, ['data: [DONE]\n\n'])
    }
    const requestSpy = vi.fn(request)
    const adapter = createAdapter(requestSpy)
    const config = await adapter.normalizeAndValidateEndpoint({
      ...endpoint,
      freeNotBilled: true,
      inputPriceNanoUsdPerMillion: null,
      outputPriceNanoUsdPerMillion: null
    })

    await collect(adapter, config)
    expect(JSON.parse(requestBody ?? '{}')).toMatchObject({
      max_tokens: OPENAI_COMPATIBLE_LIMITS.maxOutputTokens
    })
    await expect(
      adapter
        .streamChat(
          'x'.repeat(OPENAI_COMPATIBLE_LIMITS.maxInputTokens + 1),
          'safe-test-key-value',
          undefined,
          config
        )
        .next()
    ).rejects.toMatchObject({ code: 'token_limit' })
    expect(requestSpy).toHaveBeenCalledOnce()
  })

  it('rejects credentials, insecure remote endpoints, and private DNS answers', async () => {
    const request = vi.fn(async () => makeResponse(200, []))
    const adapter = createAdapter(request)

    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'https://user:pass@api.example.test/v1'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_invalid',
      message: 'The provider URL must not include username or password credentials.'
    })
    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'https://api.example.test/v1?token=hidden'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_invalid',
      message: 'Remove query parameters from the provider endpoint URL.'
    })
    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'https://api.example.test/v1#fragment'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_invalid',
      message: 'Remove the fragment from the provider endpoint URL.'
    })
    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'http://api.example.test/v1'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_https_required',
      message: 'Online provider endpoints must use HTTPS.'
    })

    const privateDnsAdapter = createAdapter(request, async () => [
      publicAddress,
      { address: '10.1.2.3', family: 4 }
    ])
    await expect(privateDnsAdapter.normalizeAndValidateEndpoint(endpoint)).rejects.toMatchObject({
      code: 'endpoint_address_blocked',
      message: 'Online provider hosts cannot resolve to loopback or private addresses.'
    })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    ['127.0.0.1', 4],
    ['169.254.169.254', 4],
    ['fd20:ce::254', 6]
  ])('rejects a public hostname resolving to blocked address %s', async (address, family) => {
    const adapter = createAdapter(
      vi.fn(async () => makeResponse(200, [])),
      async () => [{ address, family }]
    )

    await expect(adapter.normalizeAndValidateEndpoint(endpoint)).rejects.toMatchObject({
      code: 'endpoint_address_blocked'
    })
  })

  it('rejects public IP literals and loopback endpoints in cloud-only mode', async () => {
    const request = vi.fn(async () => makeResponse(200, []))
    const adapter = createAdapter(request)

    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'https://1.1.1.1/v1'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_ip_literal_remote',
      message:
        'Provider endpoints must use a public hostname because TLS certificates cannot be validated for IP literals.'
    })

    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'http://localhost:11434/v1'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_address_blocked',
      message: 'Loopback and private-network endpoints are disabled in cloud-only mode.'
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('explains that link-local and metadata-service hosts are blocked', async () => {
    const adapter = createAdapter(
      vi.fn(async () => makeResponse(200, [])),
      async () => [{ address: '169.254.169.254', family: 4 }]
    )

    await expect(adapter.normalizeAndValidateEndpoint(endpoint)).rejects.toMatchObject({
      code: 'endpoint_address_blocked',
      message:
        'The provider host resolves to a link-local, cloud metadata, or reserved address, which is blocked.'
    })
  })

  it('normalizes internationalized hosts to punycode', async () => {
    const adapter = createAdapter(vi.fn(async () => makeResponse(200, [])))
    const config = await adapter.normalizeAndValidateEndpoint({
      ...endpoint,
      endpointUrl: 'https://bücher.example/v1'
    })

    expect(config.origin).toBe('https://xn--bcher-kva.example')
  })

  it('filters untrusted and credential-shaped IDs from the user-requested model list', async () => {
    const secretModel = `sk-${'a'.repeat(24)}`
    const request = vi.fn(async () =>
      makeResponse(200, [
        JSON.stringify({
          data: [
            { id: 'model-one' },
            { id: secretModel },
            { id: 'x'.repeat(129) },
            { id: 'model-two' }
          ]
        })
      ])
    )
    const adapter = createAdapter(request)
    const config = await adapter.normalizeAndValidateEndpoint(endpoint)

    await expect(adapter.listModels('safe-test-key-value', config)).resolves.toEqual([
      'model-one',
      'model-two'
    ])
    expect(request).toHaveBeenLastCalledWith(
      new URL('https://api.example.test/v1/models'),
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('rejects RFC1918 literal endpoints in cloud-only mode', async () => {
    const request = vi.fn(async () => makeResponse(200, []))
    const adapter = createAdapter(request)

    await expect(
      adapter.normalizeAndValidateEndpoint({
        ...endpoint,
        endpointUrl: 'https://192.168.1.12/v1'
      })
    ).rejects.toMatchObject({
      code: 'endpoint_ip_literal_remote',
      message:
        'Provider endpoints must use a public hostname because TLS certificates cannot be validated for IP literals.'
    })
    expect(request).not.toHaveBeenCalled()
  })
})
