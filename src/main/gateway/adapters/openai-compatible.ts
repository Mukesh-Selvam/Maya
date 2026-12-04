import { lookup as dnsLookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { RequestOptions as HttpsRequestOptions } from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { LookupFunction, Socket } from 'node:net'
import { z } from 'zod'
import {
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleProviderConfigSchema,
  type OpenAICompatibleEndpointInput,
  type OpenAICompatibleProviderConfig
} from '../../../shared/gateway'
import { GatewayProviderError, providerHttpError } from '../provider'
import type { GatewayProvider, GatewayUsage } from '../provider'

export const OPENAI_COMPATIBLE_LIMITS = {
  connectTimeoutMs: 10_000,
  totalTimeoutMs: 90_000,
  maxResponseBytes: 2 * 1024 * 1024,
  maxEventBytes: 64 * 1024,
  maxModelListBytes: 512 * 1024,
  maxModels: 256,
  maxPromptChars: 100_000,
  maxInputTokens: 32_768,
  maxOutputTokens: 2_048,
  maxResponseChars: 100_000
} as const

export const OPENAI_COMPATIBLE_TEST_PROMPT = 'Reply with the single word: connected'
const ProviderModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/)
  .refine((value) => !looksLikeSecret(value))

const ChunkSchema = z
  .object({
    choices: z
      .array(
        z
          .object({
            delta: z
              .object({
                content: z.string().max(OPENAI_COMPATIBLE_LIMITS.maxResponseChars).optional()
              })
              .passthrough()
              .optional()
          })
          .passthrough()
      )
      .max(32)
      .optional(),
    usage: z
      .object({
        prompt_tokens: z.number().int().nonnegative().optional(),
        completion_tokens: z.number().int().nonnegative().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

const ModelListSchema = z
  .object({
    data: z.array(z.object({ id: z.string().max(512) }).passthrough()).max(4_096)
  })
  .passthrough()

type ResolvedAddress = LookupAddress
export type OpenAICompatibleHostResolver = (hostname: string) => Promise<ResolvedAddress[]>

export interface OpenAICompatibleHttpResponse {
  statusCode: number
  body: AsyncIterable<Uint8Array>
  dispose(): void
}

export interface OpenAICompatibleHttpRequestInput {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
  addresses: ResolvedAddress[]
}

export type OpenAICompatibleHttpRequest = (
  url: URL,
  input: OpenAICompatibleHttpRequestInput
) => Promise<OpenAICompatibleHttpResponse>

export class OpenAICompatibleAdapter implements GatewayProvider {
  readonly id = 'openai-compatible' as const
  readonly model = 'configured'

  constructor(
    private readonly resolveHost: OpenAICompatibleHostResolver = async (hostname) =>
      dnsLookup(hostname, { all: true, verbatim: true }),
    private readonly request: OpenAICompatibleHttpRequest = requestPinned
  ) {}

  async normalizeAndValidateEndpoint(
    rawInput: OpenAICompatibleEndpointInput
  ): Promise<OpenAICompatibleProviderConfig> {
    return (await this.validateAndResolveEndpoint(rawInput)).config
  }

  private async validateAndResolveEndpoint(
    rawInput: OpenAICompatibleEndpointInput | OpenAICompatibleProviderConfig
  ): Promise<{ config: OpenAICompatibleProviderConfig; addresses: ResolvedAddress[] }> {
    const input = OpenAICompatibleEndpointSchema.parse(rawInput)
    let url: URL
    try {
      url = new URL(input.endpointUrl)
    } catch {
      throw new GatewayProviderError('endpoint_invalid', false, 'Enter a valid provider endpoint.')
    }

    if (url.username || url.password) {
      throw new GatewayProviderError(
        'endpoint_invalid',
        false,
        'The provider URL must not include username or password credentials.'
      )
    }
    if (url.search) {
      throw new GatewayProviderError(
        'endpoint_invalid',
        false,
        'Remove query parameters from the provider endpoint URL.'
      )
    }
    if (url.hash) {
      throw new GatewayProviderError(
        'endpoint_invalid',
        false,
        'Remove the fragment from the provider endpoint URL.'
      )
    }
    if (!url.hostname || url.hostname.length > 255 || url.hostname.includes('%')) {
      throw new GatewayProviderError('endpoint_invalid', false, 'Enter a valid provider endpoint.')
    }

    const host = unbracketHost(url.hostname)
    const family = isIP(host)
    const localName = isLoopbackHostname(host)
    const literalClass = family === 0 ? null : classifyAddress(host, family)
    if (literalClass?.linkLocal || literalClass?.metadata || literalClass?.reserved) {
      throw new GatewayProviderError(
        'endpoint_address_blocked',
        false,
        'The provider endpoint uses a link-local, cloud metadata, or reserved address, which is blocked.'
      )
    }
    if (family > 0 && !literalClass?.loopback && !literalClass?.private) {
      throw new GatewayProviderError(
        'endpoint_ip_literal_remote',
        false,
        'Remote provider endpoints must use a hostname because TLS certificates cannot be validated for IP literals.'
      )
    }
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && (literalClass?.loopback || localName))
    ) {
      throw new GatewayProviderError(
        'endpoint_https_required',
        false,
        'Remote provider endpoints must use HTTPS. HTTP is allowed only for loopback.'
      )
    }

    let addresses: ResolvedAddress[]
    if (family > 0) {
      addresses = [{ address: host, family }]
    } else {
      try {
        addresses = await this.resolveHost(host)
      } catch {
        throw new GatewayProviderError(
          'endpoint_unresolved',
          false,
          'The provider host could not be resolved.'
        )
      }
    }
    if (addresses.length === 0 || addresses.length > 32) {
      throw new GatewayProviderError(
        'endpoint_unresolved',
        false,
        'The provider host returned an invalid address list.'
      )
    }

    const addressClasses = addresses.map(({ address, family: addressFamily }) =>
      classifyAddress(address, addressFamily)
    )
    if (
      addressClasses.some(({ linkLocal, metadata, reserved }) => linkLocal || metadata || reserved)
    ) {
      throw new GatewayProviderError(
        'endpoint_address_blocked',
        false,
        'The provider host resolves to a link-local, cloud metadata, or reserved address, which is blocked.'
      )
    }

    const isLoopbackEndpoint = family > 0 ? literalClass?.loopback === true : localName
    if (isLoopbackEndpoint) {
      if (addressClasses.some(({ loopback }) => !loopback)) {
        throw new GatewayProviderError(
          'endpoint_address_blocked',
          false,
          'A loopback provider name must resolve only to loopback addresses.'
        )
      }
    } else if (family > 0 && literalClass?.private) {
      const expectedConfirmation = canonicalAddress(host, family)
      if (input.privateAddressConfirmation !== expectedConfirmation) {
        throw new GatewayProviderError(
          'private_address_confirmation_required',
          false,
          `Confirm the private provider address by entering ${expectedConfirmation}.`
        )
      }
    } else if (addressClasses.some(({ loopback, private: isPrivate }) => loopback || isPrivate)) {
      throw new GatewayProviderError(
        'endpoint_address_blocked',
        false,
        'Remote provider names cannot resolve to loopback or private addresses.'
      )
    }

    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    const endpointUrl = url.toString().replace(/\/+$/, '')
    const origin = url.origin
    return {
      config: OpenAICompatibleProviderConfigSchema.parse({
        ...input,
        endpointUrl,
        origin
      }),
      addresses
    }
  }

  async validate(secret?: string, config?: OpenAICompatibleProviderConfig): Promise<void> {
    if (!secret) throw new GatewayProviderError('invalid_key', false, 'An API key is required.')
    const endpoint = this.requireConfig(config)
    const models = await this.listModels(secret, endpoint)
    if (!models.includes(endpoint.modelId)) {
      throw new GatewayProviderError(
        'model_missing',
        false,
        'The configured model was not returned by the provider.'
      )
    }
  }

  async listModels(secret: string, rawConfig: OpenAICompatibleProviderConfig): Promise<string[]> {
    const config = this.requireConfig(rawConfig)
    const addresses = await this.resolveEndpoint(config)
    const url = endpointPath(config.endpointUrl, 'models')
    const response = await this.request(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${secret}`, accept: 'application/json' },
      addresses
    })
    try {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw statusError(response.statusCode)
      }
      const bytes = await readBoundedBody(
        response.body,
        OPENAI_COMPATIBLE_LIMITS.maxModelListBytes,
        undefined
      )
      let raw: unknown
      try {
        raw = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        throw new GatewayProviderError(
          'invalid_model_list',
          false,
          'The provider returned an invalid model list.'
        )
      }
      const parsed = ModelListSchema.safeParse(raw)
      if (!parsed.success) {
        throw new GatewayProviderError(
          'invalid_model_list',
          false,
          'The provider returned an invalid model list.'
        )
      }
      const ids = new Set<string>()
      for (const entry of parsed.data.data) {
        const id = ProviderModelIdSchema.safeParse(entry.id)
        if (id.success && !looksLikeSecret(id.data)) ids.add(id.data)
        if (ids.size >= OPENAI_COMPATIBLE_LIMITS.maxModels) break
      }
      return [...ids]
    } finally {
      response.dispose()
    }
  }

  async *streamChat(
    prompt: string,
    secret?: string,
    signal?: AbortSignal,
    rawConfig?: OpenAICompatibleProviderConfig
  ): AsyncGenerator<string, GatewayUsage, void> {
    const config = this.requireConfig(rawConfig)
    if (!secret) throw new GatewayProviderError('invalid_key', false, 'An API key is required.')
    if (signal?.aborted) throw signal.reason
    if (prompt.length > OPENAI_COMPATIBLE_LIMITS.maxPromptChars) {
      throw new GatewayProviderError(
        'request_too_large',
        false,
        'The prompt exceeds the size limit.'
      )
    }
    const inputTokensEstimate = estimateTokens(prompt.length)
    if (
      Buffer.byteLength(prompt, 'utf8') > OPENAI_COMPATIBLE_LIMITS.maxInputTokens ||
      inputTokensEstimate > OPENAI_COMPATIBLE_LIMITS.maxInputTokens
    ) {
      throw new GatewayProviderError('token_limit', false, 'The prompt exceeds the token limit.')
    }

    const addresses = await this.resolveEndpoint(config)
    const response = await this.request(endpointPath(config.endpointUrl, 'chat/completions'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        accept: 'text/event-stream'
      },
      body: JSON.stringify({
        model: config.modelId,
        messages: [{ role: 'user', content: prompt }],
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: OPENAI_COMPATIBLE_LIMITS.maxOutputTokens
      }),
      signal,
      addresses
    })

    let bytesReceived = 0
    let responseCharacters = 0
    let reportedInputTokens: number | undefined
    let reportedOutputTokens: number | undefined
    try {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw statusError(response.statusCode)
      }

      const decoder = new TextDecoder()
      let lineBuffer = ''
      let eventLines: string[] = []
      let eventBytes = 0
      let dropEvent = false
      const processEvent = (lines: string[]): string | null => {
        const payload = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n')
        if (!payload || payload === '[DONE]') return null
        let value: unknown
        try {
          value = JSON.parse(payload)
        } catch {
          return null
        }
        const parsed = ChunkSchema.safeParse(value)
        if (!parsed.success) return null
        const usage = parsed.data.usage
        if (usage?.prompt_tokens !== undefined) reportedInputTokens = usage.prompt_tokens
        if (usage?.completion_tokens !== undefined) reportedOutputTokens = usage.completion_tokens
        return parsed.data.choices?.[0]?.delta?.content ?? null
      }
      const consumeLine = (line: string): string | null => {
        const normalized = line.endsWith('\r') ? line.slice(0, -1) : line
        eventBytes += Buffer.byteLength(normalized, 'utf8') + 1
        if (eventBytes > OPENAI_COMPATIBLE_LIMITS.maxEventBytes) {
          dropEvent = true
          eventLines = []
        }
        if (normalized === '') {
          const text = dropEvent ? null : processEvent(eventLines)
          eventLines = []
          eventBytes = 0
          dropEvent = false
          return text
        }
        if (!dropEvent && !normalized.startsWith(':')) eventLines.push(normalized)
        return null
      }

      for await (const chunk of response.body) {
        if (signal?.aborted) throw signal.reason
        bytesReceived += chunk.byteLength
        if (bytesReceived > OPENAI_COMPATIBLE_LIMITS.maxResponseBytes) {
          throw new GatewayProviderError(
            'response_too_large',
            false,
            'The provider response exceeded the size limit.',
            true
          )
        }
        lineBuffer += decoder.decode(chunk, { stream: true })
        let lineEnd = lineBuffer.indexOf('\n')
        while (lineEnd >= 0) {
          const line = lineBuffer.slice(0, lineEnd)
          lineBuffer = lineBuffer.slice(lineEnd + 1)
          const text = consumeLine(line)
          if (text) {
            responseCharacters += text.length
            if (
              responseCharacters > OPENAI_COMPATIBLE_LIMITS.maxResponseChars ||
              Buffer.byteLength(text, 'utf8') + Buffer.byteLength(lineBuffer, 'utf8') >
                OPENAI_COMPATIBLE_LIMITS.maxResponseBytes
            ) {
              throw new GatewayProviderError(
                'response_too_large',
                false,
                'The provider response exceeded the size limit.',
                true
              )
            }
            yield text
          }
          lineEnd = lineBuffer.indexOf('\n')
        }
        if (Buffer.byteLength(lineBuffer, 'utf8') > OPENAI_COMPATIBLE_LIMITS.maxEventBytes) {
          lineBuffer = ''
          eventLines = []
          eventBytes = 0
          dropEvent = true
        }
      }
      if (signal?.aborted) throw signal.reason
      lineBuffer += decoder.decode()
      if (lineBuffer) {
        const text = consumeLine(lineBuffer)
        if (text) {
          responseCharacters += text.length
          if (responseCharacters > OPENAI_COMPATIBLE_LIMITS.maxResponseChars) {
            throw new GatewayProviderError(
              'response_too_large',
              false,
              'The provider response exceeded the character limit.',
              true
            )
          }
          yield text
        }
      }

      const inputTokens = reportedInputTokens ?? estimateTokens(prompt.length)
      const outputTokens = reportedOutputTokens ?? estimateTokens(responseCharacters)
      if (
        inputTokens > OPENAI_COMPATIBLE_LIMITS.maxInputTokens ||
        outputTokens > OPENAI_COMPATIBLE_LIMITS.maxOutputTokens
      ) {
        throw new GatewayProviderError(
          'token_limit',
          false,
          'The provider response exceeded the token limit.',
          bytesReceived > 0
        )
      }
      return {
        inputTokens,
        outputTokens,
        source:
          reportedInputTokens !== undefined && reportedOutputTokens !== undefined
            ? 'reported'
            : 'estimate'
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof GatewayProviderError) {
        if (error.responseBytesReceived || bytesReceived === 0) throw error
        throw new GatewayProviderError(
          error.code,
          error.retryable,
          error.message,
          bytesReceived > 0
        )
      }
      throw new GatewayProviderError(
        'invalid_response',
        false,
        'The provider returned an invalid response.',
        bytesReceived > 0
      )
    } finally {
      response.dispose()
    }
  }

  private requireConfig(config?: OpenAICompatibleProviderConfig): OpenAICompatibleProviderConfig {
    if (!config) {
      throw new GatewayProviderError(
        'provider_not_configured',
        false,
        'Configure the compatible provider before using it.'
      )
    }
    return OpenAICompatibleProviderConfigSchema.parse(config)
  }

  private async resolveEndpoint(
    config: OpenAICompatibleProviderConfig
  ): Promise<ResolvedAddress[]> {
    const validated = await this.validateAndResolveEndpoint({
      endpointUrl: config.endpointUrl,
      modelId: config.modelId,
      privateAddressConfirmation: config.privateAddressConfirmation,
      freeNotBilled: config.freeNotBilled,
      inputPriceNanoUsdPerMillion: config.inputPriceNanoUsdPerMillion,
      outputPriceNanoUsdPerMillion: config.outputPriceNanoUsdPerMillion
    })
    if (validated.config.origin !== config.origin) {
      throw new GatewayProviderError(
        'endpoint_changed',
        false,
        'The configured provider origin changed. Re-enter its API key.'
      )
    }
    return validated.addresses
  }
}

export function estimateTokens(characterCount: number): number {
  return Math.max(1, Math.ceil(characterCount / 4))
}

function endpointPath(endpointUrl: string, path: 'models' | 'chat/completions'): URL {
  const url = new URL(endpointUrl)
  const prefix = url.pathname.replace(/\/+$/, '')
  url.pathname = `${prefix}/${path}`.replace(/^\/\//, '/')
  return url
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    (isIP(hostname) > 0 && classifyAddress(hostname, isIP(hostname)).loopback)
  )
}

interface AddressClass {
  loopback: boolean
  private: boolean
  linkLocal: boolean
  metadata: boolean
  reserved: boolean
}

function classifyAddress(address: string, family: number): AddressClass {
  const mappedIpv4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  if (family === 6 && mappedIpv4) return classifyAddress(mappedIpv4[1], 4)
  if (family === 6 && address.toLowerCase().startsWith('::ffff:')) {
    return { loopback: false, private: false, linkLocal: false, metadata: false, reserved: true }
  }

  if (family === 4) {
    const loopback = checkSubnet('127.0.0.0', 8, address, 'ipv4')
    const linkLocal = checkSubnet('169.254.0.0', 16, address, 'ipv4')
    const privateAddress =
      checkSubnet('10.0.0.0', 8, address, 'ipv4') ||
      checkSubnet('172.16.0.0', 12, address, 'ipv4') ||
      checkSubnet('192.168.0.0', 16, address, 'ipv4') ||
      checkSubnet('100.64.0.0', 10, address, 'ipv4')
    const reserved =
      checkSubnet('0.0.0.0', 8, address, 'ipv4') ||
      checkSubnet('192.0.0.0', 24, address, 'ipv4') ||
      checkSubnet('192.0.2.0', 24, address, 'ipv4') ||
      checkSubnet('192.88.99.0', 24, address, 'ipv4') ||
      checkSubnet('198.18.0.0', 15, address, 'ipv4') ||
      checkSubnet('198.51.100.0', 24, address, 'ipv4') ||
      checkSubnet('203.0.113.0', 24, address, 'ipv4') ||
      checkSubnet('224.0.0.0', 4, address, 'ipv4') ||
      checkSubnet('240.0.0.0', 4, address, 'ipv4')
    return {
      loopback,
      private: privateAddress,
      linkLocal,
      metadata: linkLocal && address === '169.254.169.254',
      reserved
    }
  }

  const loopback = address.toLowerCase() === '::1'
  const linkLocal = checkSubnet('fe80::', 10, address, 'ipv6')
  const privateAddress = checkSubnet('fc00::', 7, address, 'ipv6')
  const reserved =
    address === '::' ||
    checkSubnet('ff00::', 8, address, 'ipv6') ||
    checkSubnet('2001:db8::', 32, address, 'ipv6')
  const metadata =
    address.toLowerCase() === 'fd20:ce::254' || address.toLowerCase() === 'fd00:ec2::254'
  return { loopback, private: privateAddress, linkLocal, metadata, reserved }
}

function checkSubnet(
  subnet: string,
  prefix: number,
  address: string,
  type: 'ipv4' | 'ipv6'
): boolean {
  const blockList = new BlockList()
  blockList.addSubnet(subnet, prefix, type)
  return blockList.check(address, type)
}

function canonicalAddress(address: string, family: number): string {
  return family === 6 ? address.toLowerCase() : address
}

function looksLikeSecret(value: string): boolean {
  return (
    /^(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|Bearer\s)/i.test(
      value
    ) || /^[A-Za-z0-9]{40,}$/.test(value)
  )
}

function statusError(statusCode: number): GatewayProviderError {
  if (statusCode >= 300 && statusCode < 400) {
    return new GatewayProviderError(
      'redirect_blocked',
      false,
      'The provider redirected the request. Redirects are not followed.',
      true
    )
  }
  const error = providerHttpError(statusCode)
  return new GatewayProviderError(error.code, error.retryable, error.message, true)
}

async function readBoundedBody(
  body: AsyncIterable<Uint8Array>,
  maximumBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let totalBytes = 0
  for await (const part of body) {
    if (signal?.aborted) throw signal.reason
    totalBytes += part.byteLength
    if (totalBytes > maximumBytes) {
      throw new GatewayProviderError(
        'response_too_large',
        false,
        'The provider response exceeded the size limit.',
        true
      )
    }
    parts.push(part)
  }
  const result = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  return result
}

function requestPinned(
  url: URL,
  input: OpenAICompatibleHttpRequestInput
): Promise<OpenAICompatibleHttpResponse> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const totalTimer = setTimeout(() => {
      timedOut = true
      request.destroy(new Error('timeout'))
    }, OPENAI_COMPATIBLE_LIMITS.totalTimeoutMs)
    const firstAddress = input.addresses[0]
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (typeof options === 'object' && options.all) {
        callback(null, input.addresses)
      } else {
        callback(null, firstAddress.address, firstAddress.family)
      }
    }
    const options: HttpRequestOptions & HttpsRequestOptions = {
      method: input.method,
      headers: input.headers,
      agent: false,
      lookup: pinnedLookup,
      signal: input.signal,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {})
    }
    const clearTimers = (): void => {
      clearTimeout(connectTimer)
      clearTimeout(totalTimer)
    }
    const onResponse = (response: IncomingMessage): void => {
      response.once('end', clearTimers)
      response.once('close', clearTimers)
      resolve({
        statusCode: response.statusCode ?? 0,
        body: response,
        dispose: () => {
          clearTimers()
          if (!response.complete) response.destroy()
        }
      })
    }
    const request =
      url.protocol === 'https:'
        ? httpsRequest(url, options, onResponse)
        : httpRequest(url, options, onResponse)
    const connectTimer = setTimeout(() => {
      timedOut = true
      request.destroy(new Error('connect timeout'))
    }, OPENAI_COMPATIBLE_LIMITS.connectTimeoutMs)
    request.once('socket', (socket: Socket) => {
      const connected = (): void => {
        if (connectTimer) clearTimeout(connectTimer)
      }
      if (url.protocol === 'https:') socket.once('secureConnect', connected)
      else socket.once('connect', connected)
    })
    request.once('error', () => {
      clearTimers()
      reject(
        new GatewayProviderError(
          timedOut ? 'provider_timeout' : 'network_error',
          !timedOut,
          timedOut ? 'The provider request timed out.' : 'Could not reach the provider.'
        )
      )
    })
    if (input.body) request.write(input.body)
    request.end()
  })
}
