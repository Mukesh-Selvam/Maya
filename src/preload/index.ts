import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { z } from 'zod'
import { AuditVerificationSchema, SettingsSchema, type OrbitApi } from '../shared/settings'
import {
  CodeAgentOutputBatchSchema,
  CodeAgentFakeModeSchema,
  CodeAgentStartInputSchema,
  CodeAgentStateSchema,
  CodeAgentSummarySchema,
  CodeAgentTaskIdSchema,
  CodeAgentTaskSchema
} from '../shared/code-agent'
import {
  CodeAgentDiffApprovalRequestSchema,
  CodeAgentDiffPageViewedSchema,
  CodeAgentDiffReviewIdSchema,
  CodeAgentDiffReviewRequestSchema,
  CodeAgentDiffReviewSchema,
  CodeAgentRevertCancelSchema,
  CodeAgentRevertRequestSchema,
  CodeAgentRevertStatusSchema
} from '../shared/code-agent-diff'
import {
  AddCompatibleGatewayKeySchema,
  AddGatewayKeySchema,
  CompatibleProviderModelListSchema,
  CompatibleProviderTestResultSchema,
  GatewayBudgetSchema,
  GatewayChatRequestSchema,
  GatewayDashboardSchema,
  GatewayKeyEnabledSchema,
  GatewayKeyIdSchema,
  GatewayKeySchema,
  GatewayModelSchema,
  GatewayProviderConsentInputSchema,
  GatewayProviderConsentStatusSchema,
  GatewayStreamEventSchema,
  GatewayUpdateEventSchema,
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleEndpointViewSchema,
  RotateGatewayKeySchema
} from '../shared/gateway'
import {
  ChatCancelRequestSchema,
  ChatCancelResultSchema,
  ConversationBranchSchema,
  ConversationChatRequestSchema,
  ConversationIdSchema,
  ConversationListQuerySchema,
  ConversationMessageSchema,
  ConversationMessagesQuerySchema,
  ConversationPinnedSchema,
  ConversationRenameSchema,
  ConversationSearchSchema,
  ConversationStreamEventSchema,
  ConversationSummarySchema
} from '../shared/conversation'
import {
  ApprovalResponseSchema,
  DemoActionResultSchema,
  KillSwitchUpdateSchema,
  PolicyStateSchema
} from '../shared/policy'
import {
  ApprovedFolderIdSchema,
  ApprovedFolderSchema,
  ReminderIdSchema,
  ReminderSchema,
  ToolJobIdSchema,
  ToolJobSchema
} from '../shared/tools'
import {
  ClipboardHistoryResultSchema,
  ScreenshotDataSchema,
  ScreenshotIdSchema,
  SystemDiagnosticsSchema,
  TimelineDataSchema,
  UndoEntrySchema
} from '../shared/system'
import {
  BrainMemoryEntrySchema,
  BrainMemoryIdSchema,
  BrainProgressEventSchema,
  BrainRouteInputSchema,
  BrainRouteResultSchema,
  BrainRunInputSchema,
  type BrainProgressEvent
} from '../shared/brain'
import {
  VoiceCaptionSchema,
  VoiceDeviceListSchema,
  VoiceStateSchema,
  VoiceTranscriptSchema
} from '../shared/voice'
import { OrbitalStatusSnapshotSchema } from '../shared/orbital-status'
import { ExternalLinkRequestSchema, ExternalLinkResultSchema } from '../shared/external-link'
import {
  BackupNameSchema,
  DatabaseBackupDeleteRequestSchema,
  DatabaseBackupEntrySchema,
  DatabaseBackupInfoSchema,
  DatabaseBackupRestoreOutcomeSchema,
  DatabaseBackupRestoreRequestSchema,
  DatabaseBackupRetentionSchema
} from '../shared/database-backups'

function streamBrain(
  channel: 'brain:chat' | 'brain:run-plan',
  args: unknown[],
  matches: (event: BrainProgressEvent) => boolean,
  onEvent: (event: BrainProgressEvent) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let finished = false
    const finish = (error?: unknown): void => {
      if (finished) return
      finished = true
      ipcRenderer.removeListener('brain:progress', listener)
      if (error === undefined) resolve()
      else reject(error)
    }

    const listener = (_event: IpcRendererEvent, rawEvent: unknown): void => {
      try {
        const event = BrainProgressEventSchema.parse(rawEvent)
        if (!matches(event)) return
        onEvent(event)
        if (
          event.type === 'chat-done' ||
          event.type === 'chat-cancelled' ||
          event.type === 'run-completed'
        ) {
          finish()
        } else if (event.type === 'chat-error' || event.type === 'run-failed') {
          finish(new Error(event.message))
        } else if (event.type === 'run-cancelled') finish()
      } catch (error) {
        finish(error)
      }
    }

    ipcRenderer.on('brain:progress', listener)
    ipcRenderer
      .invoke(channel, ...args)
      .then(() => finish())
      .catch(finish)
  })
}

const orbitApi: OrbitApi = {
  settings: {
    get: async () => {
      const result: unknown = await ipcRenderer.invoke('settings:get')
      return SettingsSchema.parse(result)
    },
    save: async (settings) => {
      const validatedSettings = SettingsSchema.parse(settings)
      const result: unknown = await ipcRenderer.invoke('settings:save', validatedSettings)
      return SettingsSchema.parse(result)
    },
    exportPortable: async () => {
      const result: unknown = await ipcRenderer.invoke('settings:export-portable')
      return z.boolean().parse(result)
    },
    importPortable: async () => {
      const result: unknown = await ipcRenderer.invoke('settings:import-portable')
      return SettingsSchema.nullable().parse(result)
    }
  },
  databaseBackups: {
    getInfo: async () => {
      const result: unknown = await ipcRenderer.invoke('database-backups:get-info')
      return DatabaseBackupInfoSchema.parse(result)
    },
    list: async (retentionDays) => {
      const validatedRetention = DatabaseBackupRetentionSchema.parse(retentionDays)
      const result: unknown = await ipcRenderer.invoke('database-backups:list', validatedRetention)
      return z.array(DatabaseBackupEntrySchema).parse(result)
    },
    create: async () => {
      const result: unknown = await ipcRenderer.invoke('database-backups:create')
      return DatabaseBackupEntrySchema.parse(result)
    },
    delete: async (name) => {
      const request = DatabaseBackupDeleteRequestSchema.parse({
        name: BackupNameSchema.parse(name)
      })
      const result: unknown = await ipcRenderer.invoke('database-backups:delete', request)
      return z.boolean().parse(result)
    },
    restore: async (name) => {
      const request = DatabaseBackupRestoreRequestSchema.parse({
        name: BackupNameSchema.parse(name)
      })
      const result: unknown = await ipcRenderer.invoke('database-backups:restore', request)
      return DatabaseBackupRestoreOutcomeSchema.parse(result)
    }
  },
  audit: {
    verify: async () => {
      const result: unknown = await ipcRenderer.invoke('audit:verify')
      return AuditVerificationSchema.parse(result)
    }
  },
  policy: {
    getState: async () => {
      const result: unknown = await ipcRenderer.invoke('policy:get-state')
      return PolicyStateSchema.parse(result)
    },
    setKillSwitch: async (enabled) => {
      const update = KillSwitchUpdateSchema.parse({ enabled })
      const result: unknown = await ipcRenderer.invoke('policy:set-kill-switch', update)
      return PolicyStateSchema.parse(result)
    },
    requestDemoDelete: async () => {
      const result: unknown = await ipcRenderer.invoke('policy:demo-delete')
      return DemoActionResultSchema.parse(result)
    },
    respondToApproval: async (requestId, actionHash, approved) => {
      const response = ApprovalResponseSchema.parse({ requestId, actionHash, approved })
      const result: unknown = await ipcRenderer.invoke('policy:respond-to-approval', response)
      return PolicyStateSchema.parse(result)
    },
    onStateChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, state: unknown): void => {
        callback(PolicyStateSchema.parse(state))
      }

      ipcRenderer.on('policy:state-changed', listener)
      return () => ipcRenderer.removeListener('policy:state-changed', listener)
    }
  },
  gateway: {
    getDashboard: async () => {
      const result: unknown = await ipcRenderer.invoke('gateway:get-dashboard')
      return GatewayDashboardSchema.parse(result)
    },
    getModels: async () => {
      const result: unknown = await ipcRenderer.invoke('gateway:get-models')
      return z.array(GatewayModelSchema).parse(result)
    },
    getProviderConsents: async () => {
      const result: unknown = await ipcRenderer.invoke('gateway:get-provider-consents')
      return z.array(GatewayProviderConsentStatusSchema).parse(result)
    },
    grantProviderConsent: async (input) => {
      const validatedInput = GatewayProviderConsentInputSchema.parse(input)
      const result: unknown = await ipcRenderer.invoke(
        'gateway:grant-provider-consent',
        validatedInput
      )
      return GatewayProviderConsentStatusSchema.parse(result)
    },
    revokeProviderConsent: async (input) => {
      const validatedInput = GatewayProviderConsentInputSchema.parse(input)
      const result: unknown = await ipcRenderer.invoke(
        'gateway:revoke-provider-consent',
        validatedInput
      )
      return GatewayProviderConsentStatusSchema.parse(result)
    },
    getCompatibleEndpoint: async () => {
      const result: unknown = await ipcRenderer.invoke('gateway:get-compatible-endpoint')
      return OpenAICompatibleEndpointViewSchema.nullable().parse(result)
    },
    configureCompatibleEndpoint: async (input) => {
      const validatedInput = OpenAICompatibleEndpointSchema.parse(input)
      const result: unknown = await ipcRenderer.invoke(
        'gateway:configure-compatible-endpoint',
        validatedInput
      )
      return OpenAICompatibleEndpointViewSchema.parse(result)
    },
    clearCompatibleEndpoint: async () => {
      const result: unknown = await ipcRenderer.invoke('gateway:clear-compatible-endpoint')
      return z.undefined().parse(result)
    },
    listCompatibleModels: async (keyId) => {
      const validatedKey = GatewayKeyIdSchema.parse({ keyId })
      const result: unknown = await ipcRenderer.invoke(
        'gateway:list-compatible-models',
        validatedKey
      )
      return CompatibleProviderModelListSchema.parse(result)
    },
    testCompatibleConnection: async (keyId) => {
      const validatedKey = GatewayKeyIdSchema.parse({ keyId })
      const result: unknown = await ipcRenderer.invoke(
        'gateway:test-compatible-connection',
        validatedKey
      )
      return CompatibleProviderTestResultSchema.parse(result)
    },
    addCompatibleKey: async (input) => {
      const validatedInput = AddCompatibleGatewayKeySchema.parse(input)
      const result: unknown = await ipcRenderer.invoke('gateway:add-compatible-key', validatedInput)
      return GatewayKeySchema.parse(result)
    },
    addKey: async (input) => {
      const validatedInput = AddGatewayKeySchema.parse(input)
      const result: unknown = await ipcRenderer.invoke('gateway:add-key', validatedInput)
      return GatewayKeySchema.parse(result)
    },
    validateKey: async (keyId) => {
      const keyInput = GatewayKeyIdSchema.parse({ keyId })
      const result: unknown = await ipcRenderer.invoke('gateway:validate-key', keyInput)
      return GatewayKeySchema.parse(result)
    },
    rotateKey: async (keyId, secret) => {
      const input = RotateGatewayKeySchema.parse({ keyId, secret })
      const result: unknown = await ipcRenderer.invoke('gateway:rotate-key', input)
      return GatewayKeySchema.parse(result)
    },
    revokeKey: async (keyId) => {
      const input = GatewayKeyIdSchema.parse({ keyId })
      const result: unknown = await ipcRenderer.invoke('gateway:revoke-key', input)
      return GatewayRevokeResultSchema.parse(result)
    },
    setKeyEnabled: async (keyId, enabled) => {
      const input = GatewayKeyEnabledSchema.parse({ keyId, enabled })
      const result: unknown = await ipcRenderer.invoke('gateway:set-key-enabled', input)
      return GatewayKeySchema.parse(result)
    },
    setMonthlyBudget: async (keyId, monthlyBudgetNanoUsd) => {
      const input = GatewayBudgetSchema.parse({ keyId, monthlyBudgetNanoUsd })
      const result: unknown = await ipcRenderer.invoke('gateway:set-monthly-budget', input)
      return GatewayKeySchema.parse(result)
    },
    streamChat: async (request, onEvent) => {
      const validatedRequest = GatewayChatRequestSchema.parse(request)
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown): void => {
          ipcRenderer.removeListener('gateway:chat:event', listener)
          if (error === undefined) resolve()
          else reject(error)
        }

        const listener = (_event: IpcRendererEvent, rawEvent: unknown): void => {
          try {
            const streamEvent = GatewayStreamEventSchema.parse(rawEvent)
            if (streamEvent.requestId !== validatedRequest.requestId) return
            onEvent(streamEvent)
            if (streamEvent.type === 'done' || streamEvent.type === 'error') finish()
          } catch (error) {
            finish(error)
          }
        }

        ipcRenderer.on('gateway:chat:event', listener)
        ipcRenderer.invoke('gateway:chat', validatedRequest).catch(finish)
      })
    },
    onRequestLogged: (callback) => {
      const listener = (_event: IpcRendererEvent, rawEvent: unknown): void => {
        callback(GatewayUpdateEventSchema.parse(rawEvent))
      }
      ipcRenderer.on('gateway:request-logged', listener)
      return () => ipcRenderer.removeListener('gateway:request-logged', listener)
    }
  },
  conversations: {
    list: async (includeArchived = false) => {
      const input = ConversationListQuerySchema.parse({ includeArchived })
      const result: unknown = await ipcRenderer.invoke('conversations:list', input)
      return z.array(ConversationSummarySchema).parse(result)
    },
    search: async (query) => {
      const input = ConversationSearchSchema.parse({ query })
      const result: unknown = await ipcRenderer.invoke('conversations:search', input)
      return z.array(ConversationSummarySchema).parse(result)
    },
    listBranches: async (conversationId) => {
      const input = ConversationIdSchema.parse({ conversationId })
      const result: unknown = await ipcRenderer.invoke('conversations:list-branches', input)
      return z.array(ConversationBranchSchema).parse(result)
    },
    create: async () => {
      const result: unknown = await ipcRenderer.invoke('conversations:create')
      return ConversationSummarySchema.parse(result)
    },
    rename: async (conversationId, title) => {
      const input = ConversationRenameSchema.parse({ conversationId, title })
      const result: unknown = await ipcRenderer.invoke('conversations:rename', input)
      return ConversationSummarySchema.parse(result)
    },
    loadMessages: async (conversationId, beforeMessageId, limit) => {
      const input = ConversationMessagesQuerySchema.parse({
        conversationId,
        ...(beforeMessageId ? { beforeMessageId } : {}),
        ...(limit !== undefined ? { limit } : {})
      })
      const result: unknown = await ipcRenderer.invoke('conversations:load-messages', input)
      return z.array(ConversationMessageSchema).parse(result)
    },
    archive: async (conversationId) => {
      const input = ConversationIdSchema.parse({ conversationId })
      const result: unknown = await ipcRenderer.invoke('conversations:archive', input)
      return z.undefined().parse(result)
    },
    restore: async (conversationId) => {
      const input = ConversationIdSchema.parse({ conversationId })
      const result: unknown = await ipcRenderer.invoke('conversations:restore', input)
      return z.undefined().parse(result)
    },
    setPinned: async (conversationId, pinned) => {
      const input = ConversationPinnedSchema.parse({ conversationId, pinned })
      const result: unknown = await ipcRenderer.invoke('conversations:set-pinned', input)
      return ConversationSummarySchema.parse(result)
    },
    delete: async (conversationId) => {
      const input = ConversationIdSchema.parse({ conversationId })
      const result: unknown = await ipcRenderer.invoke('conversations:delete', input)
      return z.undefined().parse(result)
    },
    clearAll: async () => {
      const result: unknown = await ipcRenderer.invoke('conversations:clear-all')
      return z.undefined().parse(result)
    }
  },
  chat: {
    sendMessage: async (request, onEvent) => {
      const validatedRequest = ConversationChatRequestSchema.parse(request)
      await new Promise<void>((resolve, reject) => {
        let invocationCompleted = false
        let terminalReceived = false
        let finished = false
        const finish = (error?: unknown): void => {
          if (finished) return
          finished = true
          ipcRenderer.removeListener('chat:event', listener)
          if (error === undefined) resolve()
          else reject(error)
        }
        const settleIfReady = (): void => {
          if (invocationCompleted && terminalReceived) finish()
        }
        const listener = (_event: IpcRendererEvent, rawEvent: unknown): void => {
          try {
            const streamEvent = ConversationStreamEventSchema.parse(rawEvent)
            if (streamEvent.requestId !== validatedRequest.requestId) return
            onEvent(streamEvent)
            if (
              streamEvent.type === 'done' ||
              streamEvent.type === 'error' ||
              streamEvent.type === 'stopped'
            ) {
              terminalReceived = true
              settleIfReady()
            }
          } catch (error) {
            finish(error)
          }
        }
        ipcRenderer.on('chat:event', listener)
        ipcRenderer
          .invoke('chat:send', validatedRequest)
          .then(() => {
            invocationCompleted = true
            settleIfReady()
          })
          .catch(finish)
      })
    },
    cancel: async (requestId) => {
      const input = ChatCancelRequestSchema.parse({ requestId })
      const result: unknown = await ipcRenderer.invoke('chat:cancel', input)
      return ChatCancelResultSchema.parse(result).cancelled
    }
  },
  tools: {
    listApprovedFolders: async () => {
      const result: unknown = await ipcRenderer.invoke('tools:list-approved-folders')
      return z.array(ApprovedFolderSchema).parse(result)
    },
    addApprovedFolder: async () => {
      const result: unknown = await ipcRenderer.invoke('tools:add-approved-folder')
      return result === null ? null : ApprovedFolderSchema.parse(result)
    },
    removeApprovedFolder: async (folderId) => {
      const input = ApprovedFolderIdSchema.parse({ folderId })
      const result: unknown = await ipcRenderer.invoke('tools:remove-approved-folder', input)
      return z.undefined().parse(result)
    },
    listJobs: async () => {
      const result: unknown = await ipcRenderer.invoke('tools:list-jobs')
      return z.array(ToolJobSchema).parse(result)
    },
    cancelJob: async (jobId) => {
      const input = ToolJobIdSchema.parse({ jobId })
      const result: unknown = await ipcRenderer.invoke('tools:cancel-job', input)
      return ToolJobSchema.parse(result)
    },
    onJobChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, rawJob: unknown): void => {
        callback(ToolJobSchema.parse(rawJob))
      }
      ipcRenderer.on('tools:job-changed', listener)
      return () => ipcRenderer.removeListener('tools:job-changed', listener)
    },
    listReminders: async () => {
      const result: unknown = await ipcRenderer.invoke('tools:list-reminders')
      return z.array(ReminderSchema).parse(result)
    },
    cancelReminder: async (reminderId) => {
      const input = ReminderIdSchema.parse({ reminderId })
      const result: unknown = await ipcRenderer.invoke('tools:cancel-reminder', input)
      return ReminderSchema.parse(result)
    }
  },
  system: {
    getClipboardHistory: async () => {
      const result: unknown = await ipcRenderer.invoke('system:get-clipboard-history')
      return ClipboardHistoryResultSchema.parse(result)
    },
    runDiagnostics: async () => {
      const result: unknown = await ipcRenderer.invoke('system:run-diagnostics')
      return SystemDiagnosticsSchema.parse(result)
    },
    getTimeline: async () => {
      const result: unknown = await ipcRenderer.invoke('timeline:get')
      return TimelineDataSchema.parse(result)
    },
    undo: async (entryId) => {
      const input = UndoEntrySchema.pick({ id: true }).strict().parse({ id: entryId })
      const result: unknown = await ipcRenderer.invoke('timeline:undo', input)
      return z.undefined().parse(result)
    },
    getScreenshot: async (id) => {
      const input = ScreenshotIdSchema.parse({ id })
      const result: unknown = await ipcRenderer.invoke('system:get-screenshot', input)
      return (
        ScreenshotDataSchema.nullable().parse(result === null ? null : { id, dataUrl: result })
          ?.dataUrl ?? null
      )
    }
  },
  brain: {
    route: async (input) => {
      const validatedInput = BrainRouteInputSchema.parse(input)
      const result: unknown = await ipcRenderer.invoke('brain:route', validatedInput)
      return BrainRouteResultSchema.parse(result)
    },
    chat: async (input, onEvent) => {
      const validatedInput = BrainRouteInputSchema.parse(input)
      await streamBrain(
        'brain:chat',
        [validatedInput],
        (event) =>
          'requestId' in event &&
          event.type.startsWith('chat-') &&
          event.requestId === validatedInput.requestId,
        onEvent
      )
    },
    runPlan: async (planId, onEvent) => {
      const validatedInput = BrainRunInputSchema.parse({ planId })
      await streamBrain(
        'brain:run-plan',
        [validatedInput],
        (event) => 'planId' in event && event.planId === validatedInput.planId,
        onEvent
      )
    },
    cancelPlan: async (planId) => {
      const input = BrainRunInputSchema.parse({ planId })
      const result: unknown = await ipcRenderer.invoke('brain:cancel-plan', input)
      z.undefined().parse(result)
    },
    listMemories: async () => {
      const result: unknown = await ipcRenderer.invoke('brain:list-memories')
      return z.array(BrainMemoryEntrySchema).parse(result)
    },
    deleteMemory: async (memoryId) => {
      const input = BrainMemoryIdSchema.parse({ memoryId })
      const result: unknown = await ipcRenderer.invoke('brain:delete-memory', input)
      z.undefined().parse(result)
    },
    saveLongTerm: async (memoryId) => {
      const input = BrainMemoryIdSchema.parse({ memoryId })
      const result: unknown = await ipcRenderer.invoke('brain:save-long-term', input)
      return BrainMemoryEntrySchema.parse(result)
    }
  },
  codeAgent: {
    getState: async () => {
      const result: unknown = await ipcRenderer.invoke('code-agent:get-state')
      return CodeAgentStateSchema.parse(result)
    },
    chooseSourceFolder: async () => {
      const result: unknown = await ipcRenderer.invoke('code-agent:choose-source')
      return z.string().min(1).max(32_000).nullable().parse(result)
    },
    start: async (input) => {
      const validatedInput = CodeAgentStartInputSchema.parse(input)
      const result: unknown = await ipcRenderer.invoke('code-agent:start', validatedInput)
      return CodeAgentTaskSchema.parse(result)
    },
    runFake: async (mode) => {
      const validatedMode = CodeAgentFakeModeSchema.parse(mode)
      const result: unknown = await ipcRenderer.invoke('code-agent:run-fake', validatedMode)
      return CodeAgentTaskSchema.parse(result)
    },
    cancel: async (taskId) => {
      const input = CodeAgentTaskIdSchema.parse({ taskId })
      const result: unknown = await ipcRenderer.invoke('code-agent:cancel', input)
      z.undefined().parse(result)
    },
    killAll: async () => {
      const result: unknown = await ipcRenderer.invoke('code-agent:kill-all')
      z.undefined().parse(result)
    },
    prepareDiffReview: async (taskId) => {
      const input = CodeAgentDiffReviewRequestSchema.parse({ taskId })
      const result: unknown = await ipcRenderer.invoke('code-agent:prepare-diff-review', input)
      return CodeAgentDiffReviewSchema.parse(result)
    },
    markDiffReviewPageViewed: async (reviewId, pageIndex) => {
      const input = CodeAgentDiffPageViewedSchema.parse({ reviewId, pageIndex })
      const result: unknown = await ipcRenderer.invoke('code-agent:mark-diff-page-viewed', input)
      z.undefined().parse(result)
    },
    approveDiffReview: async (reviewId, diffHash) => {
      const input = CodeAgentDiffApprovalRequestSchema.parse({ reviewId, diffHash })
      const result: unknown = await ipcRenderer.invoke('code-agent:approve-diff-review', input)
      z.undefined().parse(result)
    },
    cancelDiffReview: async (reviewId) => {
      const input = CodeAgentDiffReviewIdSchema.parse({ reviewId })
      const result: unknown = await ipcRenderer.invoke('code-agent:cancel-diff-review', input)
      z.undefined().parse(result)
    },
    listReverts: async () => {
      const result: unknown = await ipcRenderer.invoke('code-agent:list-reverts')
      return z.array(CodeAgentRevertStatusSchema).parse(result)
    },
    revert: async (transactionId, currentHashSetHash) => {
      const input = CodeAgentRevertRequestSchema.parse({ transactionId, currentHashSetHash })
      const result: unknown = await ipcRenderer.invoke('code-agent:revert', input)
      z.undefined().parse(result)
    },
    cancelRevert: async (transactionId) => {
      const input = CodeAgentRevertCancelSchema.parse({ transactionId })
      const result: unknown = await ipcRenderer.invoke('code-agent:cancel-revert', input)
      z.undefined().parse(result)
    },
    summarize: async (taskId) => {
      const input = CodeAgentTaskIdSchema.parse({ taskId })
      const result: unknown = await ipcRenderer.invoke('code-agent:summarize', input)
      return CodeAgentSummarySchema.parse(result)
    },
    deleteSavedOutput: async (taskId) => {
      const input = CodeAgentTaskIdSchema.parse({ taskId })
      const result: unknown = await ipcRenderer.invoke('code-agent:delete-saved-output', input)
      z.undefined().parse(result)
    },
    clearHistory: async () => {
      const result: unknown = await ipcRenderer.invoke('code-agent:clear-history')
      z.undefined().parse(result)
    },
    onTaskChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, rawTask: unknown): void => {
        callback(CodeAgentTaskSchema.parse(rawTask))
      }
      ipcRenderer.on('code-agent:task-changed', listener)
      return () => ipcRenderer.removeListener('code-agent:task-changed', listener)
    },
    onOutput: (callback) => {
      const listener = (_event: IpcRendererEvent, rawBatch: unknown): void => {
        callback(CodeAgentOutputBatchSchema.parse(rawBatch))
      }
      ipcRenderer.on('code-agent:output', listener)
      return () => ipcRenderer.removeListener('code-agent:output', listener)
    }
  },
  voice: {
    getState: async () => {
      const result: unknown = await ipcRenderer.invoke('voice:get-state')
      return VoiceStateSchema.parse(result)
    },
    listDevices: async () => {
      const result: unknown = await ipcRenderer.invoke('voice:list-devices')
      return VoiceDeviceListSchema.parse(result)
    },
    setMuted: async (muted) => {
      const validatedMuted = z.boolean().parse(muted)
      const result: unknown = await ipcRenderer.invoke('voice:set-muted', validatedMuted)
      return VoiceStateSchema.parse(result)
    },
    stopInteraction: async () => {
      const result: unknown = await ipcRenderer.invoke('voice:stop-interaction')
      z.undefined().parse(result)
    },
    stopEverything: async () => {
      const result: unknown = await ipcRenderer.invoke('voice:stop-everything')
      z.undefined().parse(result)
    },
    onStateChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, rawState: unknown): void => {
        callback(VoiceStateSchema.parse(rawState))
      }
      ipcRenderer.on('voice:state-changed', listener)
      return () => ipcRenderer.removeListener('voice:state-changed', listener)
    },
    onTranscript: (callback) => {
      const listener = (_event: IpcRendererEvent, rawTranscript: unknown): void => {
        callback(VoiceTranscriptSchema.parse(rawTranscript))
      }
      ipcRenderer.on('voice:transcript', listener)
      return () => ipcRenderer.removeListener('voice:transcript', listener)
    },
    onCaption: (callback) => {
      const listener = (_event: IpcRendererEvent, rawCaption: unknown): void => {
        callback(VoiceCaptionSchema.parse(rawCaption))
      }
      ipcRenderer.on('voice:caption', listener)
      return () => ipcRenderer.removeListener('voice:caption', listener)
    }
  },
  orbital: {
    getStatus: async () => {
      const result: unknown = await ipcRenderer.invoke('orbital:get-status')
      return OrbitalStatusSnapshotSchema.parse(result)
    },
    onStatusChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, rawSnapshot: unknown): void => {
        callback(OrbitalStatusSnapshotSchema.parse(rawSnapshot))
      }
      ipcRenderer.on('orbital:status-changed', listener)
      return () => ipcRenderer.removeListener('orbital:status-changed', listener)
    },
    dismissError: async () => {
      const result: unknown = await ipcRenderer.invoke('orbital:dismiss-error')
      z.undefined().parse(result)
    }
  },
  links: {
    openExternal: async (url, linkText) => {
      const request = ExternalLinkRequestSchema.parse({ url, linkText })
      const result: unknown = await ipcRenderer.invoke('links:open-external', request)
      return ExternalLinkResultSchema.parse(result)
    }
  }
}

const GatewayRevokeResultSchema = z.undefined()

contextBridge.exposeInMainWorld('orbit', orbitApi)
