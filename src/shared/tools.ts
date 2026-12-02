import { z } from 'zod'

export const ApprovedFolderSchema = z
  .object({
    id: z.string().uuid(),
    label: z.string().min(1).max(255),
    path: z.string().min(1).max(32_768),
    addedAt: z.string().datetime()
  })
  .strict()
export type ApprovedFolder = z.infer<typeof ApprovedFolderSchema>

export const ToolJobStatusSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled'
])

export const ToolJobSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().uuid(),
    toolId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    status: ToolJobStatusSchema,
    attempt: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    errorCode: z.string().min(1).max(64).nullable()
  })
  .strict()
export type ToolJob = z.infer<typeof ToolJobSchema>

export const ReminderSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().uuid(),
    title: z.string().min(1).max(160),
    remindAt: z.string().datetime(),
    status: z.enum(['scheduled', 'delivered', 'cancelled']),
    createdAt: z.string().datetime()
  })
  .strict()
export type Reminder = z.infer<typeof ReminderSchema>

export const ApprovedFolderIdSchema = z.object({ folderId: z.string().uuid() }).strict()
export const ToolJobIdSchema = z.object({ jobId: z.string().uuid() }).strict()
export const ReminderIdSchema = z.object({ reminderId: z.string().uuid() }).strict()

export interface ToolApi {
  listApprovedFolders(): Promise<ApprovedFolder[]>
  addApprovedFolder(): Promise<ApprovedFolder | null>
  removeApprovedFolder(folderId: string): Promise<void>
  listJobs(): Promise<ToolJob[]>
  cancelJob(jobId: string): Promise<ToolJob>
  onJobChanged(callback: (job: ToolJob) => void): () => void
  listReminders(): Promise<Reminder[]>
  cancelReminder(reminderId: string): Promise<Reminder>
}
