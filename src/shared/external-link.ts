import { z } from 'zod'

export const ExternalLinkRequestSchema = z
  .object({
    url: z.string().min(1).max(2048),
    linkText: z.string().max(100_000)
  })
  .strict()
export type ExternalLinkRequest = z.infer<typeof ExternalLinkRequestSchema>

export const ExternalLinkResultSchema = z.enum(['opened', 'cancelled'])
export type ExternalLinkResult = z.infer<typeof ExternalLinkResultSchema>
