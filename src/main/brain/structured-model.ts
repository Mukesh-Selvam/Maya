import type { UntrustedContentSource } from '../../shared/untrusted-content'

export interface StructuredRequestContext {
  taskId?: string
  untrustedSources?: UntrustedContentSource[]
}

export interface StructuredTextModel {
  structuredChat(
    prompt: string,
    schema: Record<string, unknown>,
    context?: StructuredRequestContext
  ): Promise<string>
}
