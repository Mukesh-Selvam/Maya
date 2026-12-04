import { z } from 'zod'

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const RiskFlagSchema = z.enum([
  'package-scripts',
  'package-json-unreadable',
  'lockfile',
  'ci-workflow',
  'husky',
  'vscode-task-or-launch',
  'npmrc',
  'gitattributes',
  'gitmodules',
  'dockerfile',
  'makefile',
  'script',
  'executable',
  'mode-change',
  'key-shaped-string'
])

export const CodeAgentDiffReviewSchema = z
  .object({
    version: z.literal('orbit-code-agent-diff-v1'),
    reviewId: z.string().uuid(),
    taskId: z.string().uuid(),
    diffHash: Sha256Schema,
    snapshotHash: Sha256Schema,
    targetRootDisplay: z.string().min(1).max(32_000),
    fileCount: z.number().int().min(0).max(500),
    textBytes: z
      .number()
      .int()
      .min(0)
      .max(2 * 1024 * 1024),
    riskFlags: z.array(RiskFlagSchema).max(15),
    pages: z.array(z.string().max(65_536)).min(1).max(128)
  })
  .strict()
export type CodeAgentDiffReview = z.infer<typeof CodeAgentDiffReviewSchema>
export type CodeAgentDiffRiskFlag = z.infer<typeof RiskFlagSchema>

export const CodeAgentDiffReviewRequestSchema = z.object({ taskId: z.string().uuid() }).strict()
export const CodeAgentDiffReviewIdSchema = z.object({ reviewId: z.string().uuid() }).strict()
export const CodeAgentDiffPageViewedSchema = z
  .object({
    reviewId: z.string().uuid(),
    pageIndex: z.number().int().min(0).max(127)
  })
  .strict()
export const CodeAgentDiffApprovalRequestSchema = z
  .object({
    reviewId: z.string().uuid(),
    diffHash: Sha256Schema
  })
  .strict()

export const CodeAgentDiffApprovalParamsSchema = z
  .object({
    reviewId: z.string().uuid(),
    taskId: z.string().uuid(),
    transactionId: z.string().uuid(),
    diffHash: Sha256Schema,
    snapshotHash: Sha256Schema,
    preimageSetHash: Sha256Schema,
    targetRoot: z.string().min(1).max(32_000),
    fileCount: z.number().int().min(1).max(500),
    riskFlags: z.array(RiskFlagSchema).max(15)
  })
  .strict()
export type CodeAgentDiffApprovalParams = z.infer<typeof CodeAgentDiffApprovalParamsSchema>

export function escapeCodeAgentFilename(value: string): string {
  return escapeCodeAgentCharacters(value, true)
}

export function escapeCodeAgentDiffText(value: string): string {
  return escapeCodeAgentCharacters(value, false)
}

function escapeCodeAgentCharacters(value: string, asciiOnly: boolean): string {
  let output = ''
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    const unsafeControl =
      codePoint < 0x20 ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      /[\p{Cf}\p{Cs}]/u.test(character)
    if (unsafeControl || (asciiOnly && codePoint > 0x7e)) {
      output +=
        codePoint <= 0xffff
          ? `\\u${codePoint.toString(16).padStart(4, '0')}`
          : `\\u{${codePoint.toString(16)}}`
    } else {
      output += character
    }
  }
  return output
}
