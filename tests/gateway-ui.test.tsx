// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Gateway from '../src/renderer/src/components/Gateway'
import type {
  GatewayApi,
  GatewayDashboard,
  GatewayKey,
  GatewayProviderConsentStatus,
  OpenAICompatibleEndpointInput,
  OpenAICompatibleEndpointView
} from '../src/shared/gateway'

const compatibleKey: GatewayKey = {
  id: 'b8145c9b-e6db-449c-b226-1da159531147',
  provider: 'openai-compatible',
  origin: 'https://provider.example.test',
  label: 'Compatible test key',
  maskedKey: '••••••••',
  status: 'enabled',
  health: 'healthy',
  monthlyBudgetNanoUsd: 1_000_000_000,
  monthSpendNanoUsd: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastValidatedAt: '2026-01-01T00:00:00.000Z'
}

const endpoint: OpenAICompatibleEndpointView = {
  endpointUrl: 'https://provider.example.test/v1',
  origin: 'https://provider.example.test',
  host: 'provider.example.test',
  modelId: 'configured-model',
  freeNotBilled: true,
  inputPriceNanoUsdPerMillion: null,
  outputPriceNanoUsdPerMillion: null
}

function makeDashboard(
  keys: GatewayKey[] = [compatibleKey],
  requests: GatewayDashboard['requests'] = [],
  costByProvider: GatewayDashboard['costByProvider'] = []
): GatewayDashboard {
  return {
    keys,
    requests,
    dailyCosts: [],
    costByProvider,
    costByTool: [],
    costByKey: []
  }
}

function renderGateway({
  savedEndpoint = endpoint,
  keys = [compatibleKey],
  requests = [],
  costByProvider = []
}: {
  savedEndpoint?: OpenAICompatibleEndpointView | null
  keys?: GatewayKey[]
  requests?: GatewayDashboard['requests']
  costByProvider?: GatewayDashboard['costByProvider']
} = {}): {
  container: HTMLElement
  configureCompatibleEndpoint: ReturnType<typeof vi.fn<GatewayApi['configureCompatibleEndpoint']>>
  listCompatibleModels: ReturnType<typeof vi.fn<GatewayApi['listCompatibleModels']>>
  testCompatibleConnection: ReturnType<typeof vi.fn<GatewayApi['testCompatibleConnection']>>
} {
  let currentEndpoint = savedEndpoint
  const configureCompatibleEndpoint = vi.fn<GatewayApi['configureCompatibleEndpoint']>(
    async (input: OpenAICompatibleEndpointInput) => {
      const url = new URL(input.endpointUrl)
      currentEndpoint = {
        endpointUrl: url.href,
        origin: url.origin,
        host: url.hostname,
        modelId: input.modelId,
        freeNotBilled: input.freeNotBilled,
        inputPriceNanoUsdPerMillion: input.inputPriceNanoUsdPerMillion,
        outputPriceNanoUsdPerMillion: input.outputPriceNanoUsdPerMillion
      }
      return currentEndpoint
    }
  )
  const listCompatibleModels = vi.fn<GatewayApi['listCompatibleModels']>(async () => ({
    models: []
  }))
  const testCompatibleConnection = vi.fn<GatewayApi['testCompatibleConnection']>(async () => ({
    host: endpoint.host,
    modelId: endpoint.modelId,
    mayCountAgainstUsage: true
  }))
  const consentStatuses: GatewayProviderConsentStatus[] = currentEndpoint
    ? [
        {
          provider: 'openai-compatible',
          origin: currentEndpoint.origin,
          modelId: currentEndpoint.modelId,
          grantedAt: null,
          expiresAt: null,
          consented: false
        }
      ]
    : []
  const gateway: Partial<GatewayApi> = {
    getDashboard: vi.fn(async () => makeDashboard(keys, requests, costByProvider)),
    onRequestLogged: vi.fn(() => () => undefined),
    getProviderConsents: vi.fn(async () => consentStatuses),
    grantProviderConsent: vi.fn(async (input) => ({
      provider: input.provider,
      origin: currentEndpoint?.origin ?? endpoint.origin,
      modelId: input.modelId,
      grantedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-31T00:00:00.000Z',
      consented: true
    })),
    revokeProviderConsent: vi.fn(async (input) => ({
      provider: input.provider,
      origin: currentEndpoint?.origin ?? endpoint.origin,
      modelId: input.modelId,
      grantedAt: null,
      expiresAt: null,
      consented: false
    })),
    getCompatibleEndpoint: vi.fn(async () => currentEndpoint),
    configureCompatibleEndpoint,
    clearCompatibleEndpoint: vi.fn(async () => undefined),
    addCompatibleKey: vi.fn(async () => compatibleKey),
    listCompatibleModels,
    testCompatibleConnection,
    addKey: vi.fn(async () => compatibleKey),
    validateKey: vi.fn(async () => compatibleKey),
    rotateKey: vi.fn(async () => compatibleKey),
    revokeKey: vi.fn(async () => undefined),
    setKeyEnabled: vi.fn(async () => compatibleKey),
    setMonthlyBudget: vi.fn(async () => compatibleKey)
  }
  Object.defineProperty(window, 'orbit', {
    configurable: true,
    value: { gateway }
  })

  const { container } = render(<Gateway />)
  return {
    container,
    configureCompatibleEndpoint,
    listCompatibleModels,
    testCompatibleConnection
  }
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'orbit')
  vi.restoreAllMocks()
})

describe('Gateway compatible-provider UI', () => {
  it('shows terms, punycode host, masked key, and only tests the connection on a click', async () => {
    const { container, testCompatibleConnection } = renderGateway()
    await screen.findByText('Resolved host:')

    expect(
      container.querySelector(
        '[aria-labelledby="compatible-heading"] .compatible-terms-note'
      )?.textContent
    ).toMatch(/Free tiers may log or use prompts/)
    expect(screen.getByText('provider.example.test')).toBeTruthy()
    expect(
      Array.from(container.querySelectorAll('.key-card .setting-description')).some((element) =>
        element.textContent?.includes('••••••••')
      )
    ).toBe(true)
    expect(
      container
        .querySelector('[aria-labelledby="compatible-heading"] input[type="password"]')
        ?.getAttribute('type')
    ).toBe('password')
    expect(
      screen.getByText(/Test connection sends a tiny fixed prompt and may count against usage/)
    ).toBeTruthy()
    expect(testCompatibleConnection).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole('combobox', { name: 'Key for model list and test' }), {
      target: { value: compatibleKey.id }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => expect(testCompatibleConnection).toHaveBeenCalledWith(compatibleKey.id))
    expect(await screen.findByText(/Connected to provider\.example\.test/)).toBeTruthy()
  })

  it('requires confirmation before saving an origin change and explains key deletion', async () => {
    const { container, configureCompatibleEndpoint } = renderGateway()
    await screen.findByText('Resolved host:')

    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://other.example.test/v1' }
    })
    expect(screen.getByText(/Changing the origin deletes the stored key/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save endpoint' }).hasAttribute('disabled')).toBe(
      true
    )
    const originConfirmation = screen.getByLabelText(
      /Changing the origin deletes the stored key/
    ) as HTMLInputElement
    fireEvent.click(originConfirmation)
    await waitFor(() => expect(originConfirmation.checked).toBe(true))
    fireEvent.submit(container.querySelector('.compatible-endpoint-form') as HTMLFormElement)

    await waitFor(() => expect(configureCompatibleEndpoint).toHaveBeenCalledOnce())
    expect(configureCompatibleEndpoint.mock.calls[0]?.[0]).toMatchObject({
      endpointUrl: 'https://other.example.test/v1',
      freeNotBilled: true,
      inputPriceNanoUsdPerMillion: null,
      outputPriceNanoUsdPerMillion: null
    })
    expect(
      await screen.findByText(/previous origin key was deleted and must be entered again/)
    ).toBeTruthy()
  })

  it('previews non-ASCII hostnames in punycode', async () => {
    const { container } = renderGateway()
    await screen.findByText('Resolved host:')
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://bücher.example/v1' }
    })
    expect(container.querySelector('.compatible-host-preview strong')?.textContent).toBe(
      'xn--bcher-kva.example'
    )
  })

  it('surfaces endpoint validation errors and renders hostile model names and errors as text', async () => {
    const { container, configureCompatibleEndpoint, listCompatibleModels } = renderGateway()
    await screen.findByText('Resolved host:')
    const hostileModel = '<img src=x onerror=alert(1)>'
    listCompatibleModels.mockResolvedValue({ models: [hostileModel] })
    fireEvent.change(screen.getByRole('combobox', { name: 'Key for model list and test' }), {
      target: { value: compatibleKey.id }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Load model list' }))
    await waitFor(() =>
      expect((container.querySelector('datalist option') as HTMLOptionElement | null)?.value).toBe(
        hostileModel
      )
    )
    expect(container.querySelector('img')).toBeNull()

    const validationMessage = 'Remove query parameters from the provider endpoint URL.'
    configureCompatibleEndpoint.mockRejectedValueOnce(new Error(validationMessage))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://provider.example.test/v1?token=hidden' }
    })
    fireEvent.submit(container.querySelector('.compatible-endpoint-form') as HTMLFormElement)
    await waitFor(() =>
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toContain(
        validationMessage
      )
    )
    expect(container.querySelector('img')).toBeNull()
  })

  it('supports an explicit free / not billed selection', async () => {
    const { configureCompatibleEndpoint } = renderGateway({ savedEndpoint: null, keys: [] })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://provider.example.test/v1' }
    })
    fireEvent.change(screen.getByLabelText('Model ID'), {
      target: { value: 'configured-model' }
    })
    fireEvent.click(screen.getByLabelText(/This provider is free \/ not billed/))
    fireEvent.click(screen.getByRole('button', { name: 'Save endpoint' }))

    await waitFor(() => expect(configureCompatibleEndpoint).toHaveBeenCalledOnce())
    expect(configureCompatibleEndpoint.mock.calls[0]?.[0]).toMatchObject({
      freeNotBilled: true,
      inputPriceNanoUsdPerMillion: null,
      outputPriceNanoUsdPerMillion: null
    })
  })

  it('marks estimated usage beside tokens and cost and labels unbilled costs', async () => {
    const requestId = 'c7d3209c-9dba-4d35-9b41-63255e77631d'
    const { container } = renderGateway({
      requests: [
        {
          id: requestId,
          createdAt: '2026-01-01T00:00:00.000Z',
          provider: 'openai-compatible',
          model: 'configured-model',
          keyId: compatibleKey.id,
          tool: 'chat',
          inputTokens: 10,
          outputTokens: 4,
          usageSource: 'estimate',
          notBilledByProvider: true,
          costNanoUsd: 0,
          latencyMs: 1,
          status: 'success',
          errorCode: null
        }
      ],
      costByProvider: [
        {
          id: 'openai-compatible:not-billed',
          label: 'openai-compatible',
          costNanoUsd: 0,
          notBilledByProvider: true
        }
      ]
    })

    await screen.findByText('Recent requests')
    const row = container.querySelector('.request-table tbody tr')
    expect(row?.querySelectorAll('td')[4]?.textContent).toContain('Estimate')
    expect(row?.querySelectorAll('td')[5]?.textContent).toContain('Estimate')
    expect(row?.querySelectorAll('td')[5]?.textContent).toContain('Not billed by this provider')
    expect(screen.getAllByText('Not billed by this provider')).toHaveLength(2)
  })
})
