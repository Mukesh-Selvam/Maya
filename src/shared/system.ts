import { z } from 'zod'

export const SYSTEM_APP_REGISTRY = {
  notepad: { executable: 'notepad.exe', processNames: ['Notepad'] },
  calculator: { executable: 'calc.exe', processNames: ['CalculatorApp', 'calc'] },
  paint: { executable: 'mspaint.exe', processNames: ['mspaint'] }
} as const

const registeredAppIds = Object.keys(SYSTEM_APP_REGISTRY) as [
  keyof typeof SYSTEM_APP_REGISTRY,
  ...(keyof typeof SYSTEM_APP_REGISTRY)[]
]
export const SystemAppIdSchema = z.enum(registeredAppIds)
export type SystemAppId = z.infer<typeof SystemAppIdSchema>
export type SystemAppIdentity = {
  executablePath: string
  processStartTime: string
}

export const SystemOpenAppInputSchema = z.object({ app: SystemAppIdSchema }).strict()
export const SystemCloseAppInputSchema = z.object({ app: SystemAppIdSchema }).strict()
export const SystemFocusAppInputSchema = z.object({ app: SystemAppIdSchema }).strict()
export const SystemVolumeInputSchema = z
  .object({ percent: z.number().int().min(0).max(100) })
  .strict()
export const SystemBrightnessInputSchema = z
  .object({ percent: z.number().int().min(0).max(100) })
  .strict()
export const SystemDarkModeInputSchema = z.object({ enabled: z.boolean() }).strict()
export const SystemEmptyInputSchema = z.object({}).strict()

export const SystemOpenAppResultSchema = z
  .object({
    app: SystemAppIdSchema,
    pid: z.number().int().positive(),
    executablePath: z.string().min(1).max(32_768),
    processStartTime: z.string().datetime()
  })
  .strict()
export const SystemFocusAppResultSchema = z
  .object({
    app: SystemAppIdSchema,
    previousWindow: z.number().int().nonnegative().nullable()
  })
  .strict()
export const SystemLevelResultSchema = z
  .object({
    previousPercent: z.number().int().min(0).max(100),
    percent: z.number().int().min(0).max(100)
  })
  .strict()
export const SystemDarkModeResultSchema = z
  .object({
    enabled: z.boolean(),
    previousAppsUseLightTheme: z.boolean(),
    previousSystemUsesLightTheme: z.boolean()
  })
  .strict()
export const SystemCloseResultSchema = z
  .object({
    requested: z.number().int().nonnegative(),
    closed: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    reason: z.string().min(1).max(256).optional()
  })
  .strict()
export const ClipboardHistoryResultSchema = z
  .object({
    available: z.boolean(),
    reason: z.enum(['not_supported', 'permission_denied', 'disabled']).nullable(),
    items: z
      .array(
        z
          .object({
            id: z.string().max(128),
            copiedAt: z.string().datetime().nullable(),
            text: z.string().max(8_000).nullable()
          })
          .strict()
      )
      .max(20)
  })
  .strict()
export const SystemScreenshotSchema = z
  .object({
    id: z.string().uuid(),
    capturedAt: z.string().datetime(),
    width: z.number().int().positive(),
    height: z.number().int().positive()
  })
  .strict()
export type SystemScreenshot = z.infer<typeof SystemScreenshotSchema>
export const ScreenshotDataSchema = z
  .object({
    id: z.string().uuid(),
    dataUrl: z.string().max(24_000_000)
  })
  .strict()
export const ScreenshotIdSchema = z.object({ id: z.string().uuid() }).strict()

export const SystemDiagnosticControlSchema = z
  .object({
    status: z.enum(['available', 'unavailable']),
    message: z.string().min(1).max(256)
  })
  .strict()
export const SystemDiagnosticsSchema = z
  .object({
    checkedAt: z.string().datetime(),
    audio: SystemDiagnosticControlSchema,
    brightness: SystemDiagnosticControlSchema,
    clipboard: SystemDiagnosticControlSchema,
    appControl: SystemDiagnosticControlSchema
  })
  .strict()
export type SystemDiagnosticControl = z.infer<typeof SystemDiagnosticControlSchema>
export type SystemDiagnostics = z.infer<typeof SystemDiagnosticsSchema>

export const TimelineOutcomeSchema = z.enum([
  'approval-requested',
  'approval-denied',
  'blocked',
  'started',
  'succeeded',
  'failed',
  'undo-succeeded',
  'undo-failed'
])
export const TimelineEntrySchema = z
  .object({
    id: z.string().min(1).max(32),
    createdAt: z.string().datetime(),
    toolId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    actionName: z.string().max(256).nullable(),
    tier: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
      .nullable(),
    outcome: TimelineOutcomeSchema,
    denialReason: z.string().max(64).nullable()
  })
  .strict()
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>

export const UndoEntrySchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(256),
    description: z.string().max(512)
  })
  .strict()
export type UndoEntry = z.infer<typeof UndoEntrySchema>

export const TimelineDataSchema = z
  .object({
    entries: z.array(TimelineEntrySchema).max(200),
    undoEntries: z.array(UndoEntrySchema).max(100),
    screenshots: z.array(SystemScreenshotSchema).max(10)
  })
  .strict()

export type ClipboardHistoryResult = z.infer<typeof ClipboardHistoryResultSchema>
export type TimelineData = z.infer<typeof TimelineDataSchema>

export interface SystemApi {
  getClipboardHistory(): Promise<ClipboardHistoryResult>
  runDiagnostics(): Promise<SystemDiagnostics>
  getTimeline(): Promise<TimelineData>
  undo(entryId: string): Promise<void>
  getScreenshot(id: string): Promise<string | null>
}
