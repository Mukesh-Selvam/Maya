import { z } from 'zod'

export const BrainRouteInputSchema = z
  .object({
    requestId: z.string().uuid(),
    prompt: z.string().trim().min(1).max(19_000),
    source: z.enum(['typed', 'voice']).default('typed')
  })
  .strict()
export type BrainRouteInput = z.infer<typeof BrainRouteInputSchema>

const BrainPlanStepInputSchema = z
  .object({
    toolName: z.string().min(1).max(128),
    parameters: z.unknown(),
    purpose: z.string().trim().min(1).max(240)
  })
  .strict()

const BrainPlanInputSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    steps: z.array(BrainPlanStepInputSchema).min(1).max(5)
  })
  .strict()

export const BrainModelIntentSchema = z.discriminatedUnion('intent', [
  z.object({ intent: z.literal('chat') }).strict(),
  z
    .object({
      intent: z.literal('clarification'),
      question: z.string().trim().min(1).max(500)
    })
    .strict(),
  z
    .object({ intent: z.literal('tool') })
    .merge(BrainPlanInputSchema)
    .strict(),
  z
    .object({ intent: z.literal('plan') })
    .merge(BrainPlanInputSchema)
    .strict()
])

export const BrainPlanSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    createdAt: z.string().datetime(),
    steps: z
      .array(
        z
          .object({
            toolName: z.string().min(1).max(128),
            actionName: z.string().min(1).max(160),
            description: z.string().min(1).max(500),
            purpose: z.string().trim().min(1).max(240),
            tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
            parameters: z.unknown()
          })
          .strict()
      )
      .min(1)
      .max(5)
  })
  .strict()
export type BrainPlan = z.infer<typeof BrainPlanSchema>

export const BrainRouteResultSchema = z.discriminatedUnion('intent', [
  z.object({ intent: z.literal('chat') }).strict(),
  z.object({ intent: z.literal('cancelled') }).strict(),
  z
    .object({
      intent: z.literal('clarification'),
      question: z.string().min(1).max(500)
    })
    .strict(),
  z.object({ intent: z.literal('tool'), plan: BrainPlanSchema }).strict(),
  z.object({ intent: z.literal('plan'), plan: BrainPlanSchema }).strict()
])
export type BrainRouteResult = z.infer<typeof BrainRouteResultSchema>

export const BrainRunInputSchema = z.object({ planId: z.string().uuid() }).strict()
export const BrainMemoryIdSchema = z.object({ memoryId: z.string().uuid() }).strict()

export const BrainMemoryKindSchema = z.enum(['short-term', 'long-term', 'episodic'])
export const BrainMemorySourceSchema = z.enum(['typed', 'voice'])
export const BrainMemoryEntrySchema = z
  .object({
    id: z.string().uuid(),
    kind: BrainMemoryKindSchema,
    source: BrainMemorySourceSchema.default('typed'),
    content: z.string().min(1).max(20_000),
    sourceTaskId: z.string().uuid().nullable(),
    createdAt: z.string().datetime()
  })
  .strict()
export type BrainMemoryEntry = z.infer<typeof BrainMemoryEntrySchema>

export const BrainProgressEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('chat-delta'),
      requestId: z.string().uuid(),
      text: z.string()
    })
    .strict(),
  z.object({ type: z.literal('chat-done'), requestId: z.string().uuid() }).strict(),
  z.object({ type: z.literal('chat-cancelled'), requestId: z.string().uuid() }).strict(),
  z.object({ type: z.literal('chat-reset'), requestId: z.string().uuid() }).strict(),
  z
    .object({
      type: z.literal('chat-error'),
      requestId: z.string().uuid(),
      message: z.string().min(1).max(256)
    })
    .strict(),
  z
    .object({
      type: z.literal('step-started'),
      planId: z.string().uuid(),
      step: z.number().int().positive(),
      total: z.number().int().positive(),
      purpose: z.string().min(1).max(240)
    })
    .strict(),
  z
    .object({
      type: z.literal('step-succeeded'),
      planId: z.string().uuid(),
      step: z.number().int().positive(),
      total: z.number().int().positive(),
      purpose: z.string().min(1).max(240)
    })
    .strict(),
  z
    .object({
      type: z.literal('run-completed'),
      planId: z.string().uuid(),
      summary: z.string().min(1).max(20_000)
    })
    .strict(),
  z.object({ type: z.literal('run-cancelled'), planId: z.string().uuid() }).strict(),
  z
    .object({
      type: z.literal('run-failed'),
      planId: z.string().uuid(),
      message: z.string().min(1).max(256)
    })
    .strict()
])
export type BrainProgressEvent = z.infer<typeof BrainProgressEventSchema>

export interface BrainApi {
  route(input: BrainRouteInput): Promise<BrainRouteResult>
  chat(input: BrainRouteInput, onEvent: (event: BrainProgressEvent) => void): Promise<void>
  runPlan(planId: string, onEvent: (event: BrainProgressEvent) => void): Promise<void>
  cancelPlan(planId: string): Promise<void>
  listMemories(): Promise<BrainMemoryEntry[]>
  deleteMemory(memoryId: string): Promise<void>
  saveLongTerm(memoryId: string): Promise<BrainMemoryEntry>
}
