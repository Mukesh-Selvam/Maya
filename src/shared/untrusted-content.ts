import { z } from 'zod'

export const UntrustedContentSourceSchema = z.enum([
  'file_content',
  'clipboard_string',
  'filename',
  'tool_output',
  'cli_output',
  'screenshot',
  'memory',
  'web'
])
export type UntrustedContentSource = z.infer<typeof UntrustedContentSourceSchema>
