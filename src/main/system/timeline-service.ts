import { z } from 'zod'
import {
  TimelineDataSchema,
  TimelineEntrySchema,
  TimelineOutcomeSchema,
  UndoEntrySchema
} from '../../shared/system'
import type { TimelineData } from '../../shared/system'
import type { UndoJournal } from '../policy/undo-journal'
import type { LocalStore } from '../store/database'
import type { SystemAdapter } from './system-adapter'

const PolicyAuditPayloadSchema = z
  .object({
    toolId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    tier: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
      .nullable(),
    outcome: TimelineOutcomeSchema,
    denialReason: z.string().max(64).nullable(),
    actionName: z.string().max(256).nullable(),
    actionHash: z.string().max(128).nullable()
  })
  .strict()

const UndoAuditPayloadSchema = z
  .object({
    entryId: z.string().uuid(),
    taskId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(256),
    outcome: z.enum(['succeeded', 'failed'])
  })
  .strict()

export class TimelineService {
  constructor(
    private readonly store: LocalStore,
    private readonly undoJournal: UndoJournal,
    private readonly system: Pick<SystemAdapter, 'listScreenshots'>
  ) {}

  getTimeline(): TimelineData {
    const entries = this.store
      .listAuditEntries(500)
      .filter((entry) => entry.action === 'policy.action' || entry.action === 'policy.undo')
      .slice(0, 200)
      .map((entry) => {
        if (entry.action === 'policy.undo') {
          const payload = UndoAuditPayloadSchema.parse(entry.payload)
          return TimelineEntrySchema.parse({
            id: entry.id,
            createdAt: entry.createdAt,
            toolId: 'undo',
            actionId: payload.actionId,
            taskId: payload.taskId,
            actionName: `Undo ${payload.actionId}`,
            tier: null,
            outcome: payload.outcome === 'succeeded' ? 'undo-succeeded' : 'undo-failed',
            denialReason: null
          })
        }

        const payload = PolicyAuditPayloadSchema.parse(entry.payload)
        return TimelineEntrySchema.parse({
          id: entry.id,
          createdAt: entry.createdAt,
          toolId: payload.toolId,
          actionId: payload.actionId,
          taskId: payload.taskId,
          actionName: payload.actionName,
          tier: payload.tier,
          outcome: payload.outcome,
          denialReason: payload.denialReason
        })
      })
      .filter((entry) => entry.outcome !== 'started' && entry.outcome !== 'approval-requested')
    const undoEntries = this.undoJournal
      .list()
      .slice(-100)
      .map((entry) => UndoEntrySchema.parse(entry))

    return TimelineDataSchema.parse({
      entries,
      undoEntries,
      screenshots: this.system.listScreenshots()
    })
  }

  async undo(entryId: string): Promise<void> {
    const entry = this.undoJournal.list().find((candidate) => candidate.id === entryId)
    if (!entry) throw new Error('This action is no longer available to undo.')

    try {
      await this.undoJournal.undo(entryId)
    } catch (error) {
      this.store.appendAuditEntry('policy.undo', {
        entryId,
        taskId: entry.taskId,
        actionId: entry.actionId,
        outcome: 'failed'
      })
      throw error
    }

    try {
      this.store.appendAuditEntry('policy.undo', {
        entryId,
        taskId: entry.taskId,
        actionId: entry.actionId,
        outcome: 'succeeded'
      })
    } catch (error) {
      throw new Error(
        'The action was undone, but Orbit could not record the undo in the audit log.',
        {
          cause: error
        }
      )
    }
  }
}
