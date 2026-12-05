import { z } from 'zod'
import { UntrustedContentSourceSchema } from './untrusted-content'
import { GatewayStreamEventSchema } from './gateway'

export const CONVERSATION_LIMITS = Object.freeze({
  composerChars: 100_000,
  messageChars: 100_000,
  promptChars: 100_000,
  titleChars: 120,
  previewChars: 160,
  maxConversations: 500,
  maxMessagesPerConversation: 500,
  maxStoredChars: 20_000_000,
  maxContextMessages: 50,
  maxBranchesPerConversation: 20,
  maxBranchDepth: 5,
  defaultPageSize: 20,
  maxPageSize: 20,
  searchChars: 128
})

export const ConversationCompletionSchema = z.enum([
  'complete',
  'streaming',
  'stopped',
  'incomplete'
])
export type ConversationCompletion = z.infer<typeof ConversationCompletionSchema>

export const ConversationSourceSchema = z.enum(['typed', 'voice'])
export type ConversationSource = z.infer<typeof ConversationSourceSchema>

export const ConversationSummarySchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().min(1).max(CONVERSATION_LIMITS.titleChars),
    preview: z.string().max(CONVERSATION_LIMITS.previewChars),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    archivedAt: z.string().datetime().nullable(),
    pinned: z.boolean(),
    messageCount: z.number().int().min(0).max(CONVERSATION_LIMITS.maxMessagesPerConversation)
  })
  .strict()
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>

export const ConversationBranchKindSchema = z.enum(['edit', 'regenerate'])
export type ConversationBranchKind = z.infer<typeof ConversationBranchKindSchema>

export const ConversationBranchSchema = z
  .object({
    conversation: ConversationSummarySchema,
    rootConversationId: z.string().uuid(),
    parentConversationId: z.string().uuid().nullable(),
    anchorMessageId: z.string().uuid().nullable(),
    kind: ConversationBranchKindSchema.nullable(),
    depth: z.number().int().min(0).max(CONVERSATION_LIMITS.maxBranchDepth)
  })
  .strict()
export type ConversationBranch = z.infer<typeof ConversationBranchSchema>

export const ConversationBranchOperationSchema = z
  .object({
    kind: ConversationBranchKindSchema,
    sourceMessageId: z.string().uuid()
  })
  .strict()
export type ConversationBranchOperation = z.infer<typeof ConversationBranchOperationSchema>

export const ConversationMessageSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    role: z.enum(['user', 'assistant']),
    content: z.string().max(CONVERSATION_LIMITS.messageChars),
    source: ConversationSourceSchema,
    completion: ConversationCompletionSchema
  })
  .strict()
  .extend({ createdAt: z.string().datetime() })
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>

export const ConversationListQuerySchema = z
  .object({ includeArchived: z.boolean().default(false) })
  .strict()

export const ConversationSearchSchema = z
  .object({ query: z.string().trim().min(1).max(CONVERSATION_LIMITS.searchChars) })
  .strict()

export const ConversationIdSchema = z.object({ conversationId: z.string().uuid() }).strict()
export const ConversationPinnedSchema = ConversationIdSchema.extend({
  pinned: z.boolean()
}).strict()
export const ConversationRenameSchema = z
  .object({
    conversationId: z.string().uuid(),
    title: z.string().trim().min(1).max(CONVERSATION_LIMITS.titleChars)
  })
  .strict()
export const ConversationClearParamsSchema = z
  .object({
    conversationIds: z.array(z.string().uuid()).max(CONVERSATION_LIMITS.maxConversations)
  })
  .strict()

export const ConversationMessagesQuerySchema = z
  .object({
    conversationId: z.string().uuid(),
    beforeMessageId: z.string().uuid().optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(CONVERSATION_LIMITS.maxPageSize)
      .default(CONVERSATION_LIMITS.defaultPageSize)
  })
  .strict()

const UserMessageSchema = z.string().trim().min(1).max(CONVERSATION_LIMITS.composerChars)

const ConversationChatBaseSchema = z.object({
  conversationId: z.string().uuid(),
  requestId: z.string().uuid(),
  taskId: z.string().uuid(),
  userMessage: UserMessageSchema,
  untrustedSources: z.array(UntrustedContentSourceSchema).max(8).default([]),
  branch: ConversationBranchOperationSchema.optional()
})

export const ConversationChatRequestSchema = z.discriminatedUnion('provider', [
  ConversationChatBaseSchema.extend({
    provider: z.literal('gemini'),
    keyId: z.string().uuid()
  }).strict(),
  ConversationChatBaseSchema.extend({
    provider: z.literal('openai-compatible'),
    keyId: z.string().uuid(),
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:/-]+$/)
  }).strict()
])
export type ConversationChatRequest = z.infer<typeof ConversationChatRequestSchema>

export const ChatCancelRequestSchema = z.object({ requestId: z.string().uuid() }).strict()
export const ChatCancelResultSchema = z.object({ cancelled: z.boolean() }).strict()

export const ConversationStreamEventSchema = z.union([
  GatewayStreamEventSchema,
  z.object({ requestId: z.string().uuid(), type: z.literal('stopped') }).strict(),
  z
    .object({
      requestId: z.string().uuid(),
      type: z.literal('branch-created'),
      conversationId: z.string().uuid()
    })
    .strict()
])
export type ConversationStreamEvent = z.infer<typeof ConversationStreamEventSchema>

export interface ConversationApi {
  list(includeArchived?: boolean): Promise<ConversationSummary[]>
  search(query: string): Promise<ConversationSummary[]>
  listBranches(conversationId: string): Promise<ConversationBranch[]>
  create(): Promise<ConversationSummary>
  rename(conversationId: string, title: string): Promise<ConversationSummary>
  loadMessages(
    conversationId: string,
    beforeMessageId?: string,
    limit?: number
  ): Promise<ConversationMessage[]>
  archive(conversationId: string): Promise<void>
  restore(conversationId: string): Promise<void>
  setPinned(conversationId: string, pinned: boolean): Promise<ConversationSummary>
  delete(conversationId: string): Promise<void>
  clearAll(): Promise<void>
}

export interface ChatApi {
  sendMessage(
    request: ConversationChatRequest,
    onEvent: (event: ConversationStreamEvent) => void
  ): Promise<void>
  cancel(requestId: string): Promise<boolean>
}
