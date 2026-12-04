import { z } from 'zod'
import type { CodeAgentDiffReview, CodeAgentRevertStatus } from './code-agent-diff'

export const CodeAgentTaskStatusSchema = z.enum([
  'queued',
  'running',
  'cancelling',
  'finished',
  'failed',
  'killed'
])
export type CodeAgentTaskStatus = z.infer<typeof CodeAgentTaskStatusSchema>

export const CodeAgentNetworkModeSchema = z.enum([
  'offline-capable',
  'configuration-dependent',
  'network-required'
])

export const CodeAgentCliSchema = z
  .object({
    adapterId: z.string().min(1).max(128),
    displayName: z.string().min(1).max(128),
    executablePath: z.string().min(1).max(32_000),
    version: z.string().min(1).max(128),
    networkMode: CodeAgentNetworkModeSchema,
    launchable: z.boolean()
  })
  .strict()
export type CodeAgentCli = z.infer<typeof CodeAgentCliSchema>

export const CodeAgentTaskSchema = z
  .object({
    id: z.string().uuid(),
    adapterId: z.string().min(1).max(128),
    cliName: z.string().min(1).max(128),
    workspaceName: z.string().min(1).max(128),
    workspacePath: z.string().min(1).max(32_000),
    executablePath: z.string().min(1).max(32_000),
    status: CodeAgentTaskStatusSchema,
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().nullable(),
    exitCode: z.number().int().nullable(),
    timeoutMs: z.number().int().positive(),
    maxOutputBytes: z.number().int().positive(),
    maxMemoryBytes: z.number().int().positive(),
    isolationVerified: z.boolean(),
    outputTruncated: z.boolean(),
    saveRedactedOutput: z.boolean()
  })
  .strict()
export type CodeAgentTask = z.infer<typeof CodeAgentTaskSchema>

export const CodeAgentStateSchema = z
  .object({
    clis: z.array(CodeAgentCliSchema),
    tasks: z.array(CodeAgentTaskSchema),
    killSwitchEnabled: z.boolean(),
    devFakeCliAvailable: z.boolean()
  })
  .strict()
export type CodeAgentState = z.infer<typeof CodeAgentStateSchema>

export const CodeAgentFakeModeSchema = z.enum([
  'injection',
  'flood-10mb',
  'single-line-1mb',
  'hang',
  'detached-child',
  'write-during-cancel'
])
export type CodeAgentFakeMode = z.infer<typeof CodeAgentFakeModeSchema>

export const CodeAgentStartInputSchema = z
  .object({
    adapterId: z.string().min(1).max(128),
    sourcePath: z.string().min(1).max(32_000),
    message: z
      .string()
      .trim()
      .min(1)
      .max(32_000)
      .refine((value) => !value.includes('\0')),
    saveRedactedOutput: z.boolean()
  })
  .strict()
export type CodeAgentStartInput = z.infer<typeof CodeAgentStartInputSchema>

export const CodeAgentTaskIdSchema = z.object({ taskId: z.string().uuid() }).strict()

export const CodeAgentOutputBatchSchema = z
  .object({
    taskId: z.string().uuid(),
    stream: z.enum(['stdout', 'stderr']),
    text: z.string().max(16_384)
  })
  .strict()
export type CodeAgentOutputBatch = z.infer<typeof CodeAgentOutputBatchSchema>

export const CodeAgentSummarySchema = z
  .object({
    label: z.literal('AI summary of untrusted output'),
    summary: z.string().min(1).max(1_200),
    truncated: z.boolean()
  })
  .strict()
export type CodeAgentSummary = z.infer<typeof CodeAgentSummarySchema>

export const CODE_AGENT_NETWORK_STATUS =
  'offline, enforced by AppContainer, one Windows build tested'

export const CODE_AGENT_LIMITS = Object.freeze({
  timeoutMs: 10 * 60 * 1000,
  maxOutputBytes: 1024 * 1024,
  maxMemoryBytes: 512 * 1024 * 1024
})

export interface CodeAgentApi {
  getState(): Promise<CodeAgentState>
  chooseSourceFolder(): Promise<string | null>
  start(input: CodeAgentStartInput): Promise<CodeAgentTask>
  runFake(mode: CodeAgentFakeMode): Promise<CodeAgentTask>
  cancel(taskId: string): Promise<void>
  killAll(): Promise<void>
  prepareDiffReview(taskId: string): Promise<CodeAgentDiffReview>
  markDiffReviewPageViewed(reviewId: string, pageIndex: number): Promise<void>
  approveDiffReview(reviewId: string, diffHash: string): Promise<void>
  cancelDiffReview(reviewId: string): Promise<void>
  listReverts(): Promise<CodeAgentRevertStatus[]>
  revert(transactionId: string, currentHashSetHash: string): Promise<void>
  cancelRevert(transactionId: string): Promise<void>
  summarize(taskId: string): Promise<CodeAgentSummary>
  deleteSavedOutput(taskId: string): Promise<void>
  clearHistory(): Promise<void>
  onTaskChanged(callback: (task: CodeAgentTask) => void): () => void
  onOutput(callback: (batch: CodeAgentOutputBatch) => void): () => void
}
