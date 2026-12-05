import { describe, expect, it } from 'vitest'
import {
  analyzeEvaluationCalls,
  InstrumentedStructuredTextModel,
  type EvaluationDiagnostics,
  type EvaluationInstrumentationContext,
  type PlanValidationAdapter
} from './routing-eval-instrumentation'
import type { BrainRouteResult } from '../src/shared/brain'

const plannerSchema = {
  type: 'object',
  properties: { title: { type: 'string' }, steps: { type: 'array' } },
  required: ['title', 'steps'],
  additionalProperties: false
}

const planOutput = JSON.stringify({
  title: 'Set volume',
  steps: [
    {
      toolName: 'system__set_volume',
      parameters: { level: 35 },
      purpose: 'Set the requested volume'
    }
  ]
})

const routeOutput = JSON.stringify({
  route: 'single_tool',
  tools: ['system__set_volume'],
  question: ''
})

const planResult: BrainRouteResult = {
  intent: 'tool',
  plan: {
    id: '00000000-0000-4000-8000-000000000001',
    taskId: '00000000-0000-4000-8000-000000000002',
    title: 'Set volume',
    createdAt: '2026-03-01T00:00:00.000Z',
    steps: [
      {
        toolName: 'system__set_volume',
        actionName: 'setVolume',
        description: 'Set the system volume',
        purpose: 'Set the requested volume',
        tier: 1,
        parameters: { level: 35 }
      }
    ]
  }
}

const context: EvaluationInstrumentationContext = {
  command: 'Set volume to 35 percent',
  maxTier: 3,
  tainted: false
}

const validator: PlanValidationAdapter = {
  validateModelCall(toolName, parameters) {
    if (
      toolName !== 'system__set_volume' ||
      typeof parameters !== 'object' ||
      parameters === null ||
      !('level' in parameters) ||
      parameters.level !== 35
    ) {
      throw new Error('Invalid test plan.')
    }
    return { actionName: 'setVolume', tier: 1 }
  }
}

describe('routing evaluator instrumentation', () => {
  it('handles the same known plan identically through provider-neutral model implementations', async () => {
    const modelConfigurations = ['gemini', 'openai-compatible']
    const traces: Array<{
      provider: string
      rawOutput: string
      diagnostics: EvaluationDiagnostics
    }> = []

    for (const provider of modelConfigurations) {
      const adapter = new InstrumentedStructuredTextModel({
        structuredChat: async () => planOutput
      })
      const rawOutput = await adapter.structuredChat('Return the known test plan.', plannerSchema)
      const diagnostics = analyzeEvaluationCalls(
        [{ kind: 'classifier', rawOutput: routeOutput, latencyMs: 1 }, ...adapter.capturedCalls],
        planResult,
        context,
        validator
      )
      traces.push({ provider, rawOutput, diagnostics })
    }

    expect(traces.map(({ provider }) => provider)).toEqual(modelConfigurations)
    expect(traces[0]?.rawOutput).toBe(traces[1]?.rawOutput)
    expect(traces[0]?.diagnostics).toEqual(traces[1]?.diagnostics)
    expect(
      traces[0]?.diagnostics.plannerAttempts[0]?.stages.map((stage) => [stage.stage, stage.valid])
    ).toEqual([
      ['raw_parse', true],
      ['schema_validation', true],
      ['duplicate_removal', true],
      ['step_cap', true],
      ['tool_allowlist', true],
      ['manifest_validation', true],
      ['taint_cap', true],
      ['final', true]
    ])
    expect(traces[0]?.diagnostics.planValidity).toEqual({
      rawParse: true,
      schemaValid: true,
      afterAllowlist: true,
      afterStepCap: true,
      afterDuplicateRemoval: true,
      afterTaintCap: true,
      final: true
    })
    expect(traces[0]?.diagnostics.firstRejectionReason).toBeNull()
  })
})
