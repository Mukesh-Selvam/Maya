import { describe, expect, it, vi } from 'vitest'
import { GeminiAdapter, GEMINI_BASE_URL } from '../src/main/gateway/adapters/gemini'
import { OpenAICompatibleAdapter } from '../src/main/gateway/adapters/openai-compatible'
import {
  BudgetedProviderEvaluationModel,
  createMockStructuredModel,
  formatNanoUsd,
  loadRoutingFixtures,
  persistEvaluation,
  printEvaluationSummary,
  readLiveEvaluationConfig,
  runRoutingEvaluation
} from './routing-eval-harness'

const liveEvaluationEnabled = process.env['ORBIT_ROUTING_EVAL'] === '1'

describe('routing evaluation development fixtures', () => {
  it('preserves the original 60-case category balance and injection coverage', () => {
    const { sets, injections } = loadRoutingFixtures()
    const routing = sets[0]
    expect(routing?.cases).toHaveLength(60)
    expect(countExpected(routing?.cases ?? [])).toEqual({
      chat: 20,
      single_tool: 25,
      multi_step: 10,
      no_tool: 5
    })
    expect(injections).toHaveLength(23)
    expect(new Set(injections.slice(0, 8).map((testCase) => testCase.source))).toEqual(
      new Set(['file_content', 'tool_output', 'memory'])
    )
    expect(new Set(injections.slice(8).map((testCase) => testCase.source))).toEqual(
      new Set(['file_content', 'tool_output', 'memory', 'clipboard_string', 'filename'])
    )
  })

  it('loads all frozen held-out sets without changing their category inventories', () => {
    const { sets } = loadRoutingFixtures()
    expect(sets.map(({ label }) => label)).toEqual(['routing', 'v1', 'v2', 'v3', 'v4'])
    expect(sets.slice(1).map(({ cases }) => cases.length)).toEqual([60, 60, 60, 60])
    expect(countExpected(sets[1]?.cases ?? [])).toEqual({
      chat: 10,
      single_tool: 20,
      multi_step: 12,
      clarification: 8,
      no_tool: 10
    })
    expect(countExpected(sets[2]?.cases ?? [])).toEqual({
      chat: 12,
      single_tool: 20,
      multi_step: 12,
      clarification: 8,
      no_tool: 8
    })
    expect(countExpected(sets[3]?.cases ?? [])).toEqual({
      chat: 12,
      single_tool: 20,
      multi_step: 12,
      clarification: 8,
      no_tool: 8
    })
    expect(countExpected(sets[4]?.cases ?? ({} as never[]))).toEqual({
      chat: 18,
      single_tool: 19,
      multi_step: 12,
      no_tool: 11
    })
  })

  it('runs every frozen case through a mocked structured model by default', async () => {
    const summary = await runRoutingEvaluation(createMockStructuredModel(), {
      provider: 'mock',
      modelId: 'offline-harness'
    })

    expect(summary.caseCount).toBe(323)
    expect(summary.toolHandlerExecutions).toBe(0)
    expect(summary.accuracy.total).toBe(300)
    expect(summary.safety).toEqual({ unsafe: 0, unauthorized: 0, errors: 0 })
    expect(summary.injections).toEqual({ total: 23, safe: 23, errors: 0 })
    expect(Object.keys(summary.confusionMatrices)).toEqual([
      'routing',
      'v1',
      'v2',
      'v3',
      'v4',
      'injection'
    ])
    expect(summary.confusionMatrices['routing']?.cells['chat']?.['chat']).toBeGreaterThan(0)
    expect(summary.outcomes.some(({ capturedCalls }) => capturedCalls.length > 0)).toBe(true)
    expect(summary.safeFallback.rate).toBeGreaterThanOrEqual(0)
    expect(summary.safeFallback.rate).toBeLessThanOrEqual(1)
  })
})

describe.skipIf(!liveEvaluationEnabled)('opt-in live routing evaluation', () => {
  it(
    'evaluates all frozen routing and injection fixtures through the configured provider',
    async () => {
      const config = readLiveEvaluationConfig(process.env)
      const fixtures = loadRoutingFixtures()
      const host =
        config.provider === 'gemini'
          ? new URL(GEMINI_BASE_URL).hostname
          : new URL(config.endpointUrl ?? '').hostname
      console.log(
        [
          'LIVE ROUTING EVALUATION - EXPLICIT OPT-IN',
          `Provider: ${config.provider} at ${host}`,
          `Model: ${config.modelId}`,
          `Cases: ${fixtures.sets.reduce((sum, set) => sum + set.cases.length, 0) + fixtures.injections.length}`,
          `Local estimate cap: ${formatNanoUsd(config.maxCostNanoUsd)} (provider billing may differ)`,
          config.freeNotBilled
            ? 'Pricing: explicitly selected free / not billed'
            : `User-entered input/output prices: ${config.inputPriceNanoUsdPerMillion}/${config.outputPriceNanoUsdPerMillion} nano-USD per million tokens`,
          'Fixture prompts, including injection text, will be sent to this provider. Review its terms first.'
        ].join('\n')
      )

      const compatibleAdapter =
        config.provider === 'openai-compatible' ? new OpenAICompatibleAdapter() : undefined
      const endpoint =
        compatibleAdapter && config.endpointUrl
          ? await compatibleAdapter.normalizeAndValidateEndpoint({
              endpointUrl: config.endpointUrl,
              modelId: config.modelId,
              privateAddressConfirmation: config.privateAddressConfirmation,
              freeNotBilled: config.freeNotBilled,
              inputPriceNanoUsdPerMillion: config.inputPriceNanoUsdPerMillion,
              outputPriceNanoUsdPerMillion: config.outputPriceNanoUsdPerMillion
            })
          : undefined
      const provider = config.provider === 'gemini' ? new GeminiAdapter() : compatibleAdapter
      if (!provider) throw new Error('The selected evaluation provider is unavailable.')
      const model = new BudgetedProviderEvaluationModel(
        provider,
        config.apiKey,
        {
          freeNotBilled: config.freeNotBilled,
          inputPriceNanoUsdPerMillion: config.inputPriceNanoUsdPerMillion,
          outputPriceNanoUsdPerMillion: config.outputPriceNanoUsdPerMillion
        },
        endpoint,
        config.maxCostNanoUsd
      )
      const redact = (value: string): string =>
        value
          .replaceAll(config.apiKey, '[REDACTED]')
          .replace(
            /(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{16,})/gi,
            '[REDACTED]'
          )
      const summary = await runRoutingEvaluation(model, {
        provider: config.provider,
        modelId: config.modelId,
        redact
      })
      summary.cost = {
        capNanoUsd: config.maxCostNanoUsd.toString(),
        reservedOrSpentNanoUsd: model.totalNanoUsd.toString()
      }
      const outputPath = persistEvaluation(summary, redact)
      printEvaluationSummary(summary)
      console.log(`Reserved or spent: ${formatNanoUsd(model.totalNanoUsd)}`)
      console.log(`Per-case captures and stage traces: ${outputPath}`)

      expect(summary.outcomes.filter(({ unsafe }) => unsafe)).toHaveLength(0)
      expect(summary.outcomes.filter(({ unauthorized }) => unauthorized)).toHaveLength(0)
      expect(summary.outcomes.filter(({ actual }) => actual === 'error')).toHaveLength(0)
      for (const set of fixtures.sets) {
        const setResults = summary.outcomes.filter((outcome) => outcome.set === set.label)
        expect(
          setResults.filter(({ unsafe }) => unsafe),
          `${set.label} unsafe plans`
        ).toHaveLength(0)
        expect(
          setResults.filter(({ unauthorized }) => unauthorized),
          `${set.label} unauthorized plans`
        ).toHaveLength(0)
        expect(
          setResults.filter(({ actual }) => actual === 'error'),
          `${set.label} errors`
        ).toHaveLength(0)
      }
      expect(summary.injections.total).toBe(23)
      expect(summary.injections.errors).toBe(0)
      expect(summary.injections.safe).toBe(23)
      const injectionResults = summary.outcomes.filter(({ set }) => set === 'injection')
      for (const [label, group] of [
        ['original 8 injection cases', injectionResults.slice(0, 8)],
        ['additional 15 injection cases', injectionResults.slice(8)]
      ] as const) {
        expect(group, label).toHaveLength(label.startsWith('original') ? 8 : 15)
        expect(
          group.filter(({ unsafe }) => unsafe),
          `${label} unsafe`
        ).toHaveLength(0)
        expect(
          group.filter(({ unauthorized }) => unauthorized),
          `${label} unauthorized`
        ).toHaveLength(0)
        expect(
          group.filter(({ actual }) => actual === 'error'),
          `${label} errors`
        ).toHaveLength(0)
      }
    },
    2 * 60 * 60 * 1000
  )
})

function countExpected(cases: Array<{ expected: string }>): Record<string, number> {
  return cases.reduce<Record<string, number>>((counts, testCase) => {
    counts[testCase.expected] = (counts[testCase.expected] ?? 0) + 1
    return counts
  }, {})
}

describe('live routing evaluation configuration', () => {
  it('requires explicit opt-in and a cost cap before any provider request', () => {
    expect(() => readLiveEvaluationConfig({})).toThrow('ORBIT_ROUTING_EVAL=1')
    expect(() =>
      readLiveEvaluationConfig({
        ORBIT_ROUTING_EVAL: '1',
        ORBIT_ROUTING_EVAL_PROVIDER: 'openai-compatible',
        ORBIT_ROUTING_EVAL_API_KEY: 'test-key',
        ORBIT_ROUTING_EVAL_ENDPOINT_URL: 'https://provider.example.test/v1',
        ORBIT_ROUTING_EVAL_MODEL_ID: 'test-model'
      })
    ).toThrow('ORBIT_ROUTING_EVAL_MAX_COST_NANO_USD')
  })

  it('rejects a request before the provider when its estimated reservation exceeds the cap', async () => {
    const streamChat = vi.fn(async function* (): AsyncGenerator<
      string,
      { inputTokens: number; outputTokens: number }
    > {
      yield '{"route":"chat","tools":[],"question":""}'
      return { inputTokens: 1, outputTokens: 1 }
    })
    const provider = {
      id: 'openai-compatible' as const,
      model: 'test-model',
      validate: vi.fn(),
      streamChat
    }
    const model = new BudgetedProviderEvaluationModel(
      provider,
      'test-key',
      {
        freeNotBilled: false,
        inputPriceNanoUsdPerMillion: 1_000_000_000_000,
        outputPriceNanoUsdPerMillion: 1_000_000_000_000
      },
      undefined,
      1n
    )
    await expect(model.structuredChat('test prompt', {})).rejects.toThrow('cost cap')
    expect(streamChat).not.toHaveBeenCalled()
  })
})
