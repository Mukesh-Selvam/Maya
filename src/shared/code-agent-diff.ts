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

export const CODE_AGENT_APPROVAL_MAX_FILES = 500
export const CODE_AGENT_APPROVAL_MAX_PATH_LENGTH = 1_024
export const CODE_AGENT_BACKUP_RETENTION_DAYS = 30
export const CODE_AGENT_DELETE_APPROVAL_PREFIX = `DELETE (backup kept ${CODE_AGENT_BACKUP_RETENTION_DAYS} days; also moved to Recycle Bin): `
const APPROVAL_FILE_LINE_PREFIXES = [
  CODE_AGENT_DELETE_APPROVAL_PREFIX,
  'APPLY: ',
  'RESTORE PRE-COPY VERSION: ',
  'MOVE TO RECYCLE BIN: '
]
const MAX_APPROVAL_FILE_LINE_PREFIX_LENGTH = Math.max(
  ...APPROVAL_FILE_LINE_PREFIXES.map((prefix) => prefix.length)
)
export const MAX_CODE_AGENT_APPROVAL_DETAILS_LENGTH =
  CODE_AGENT_APPROVAL_MAX_FILES *
    (CODE_AGENT_APPROVAL_MAX_PATH_LENGTH + MAX_APPROVAL_FILE_LINE_PREFIX_LENGTH) +
  CODE_AGENT_APPROVAL_MAX_FILES -
  1

export const CodeAgentDiffReviewSchema = z
  .object({
    version: z.literal('orbit-code-agent-diff-v1'),
    reviewId: z.string().uuid(),
    taskId: z.string().uuid(),
    diffHash: Sha256Schema,
    snapshotHash: Sha256Schema,
    targetRootDisplay: z.string().min(1).max(32_000),
    fileCount: z.number().int().min(0).max(CODE_AGENT_APPROVAL_MAX_FILES),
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
    fileCount: z.number().int().min(1).max(CODE_AGENT_APPROVAL_MAX_FILES),
    riskFlags: z.array(RiskFlagSchema).max(15)
  })
  .strict()
export type CodeAgentDiffApprovalParams = z.infer<typeof CodeAgentDiffApprovalParamsSchema>

export const CodeAgentRevertFileSchema = z
  .object({
    path: z.string().min(1).max(32_000),
    action: z.enum(['restore-preimage', 'move-to-recycle-bin']),
    expectedPostimageHash: Sha256Schema.nullable(),
    currentHash: Sha256Schema.nullable(),
    currentMode: z.number().int().min(0).max(0o777).nullable(),
    state: z.enum(['available', 'conflict', 'expired', 'reverted'])
  })
  .strict()
export const CodeAgentRevertStatusSchema = z
  .object({
    transactionId: z.string().uuid(),
    taskId: z.string().uuid(),
    createdAt: z.string().datetime(),
    state: z.enum(['available', 'conflict', 'expired', 'reverted']),
    currentHashSetHash: Sha256Schema.nullable(),
    files: z.array(CodeAgentRevertFileSchema).min(1).max(CODE_AGENT_APPROVAL_MAX_FILES)
  })
  .strict()
export type CodeAgentRevertStatus = z.infer<typeof CodeAgentRevertStatusSchema>
export const CodeAgentRevertRequestSchema = z
  .object({
    transactionId: z.string().uuid(),
    currentHashSetHash: Sha256Schema
  })
  .strict()
export const CodeAgentRevertCancelSchema = z.object({ transactionId: z.string().uuid() }).strict()
export const CodeAgentRevertApprovalParamsSchema = z
  .object({
    transactionId: z.string().uuid(),
    currentHashSetHash: Sha256Schema,
    fileCount: z.number().int().min(1).max(CODE_AGENT_APPROVAL_MAX_FILES),
    recycleBinPaths: z
      .array(z.string().min(1).max(CODE_AGENT_APPROVAL_MAX_PATH_LENGTH))
      .max(CODE_AGENT_APPROVAL_MAX_FILES)
  })
  .strict()
export type CodeAgentRevertApprovalParams = z.infer<typeof CodeAgentRevertApprovalParamsSchema>

export function escapeCodeAgentFilename(value: string): string {
  return escapeCodeAgentCharacters(value, true)
}

export function formatCodeAgentApprovalPath(value: string): string {
  if (value.length > CODE_AGENT_APPROVAL_MAX_PATH_LENGTH) {
    throw new Error('Approval file paths must not exceed 1,024 characters.')
  }
  const escaped = escapeCodeAgentFilename(value)
  if (escaped.length > CODE_AGENT_APPROVAL_MAX_PATH_LENGTH) {
    throw new Error('The safely displayed approval path exceeds 1,024 characters.')
  }
  return escaped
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
