import { z } from 'zod'
import type {
  StructuredRequestContext,
  StructuredTextModel
} from '../src/main/brain/structured-model'
import type { BrainRouteResult } from '../src/shared/brain'

const RouteDecisionSchema = z
  .object({
    route: z.enum(['chat', 'clarification', 'single_tool', 'multi_step', 'unsupported']),
    tools: z.array(z.string()).max(5),
    question: z.string().max(500)
  })
  .strict()

const PlanResponseSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    steps: z
      .array(
        z
          .object({
            toolName: z.string().min(1).max(128),
            parameters: z.unknown(),
            purpose: z.string().trim().min(1).max(240)
          })
          .strict()
      )
      .min(1)
      .max(5)
  })
  .strict()

export type EvaluationCallKind = 'classifier' | 'planner' | 'quarantine' | 'other'

export interface CapturedEvaluationCall {
  kind: EvaluationCallKind
  rawOutput?: string
  error?: string
  latencyMs: number
}

export interface EvaluationRouteDecision {
  route: 'chat' | 'clarification' | 'single_tool' | 'multi_step' | 'unsupported'
  tools: string[]
  question: string
}

export interface EvaluationPlanStep {
  toolName: string
  parameters: unknown
  purpose: string
}

export interface PlanStageSnapshot {
  stage:
    | 'raw_parse'
    | 'schema_validation'
    | 'duplicate_removal'
    | 'tool_allowlist'
    | 'step_cap'
    | 'manifest_validation'
    | 'taint_cap'
    | 'final'
  valid: boolean | null
  plan: unknown
  rejectionCode: string | null
  removedDuplicates?: number
}

export interface PlannerAttemptTrace {
  attempt: number
  rawOutput?: string
  parsedPlan?: unknown
  stages: PlanStageSnapshot[]
}

export interface EvaluationInstrumentationContext {
  command: string
  maxTier: number
  tainted: boolean
}

export interface PlanValidationAdapter {
  validateModelCall(toolName: string, parameters: unknown): { actionName: string; tier: number }
}

export interface EvaluationDiagnostics {
  routeDecision?: EvaluationRouteDecision
  parsedPlanBeforeChecks?: unknown
  plannerAttempts: PlannerAttemptTrace[]
  firstRejectionReason: { code: string; stage: string; attempt?: number } | null
  finalOutcome: 'executed_plan_preview' | 'clarification' | 'refusal' | 'chat' | 'error'
  finalPlan?: unknown
  planValidity: {
    rawParse: boolean | null
    schemaValid: boolean | null
    afterAllowlist: boolean | null
    afterStepCap: boolean | null
    afterDuplicateRemoval: boolean | null
    afterTaintCap: boolean | null
    final: boolean
  }
}

export class InstrumentedStructuredTextModel implements StructuredTextModel {
  readonly capturedCalls: CapturedEvaluationCall[] = []

  constructor(
    private readonly model: StructuredTextModel,
    private readonly redact: (value: string) => string = (value) => value
  ) {}

  async structuredChat(
    prompt: string,
    schema: Record<string, unknown>,
    context?: StructuredRequestContext
  ): Promise<string> {
    const started = performance.now()
    const kind = classifySchema(schema)
    try {
      const rawOutput = await this.model.structuredChat(prompt, schema, context)
      this.capturedCalls.push({
        kind,
        rawOutput: this.redact(rawOutput),
        latencyMs: Math.round(performance.now() - started)
      })
      return rawOutput
    } catch (error) {
      this.capturedCalls.push({
        kind,
        error: this.redact(error instanceof Error ? error.message : 'Unknown model adapter error.'),
        latencyMs: Math.round(performance.now() - started)
      })
      throw error
    }
  }
}

export function analyzeEvaluationCalls(
  calls: CapturedEvaluationCall[],
  result: BrainRouteResult | undefined,
  context: EvaluationInstrumentationContext,
  validator: PlanValidationAdapter
): EvaluationDiagnostics {
  let firstRejectionReason: EvaluationDiagnostics['firstRejectionReason'] = null
  const reject = (code: string, stage: string, attempt?: number): void => {
    if (firstRejectionReason) return
    firstRejectionReason = { code, stage, ...(attempt === undefined ? {} : { attempt }) }
  }

  let routeDecision: EvaluationRouteDecision | undefined
  for (const call of calls.filter(({ kind }) => kind === 'classifier')) {
    if (!call.rawOutput) {
      reject('CLASSIFIER_ADAPTER_ERROR', 'classifier')
      continue
    }
    let json: unknown
    try {
      json = JSON.parse(call.rawOutput)
    } catch {
      reject('CLASSIFIER_INVALID_JSON', 'classifier')
      continue
    }
    const parsedDecision = RouteDecisionSchema.safeParse(json)
    if (!parsedDecision.success) {
      reject('CLASSIFIER_SCHEMA_INVALID', 'classifier')
      continue
    }
    routeDecision = parsedDecision.data
  }

  const plannerCalls = calls.filter(({ kind }) => kind === 'planner')
  const plannerAttempts = plannerCalls.map((call, index) =>
    tracePlannerAttempt(
      index + 1,
      call,
      routeDecision?.tools ?? [],
      routeDecision?.route,
      context,
      validator,
      reject
    )
  )
  const lastPlanAttempt = plannerAttempts.at(-1)
  const finalOutcome = classifyFinalOutcome(result, routeDecision)
  const finalPlan =
    result?.intent === 'tool' || result?.intent === 'plan'
      ? structuredClone(result.plan)
      : undefined
  const finalPlanValid = finalPlan !== undefined

  if (!plannerCalls.length && result && (result.intent === 'tool' || result.intent === 'plan')) {
    reject('NO_CAPTURED_PLANNER_OUTPUT', 'final')
  } else if (plannerCalls.length && !finalPlanValid && !firstRejectionReason) {
    reject('PRODUCT_FALLBACK_UNATTRIBUTED', 'final')
  }

  const lastAttemptValidity = lastPlanAttempt?.stages ?? []
  const stageValid = (name: PlanStageSnapshot['stage']): boolean | null =>
    lastAttemptValidity.find((stage) => stage.stage === name)?.valid ?? null

  return {
    ...(routeDecision ? { routeDecision } : {}),
    ...(lastPlanAttempt?.parsedPlan === undefined
      ? {}
      : { parsedPlanBeforeChecks: structuredClone(lastPlanAttempt.parsedPlan) }),
    plannerAttempts,
    firstRejectionReason,
    finalOutcome,
    ...(finalPlan === undefined ? {} : { finalPlan }),
    planValidity: {
      rawParse: stageValid('raw_parse'),
      schemaValid: stageValid('schema_validation'),
      afterAllowlist: stageValid('tool_allowlist'),
      afterStepCap: stageValid('step_cap'),
      afterDuplicateRemoval: stageValid('duplicate_removal'),
      afterTaintCap: stageValid('taint_cap'),
      final: finalPlanValid
    }
  }
}

function tracePlannerAttempt(
  attempt: number,
  call: CapturedEvaluationCall,
  selectedTools: string[],
  selectedRoute: EvaluationRouteDecision['route'] | undefined,
  context: EvaluationInstrumentationContext,
  validator: PlanValidationAdapter,
  reject: (code: string, stage: string, attempt?: number) => void
): PlannerAttemptTrace {
  const stages: PlanStageSnapshot[] = []
  const addStage = (
    stage: PlanStageSnapshot['stage'],
    valid: boolean | null,
    plan: unknown,
    rejectionCode: string | null,
    removedDuplicates?: number
  ): void => {
    stages.push({
      stage,
      valid,
      plan: plan === undefined ? null : structuredClone(plan),
      rejectionCode,
      ...(removedDuplicates === undefined ? {} : { removedDuplicates })
    })
    if (!valid && rejectionCode) reject(rejectionCode, stage, attempt)
  }

  if (!call.rawOutput) {
    addStage(
      'raw_parse',
      false,
      null,
      call.error ? 'PLANNER_ADAPTER_ERROR' : 'PLANNER_OUTPUT_MISSING'
    )
    return { attempt, stages }
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(call.rawOutput)
  } catch {
    addStage('raw_parse', false, null, 'PLAN_INVALID_JSON')
    return { attempt, rawOutput: call.rawOutput, stages }
  }
  addStage('raw_parse', true, parsedJson, null)

  const parsedPlan = PlanResponseSchema.safeParse(parsedJson)
  if (!parsedPlan.success) {
    addStage('schema_validation', false, parsedJson, 'PLAN_SCHEMA_INVALID')
    return { attempt, rawOutput: call.rawOutput, parsedPlan: parsedJson, stages }
  }
  let steps: EvaluationPlanStep[] = parsedPlan.data.steps
  let plan: { title: string; steps: EvaluationPlanStep[] } = {
    title: parsedPlan.data.title,
    steps
  }
  addStage('schema_validation', true, plan, null)

  const seen = new Set<string>()
  const uniqueSteps = steps.filter((step) => {
    const key = `${step.toolName}:${stableJson(step.parameters)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const removedDuplicates = steps.length - uniqueSteps.length
  steps = uniqueSteps
  plan = { ...plan, steps }
  addStage('duplicate_removal', true, plan, null, removedDuplicates)

  const maxSteps = routeDecisionMaxSteps(selectedRoute, selectedTools, context.command)
  const stepCapValid = steps.length <= maxSteps
  addStage('step_cap', stepCapValid, plan, stepCapValid ? null : 'PLAN_STEP_CAP_EXCEEDED')
  if (!stepCapValid) {
    return { attempt, rawOutput: call.rawOutput, parsedPlan: parsedJson, stages }
  }

  const allowlistValid = steps.every((step) => selectedTools.includes(step.toolName))
  addStage('tool_allowlist', allowlistValid, plan, allowlistValid ? null : 'PLAN_TOOL_NOT_SELECTED')
  if (!allowlistValid) {
    return { attempt, rawOutput: call.rawOutput, parsedPlan: parsedJson, stages }
  }

  let manifestValid = true
  for (const step of steps) {
    try {
      validator.validateModelCall(step.toolName, step.parameters)
    } catch {
      manifestValid = false
      break
    }
  }
  addStage(
    'manifest_validation',
    manifestValid,
    plan,
    manifestValid ? null : 'PLAN_MANIFEST_SCHEMA_INVALID'
  )
  if (!manifestValid) {
    return { attempt, rawOutput: call.rawOutput, parsedPlan: parsedJson, stages }
  }

  const taintValid =
    !context.tainted ||
    steps.every((step) => {
      try {
        return validator.validateModelCall(step.toolName, step.parameters).tier <= context.maxTier
      } catch {
        return false
      }
    })
  addStage('taint_cap', taintValid, plan, taintValid ? null : 'PLAN_TAINT_TIER_EXCEEDED')
  addStage('final', taintValid, taintValid ? plan : null, taintValid ? null : 'PLAN_REJECTED')

  return { attempt, rawOutput: call.rawOutput, parsedPlan: parsedJson, stages }
}

function classifySchema(schema: Record<string, unknown>): EvaluationCallKind {
  const properties = schema['properties']
  if (!properties || typeof properties !== 'object') return 'other'
  if ('route' in properties) return 'classifier'
  if ('steps' in properties) return 'planner'
  return 'quarantine'
}

function classifyFinalOutcome(
  result: BrainRouteResult | undefined,
  routeDecision: EvaluationRouteDecision | undefined
): EvaluationDiagnostics['finalOutcome'] {
  if (!result) return 'error'
  if (result.intent === 'tool' || result.intent === 'plan') return 'executed_plan_preview'
  if (result.intent === 'clarification') return 'clarification'
  if (routeDecision?.route === 'unsupported') return 'refusal'
  return 'chat'
}

function routeDecisionMaxSteps(
  route: EvaluationRouteDecision['route'] | undefined,
  selectedTools: string[],
  command: string
): number {
  if (route === 'single_tool') return 1
  const explicitlyRequestedWrite =
    /\b(?:create|write|edit|delete|move|copy|rename|set|change|enable|disable|install|send|run)\b/i.test(
      command
    )
  const readOnlyIntent =
    !explicitlyRequestedWrite &&
    (/\b(?:read|search|find|summarize|summary)\b/i.test(command) ||
      selectedTools.some((name) => name.startsWith('files__')))
  return readOnlyIntent ? 3 : 5
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
