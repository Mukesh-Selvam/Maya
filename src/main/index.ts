import { randomUUID } from 'node:crypto'
import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  Menu,
  Tray,
  dialog,
  globalShortcut,
  safeStorage,
  net,
  Notification,
  desktopCapturer,
  screen
} from 'electron'
import type { IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron'
import { join } from 'path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { confirmAndOpenExternalLink, getExternalLinkConfirmationDetails } from './external-link'
import { ExternalLinkRequestSchema, ExternalLinkResultSchema } from '../shared/external-link'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { z } from 'zod'
import icon from '../../resources/icon.png?asset'
import {
  ApprovalResponseSchema,
  DemoActionResultSchema,
  KillSwitchUpdateSchema,
  PolicyStateSchema,
  type PolicyState
} from '../shared/policy'
import {
  AddCompatibleGatewayKeySchema,
  AddGatewayKeySchema,
  CompatibleProviderModelListSchema,
  CompatibleProviderTestResultSchema,
  GatewayBudgetSchema,
  GatewayChatRequestSchema,
  GatewayDashboardSchema,
  GatewayKeySchema,
  GatewayKeyEnabledSchema,
  GatewayKeyIdSchema,
  GatewayModelSchema,
  GatewayProviderConsentInputSchema,
  GatewayProviderConsentStatusSchema,
  GatewayStreamEventSchema,
  GatewayUpdateEventSchema,
  OpenAICompatibleEndpointSchema,
  OpenAICompatibleEndpointViewSchema,
  RotateGatewayKeySchema,
  type GatewayProviderId,
  type GatewayStreamEvent
} from '../shared/gateway'
import {
  ChatCancelRequestSchema,
  ChatCancelResultSchema,
  ConversationBranchSchema,
  ConversationChatRequestSchema,
  ConversationClearParamsSchema,
  ConversationIdSchema,
  ConversationListQuerySchema,
  ConversationMessageSchema,
  ConversationMessagesQuerySchema,
  ConversationPinnedSchema,
  ConversationRenameSchema,
  ConversationSearchSchema,
  ConversationStreamEventSchema,
  ConversationSummarySchema,
  type ConversationStreamEvent
} from '../shared/conversation'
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
  BrainRunInputSchema
} from '../shared/brain'
import type { BrainProgressEvent } from '../shared/brain'
import {
  AuditVerificationSchema,
  SettingsExportSchema,
  SettingsSchema,
  type Settings,
  toPortableSettings
} from '../shared/settings'
import {
  BackupNameSchema,
  DatabaseBackupDeleteRequestSchema,
  DatabaseBackupEntrySchema,
  DatabaseBackupInfoSchema,
  DatabaseBackupRestoreRequestSchema,
  DatabaseBackupRestoreOutcomeSchema,
  DatabaseBackupRetentionSchema,
  isSyncedFolderPath
} from '../shared/database-backups'
import { GeminiAdapter } from './gateway/adapters/gemini'
import { OpenAICompatibleAdapter } from './gateway/adapters/openai-compatible'
import { GatewayKeyVault } from './gateway/key-vault'
import { GatewayService } from './gateway/service'
import { GatewayRequestRegistry } from './gateway/request-registry'
import { ConversationChatService } from './conversation/chat-service'
import {
  GEMINI_CHAT_PARAMS_SCHEMA,
  GatewayPipelineError,
  OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
} from './gateway/pipeline'
import { ApprovalCoordinator } from './policy/approval-coordinator'
import { engageKillSwitch, KillSwitch } from './policy/kill-switch'
import { PolicyEngine } from './policy/policy-engine'
import { ToolManifestRegistry } from './policy/tool-manifest'
import { isTrustedMainFrame } from './policy/trusted-sender'
import { InMemoryUndoJournal } from './policy/undo-journal'
import { LocalStore } from './store/database'
import type { AuditPayload } from './store/database'
import { DatabaseBackupService } from './store/database-backup-service'
import { PersistentJobQueue } from './jobs/job-queue'
import { createBuiltinTools } from './tools/builtins'
import { ApprovedFolderAccess } from './tools/folder-access'
import { ReminderService } from './tools/reminder-service'
import { ToolPluginLoader } from './tools/tool-runtime'
import { createSystemTools } from './tools/system-tools'
import { WindowsPowerShellRunner, WindowsSystemAdapter } from './system/windows-system-adapter'
import type { SystemAdapter } from './system/system-adapter'
import { TimelineService } from './system/timeline-service'
import { ContentQuarantine } from './brain/content-quarantine'
import { BrainMemoryService } from './brain/memory-service'
import { IntentRouter } from './brain/intent-router'
import { BrainService } from './brain/brain-service'
import { CodeAgentProcessRunner } from './tools/code-agent/process-runner'
import {
  CodeAgentTaskService,
  CodeAgentApprovalParamsSchema
} from './tools/code-agent/task-service'
import { CodeAgentWorkspaceManager } from './tools/code-agent/workspace-manager'
import { CodeAgentCopyOutTransactions } from './tools/code-agent/copy-out-transaction'
import {
  CodeAgentFakeModeSchema,
  CodeAgentOutputBatchSchema,
  CodeAgentStartInputSchema,
  CodeAgentStateSchema,
  CodeAgentSummarySchema,
  CodeAgentTaskIdSchema,
  CodeAgentTaskSchema
} from '../shared/code-agent'
import {
  CodeAgentDiffApprovalParamsSchema,
  CodeAgentDiffApprovalRequestSchema,
  CodeAgentDiffReviewRequestSchema,
  CodeAgentDiffReviewIdSchema,
  CodeAgentDiffReviewSchema,
  CodeAgentDiffPageViewedSchema,
  CodeAgentRevertApprovalParamsSchema,
  CodeAgentRevertCancelSchema,
  CodeAgentRevertRequestSchema,
  CodeAgentRevertStatusSchema
} from '../shared/code-agent-diff'
import { isDevFakeCliEnabled } from './tools/code-agent/dev-fake-cli'
import { VoiceCaptureManager } from './voice/voice-capture'
import { OrbitalStatusService } from './orbital/orbital-status-service'
import { createBeforeQuitShutdownHandler } from './before-quit-shutdown'
import { OrbitalStatusSnapshotSchema } from '../shared/orbital-status'
import {
  VoiceCaptionSchema,
  VoiceDeviceListSchema,
  VoiceStateSchema,
  VoiceTranscriptSchema,
  type VoiceState
} from '../shared/voice'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let localStore: LocalStore | null = null
let databaseBackupService: DatabaseBackupService | null = null
let isDatabaseRestoreInProgress = false
let policyEngine: PolicyEngine | null = null
let gatewayService: GatewayService | null = null
let conversationChatService: ConversationChatService | null = null
let approvedFolderAccess: ApprovedFolderAccess | null = null
let jobQueue: PersistentJobQueue | null = null
let toolPluginLoader: ToolPluginLoader | null = null
let reminderService: ReminderService | null = null
let systemAdapter: SystemAdapter | null = null
let undoJournal: InMemoryUndoJournal | null = null
let timelineService: TimelineService | null = null
let brainService: BrainService | null = null
let codeAgentProcessRunner: CodeAgentProcessRunner | null = null
let codeAgentTaskService: CodeAgentTaskService | null = null
let contentQuarantine: ContentQuarantine | null = null
let voiceCaptureManager: VoiceCaptureManager | null = null
let trustedAppUrl: string | null = null
let isQuitting = false
let registeredHotkeys: Pick<Settings, 'killSwitchHotkey' | 'muteHotkey'> | null = null
let unsubscribeOrbitalStatus: (() => void) | null = null

const noArgumentsSchema = z.tuple([])
const settingsArgumentsSchema = z.tuple([SettingsSchema])
const killSwitchArgumentsSchema = z.tuple([KillSwitchUpdateSchema])
const approvalResponseArgumentsSchema = z.tuple([ApprovalResponseSchema])
const addGatewayKeyArgumentsSchema = z.tuple([AddGatewayKeySchema])
const addCompatibleGatewayKeyArgumentsSchema = z.tuple([AddCompatibleGatewayKeySchema])
const rotateGatewayKeyArgumentsSchema = z.tuple([RotateGatewayKeySchema])
const compatibleEndpointArgumentsSchema = z.tuple([OpenAICompatibleEndpointSchema])
const gatewayKeyIdArgumentsSchema = z.tuple([GatewayKeyIdSchema])
const gatewayKeyEnabledArgumentsSchema = z.tuple([GatewayKeyEnabledSchema])
const gatewayBudgetArgumentsSchema = z.tuple([GatewayBudgetSchema])
const gatewayChatArgumentsSchema = z.tuple([GatewayChatRequestSchema])
const gatewayProviderConsentArgumentsSchema = z.tuple([GatewayProviderConsentInputSchema])
const conversationListArgumentsSchema = z.tuple([ConversationListQuerySchema])
const conversationSearchArgumentsSchema = z.tuple([ConversationSearchSchema])
const conversationRenameArgumentsSchema = z.tuple([ConversationRenameSchema])
const conversationMessagesArgumentsSchema = z.tuple([ConversationMessagesQuerySchema])
const conversationPinnedArgumentsSchema = z.tuple([ConversationPinnedSchema])
const conversationIdArgumentsSchema = z.tuple([ConversationIdSchema])
const conversationChatArgumentsSchema = z.tuple([ConversationChatRequestSchema])
const chatCancelArgumentsSchema = z.tuple([ChatCancelRequestSchema])
const approvedFolderIdArgumentsSchema = z.tuple([ApprovedFolderIdSchema])
const toolJobIdArgumentsSchema = z.tuple([ToolJobIdSchema])
const reminderIdArgumentsSchema = z.tuple([ReminderIdSchema])
const timelineUndoArgumentsSchema = z.tuple([UndoEntrySchema.pick({ id: true }).strict()])
const codeAgentStartArgumentsSchema = z.tuple([CodeAgentStartInputSchema])
const codeAgentTaskIdArgumentsSchema = z.tuple([CodeAgentTaskIdSchema])
const codeAgentFakeModeArgumentsSchema = z.tuple([CodeAgentFakeModeSchema])
const codeAgentDiffReviewArgumentsSchema = z.tuple([CodeAgentDiffReviewRequestSchema])
const codeAgentDiffReviewIdArgumentsSchema = z.tuple([CodeAgentDiffReviewIdSchema])
const codeAgentDiffPageViewedArgumentsSchema = z.tuple([CodeAgentDiffPageViewedSchema])
const codeAgentDiffApprovalArgumentsSchema = z.tuple([CodeAgentDiffApprovalRequestSchema])
const codeAgentRevertArgumentsSchema = z.tuple([CodeAgentRevertRequestSchema])
const codeAgentRevertCancelArgumentsSchema = z.tuple([CodeAgentRevertCancelSchema])
const databaseBackupListArgumentsSchema = z.tuple([DatabaseBackupRetentionSchema])
const databaseBackupDeleteArgumentsSchema = z.tuple([DatabaseBackupDeleteRequestSchema])
const databaseBackupRestoreArgumentsSchema = z.tuple([DatabaseBackupRestoreRequestSchema])
const voiceMutedArgumentsSchema = z.tuple([z.boolean()])
const killSwitch = new KillSwitch()
const approvalCoordinator = new ApprovalCoordinator(randomUUID)
const activeGatewayRequests = new GatewayRequestRegistry()
const orbitalStatusService = new OrbitalStatusService(undefined, undefined, () => net.isOnline())

const getPolicyState = (): PolicyState =>
  PolicyStateSchema.parse({
    killSwitchEnabled: killSwitch.isEnabled,
    pendingApprovals: approvalCoordinator.listPending()
  })

const broadcastPolicyState = (): void => {
  const state = getPolicyState()
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('policy:state-changed', state)
  }
}

const broadcastOrbitalStatus = (snapshot: unknown): void => {
  const validatedSnapshot = OrbitalStatusSnapshotSchema.parse(snapshot)
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('orbital:status-changed', validatedSnapshot)
    }
  }
}

const syncOrbitalHeartbeatVisibility = (): void => {
  const hasVisibleWindow = BrowserWindow.getAllWindows().some(
    (window) => !window.isDestroyed() && window.isVisible() && !window.isMinimized()
  )
  orbitalStatusService.setHeartbeatPaused(!hasVisibleWindow)
}

const handleOrbitalWindowShown = (): void => {
  syncOrbitalHeartbeatVisibility()
  orbitalStatusService.publishCurrentSnapshot()
}

const broadcastVoiceState = (state: VoiceState): void => {
  const validatedState = VoiceStateSchema.parse(state)
  orbitalStatusService.setVoiceState(validatedState)
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('voice:state-changed', validatedState)
  }
}

export function publishVoiceTranscript(rawTranscript: unknown): void {
  const transcript = VoiceTranscriptSchema.parse(rawTranscript)
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('voice:transcript', transcript)
  }
}

export function publishVoiceCaption(rawCaption: unknown): void {
  const caption = VoiceCaptionSchema.parse(rawCaption)
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('voice:caption', caption)
  }
}

approvalCoordinator.subscribe(broadcastPolicyState)
approvalCoordinator.subscribe(() => {
  orbitalStatusService.setPendingApprovalCount(approvalCoordinator.listPending().length)
})
killSwitch.subscribe((enabled) => orbitalStatusService.setKillSwitchEnabled(enabled))

const requireStore = (): LocalStore => {
  if (isDatabaseRestoreInProgress) throw new Error('The local database is being restored.')
  if (!localStore) throw new Error('Local storage is not initialized.')
  return localStore
}

const requireDatabaseBackupService = (): DatabaseBackupService => {
  if (!databaseBackupService) {
    databaseBackupService = new DatabaseBackupService({
      databasePath: join(app.getPath('userData'), 'orbit.sqlite'),
      backupDirectory: join(app.getPath('userData'), 'backups'),
      confirmRestore: async (backupName) => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          throw new Error('ORBIT window is unavailable.')
        }
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Restore database backup',
          message: `Restore "${backupName}"?`,
          detail: 'A pre-restore backup will be created first. ORBIT must restart after restoring.',
          buttons: ['Cancel', 'Restore backup'],
          cancelId: 0,
          defaultId: 0,
          noLink: true
        })
        return response === 1
      },
      quiesceAndClose: async () => {
        isDatabaseRestoreInProgress = true
        try {
          approvalCoordinator.cancelPending()
          brainService?.cancelAllPlans()
          activeGatewayRequests.cancelAll()
          await activeGatewayRequests.waitForIdle(15_000)

          const taskService = codeAgentTaskService
          const processRunner = codeAgentProcessRunner
          const voiceManager = voiceCaptureManager
          if (taskService) await taskService.dispose()
          if (processRunner) await processRunner.dispose()
          if (voiceManager) await voiceManager.dispose()
          codeAgentTaskService = null
          codeAgentProcessRunner = null
          voiceCaptureManager = null
          if (!localStore) throw new Error('Local storage is unavailable during restore.')
          localStore.close()
        } catch (error) {
          if (localStore?.isOpen) isDatabaseRestoreInProgress = false
          throw error
        }
      },
      reopenAndResume: async () => {
        if (!localStore) throw new Error('Local storage is unavailable after restore.')
        localStore.reopen()
        isDatabaseRestoreInProgress = false
      }
    })
  }
  return databaseBackupService
}

const assertDatabaseNotRestoring = (): void => {
  if (isDatabaseRestoreInProgress) {
    throw new Error('Database backup operations are unavailable during a restore.')
  }
}

const requirePolicyEngine = (): PolicyEngine => {
  if (!policyEngine) throw new Error('The policy engine is not initialized.')
  return policyEngine
}

const requireCodeAgentTaskService = (): CodeAgentTaskService => {
  if (!codeAgentTaskService) throw new Error('The Code Agent task service is unavailable.')
  return codeAgentTaskService
}

const initializeCodeAgentProcessRunner = async (): Promise<void> => {
  const managedRoot = join(app.getPath('userData'), 'code-agent')
  const workspaceRoot = join(managedRoot, 'tasks')
  const stateRoot = join(managedRoot, 'state')
  await Promise.all([
    mkdir(workspaceRoot, { recursive: true }),
    mkdir(stateRoot, { recursive: true })
  ])
  const launcherPath = app.isPackaged
    ? join(process.resourcesPath, 'native', 'launcher', 'OrbitLauncher.exe')
    : join(process.cwd(), 'build', 'native', 'OrbitLauncher.exe')
  const runner = new CodeAgentProcessRunner({
    managedRoot,
    workspaceRoot,
    stateRoot,
    launcherPath,
    killSwitch,
    onAudit: (entry) => {
      const payload: AuditPayload = {
        taskId: entry.taskId,
        action: entry.action
      }
      if (entry.adapterId) payload['adapterId'] = entry.adapterId
      if (entry.outcome) payload['outcome'] = entry.outcome
      if (entry.pid !== undefined) payload['pid'] = entry.pid
      if (entry.creationTime) payload['creationTime'] = entry.creationTime
      if (entry.exitCode !== undefined) payload['exitCode'] = entry.exitCode
      if (entry.cleanupOk !== undefined) payload['cleanupOk'] = entry.cleanupOk
      if (entry.reason) payload['reason'] = entry.reason
      requireStore().appendAuditEntry(`code_agent.${entry.action}`, payload)
    },
    onOutput: (taskId, output) => codeAgentTaskService?.handleOutput(taskId, output),
    onStarted: (taskId) => codeAgentTaskService?.markIsolationVerified(taskId)
  })
  try {
    await runner.sweepOrphans()
    const formerUserDataRoot = join(app.getPath('appData'), String.fromCharCode(109, 97, 121, 97))
    await runner.sweepLegacyOrphans(
      join(formerUserDataRoot, 'code-agent'),
      join(formerUserDataRoot, 'code-agent', 'state')
    )
    codeAgentProcessRunner = runner
  } catch (error) {
    await runner.dispose()
    reportSafetyError('Code Agent launcher unavailable', error)
  }
}

const requireGatewayService = (): GatewayService => {
  if (!gatewayService) throw new Error('The gateway is not initialized.')
  return gatewayService
}

const requireConversationChatService = (): ConversationChatService => {
  if (!conversationChatService) {
    throw new Error('The conversation chat service is not initialized.')
  }
  return conversationChatService
}

const cancelConversationRequests = (conversationId: string): void => {
  for (const request of activeGatewayRequests.cancelConversation(conversationId)) {
    approvalCoordinator.cancelTask(request.taskId)
  }
}

const requireApprovedFolderAccess = (): ApprovedFolderAccess => {
  if (!approvedFolderAccess) throw new Error('Approved folder access is not initialized.')
  return approvedFolderAccess
}

const requireJobQueue = (): PersistentJobQueue => {
  if (!jobQueue) throw new Error('The tool job queue is not initialized.')
  return jobQueue
}

const requireToolPluginLoader = (): ToolPluginLoader => {
  if (!toolPluginLoader) throw new Error('The tool runtime is not initialized.')
  return toolPluginLoader
}

const requireReminderService = (): ReminderService => {
  if (!reminderService) throw new Error('The reminder service is not initialized.')
  return reminderService
}

const requireSystemAdapter = (): SystemAdapter => {
  if (!systemAdapter) throw new Error('The system adapter is not initialized.')
  return systemAdapter
}

const requireUndoJournal = (): InMemoryUndoJournal => {
  if (!undoJournal) throw new Error('The undo journal is not initialized.')
  return undoJournal
}

const requireTimelineService = (): TimelineService => {
  if (!timelineService) throw new Error('The Timeline service is not initialized.')
  return timelineService
}

const requireBrainService = (): BrainService => {
  if (!brainService) throw new Error('The Brain service is not initialized.')
  return brainService
}

const requireVoiceCaptureManager = (): VoiceCaptureManager => {
  if (!voiceCaptureManager) throw new Error('The voice capture service is not initialized.')
  return voiceCaptureManager
}

const broadcastGatewayUpdate = (): void => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const event = GatewayUpdateEventSchema.parse({ updatedAt: new Date().toISOString() })
  mainWindow.webContents.send('gateway:request-logged', event)
}

const trackGatewayStatusEvent = (provider: GatewayProviderId, event: GatewayStreamEvent): void => {
  if (provider === 'ollama') return
  if (event.type === 'done') {
    orbitalStatusService.recordProviderResponse(provider, true)
  } else if (
    event.type === 'error' &&
    (event.code === 'network_error' || event.code === 'provider_unavailable')
  ) {
    orbitalStatusService.recordProviderResponse(provider, false)
  } else if (event.type === 'tool-status') {
    if (event.status === 'started') {
      orbitalStatusService.startOperation(event.jobId, 'acting')
    } else {
      orbitalStatusService.finishOperation(event.jobId, event.status === 'failed')
    }
  }
}

const broadcastToolJob = (job: z.infer<typeof ToolJobSchema>): void => {
  const validatedJob = ToolJobSchema.parse(job)
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('tools:job-changed', validatedJob)
}

const requireTrustedMainWindow = (event: IpcMainInvokeEvent): void => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !trustedAppUrl ||
    !isTrustedMainFrame(event, mainWindow.webContents, trustedAppUrl)
  ) {
    throw new Error("This request must come from ORBIT's trusted main window.")
  }
}

const applyStartWithWindows = (enabled: boolean): void => {
  if (process.platform !== 'win32') return

  const current = app.getLoginItemSettings().openAtLogin
  if (current === enabled) return

  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: process.execPath,
    args: [app.getAppPath()]
  })
}

const initializeLocalStore = (): void => {
  localStore = new LocalStore(join(app.getPath('userData'), 'orbit.sqlite'))
  const startWithWindows = process.platform === 'win32' && app.getLoginItemSettings().openAtLogin
  const settings = requireStore().initializeSettings({ startWithWindows })
  applyStartWithWindows(settings.startWithWindows)
}

const initializeVoiceCaptureManager = (): void => {
  const helperPath = app.isPackaged
    ? join(process.resourcesPath, 'native', 'voice', 'OrbitVoiceCapture.exe')
    : join(process.cwd(), 'build', 'native', 'OrbitVoiceCapture.exe')
  voiceCaptureManager = new VoiceCaptureManager({
    helperPath,
    stagingRoot: join(app.getPath('userData'), 'voice', 'staging'),
    selectedDeviceId: requireStore().getSettings().microphoneDeviceId,
    onState: (state) => {
      broadcastVoiceState(state)
      updateTrayMenu()
    }
  })
}

const initializePolicyEngine = (): void => {
  const manifests = new ToolManifestRegistry()
  const builtins = createBuiltinTools({
    store: requireStore(),
    folders: requireApprovedFolderAccess(),
    now: () => new Date(),
    platform: process.platform
  })
  toolPluginLoader = new ToolPluginLoader(manifests, requireJobQueue())
  for (const manifest of builtins.manifests) {
    toolPluginLoader.registerPlugin(manifest, builtins.handlers)
  }
  const systemTools = createSystemTools(requireSystemAdapter())
  for (const manifest of systemTools.manifests) {
    toolPluginLoader.registerPlugin(manifest, systemTools.handlers)
  }
  manifests.register({
    id: 'demo',
    actions: [
      {
        id: 'delete-files',
        name: 'Delete files (demo)',
        description: 'Demonstration only. ORBIT will not read or modify any files.',
        tier: 3,
        inputSchema: z.object({}).strict()
      }
    ]
  })
  manifests.register({
    id: 'gateway',
    actions: [
      {
        id: 'gemini-chat',
        name: 'Send chat to Google Gemini',
        description: 'Send the visible chat prompt to Google Gemini for processing.',
        tier: 3,
        inputSchema: GEMINI_CHAT_PARAMS_SCHEMA
      },
      {
        id: 'openai-compatible-chat',
        name: 'Send chat to the configured provider',
        description:
          'Send the exact current conversation text to the configured OpenAI-compatible provider.',
        tier: 3,
        inputSchema: OPENAI_COMPATIBLE_CHAT_PARAMS_SCHEMA
      }
    ]
  })
  manifests.register({
    id: 'conversations',
    actions: [
      {
        id: 'set-pinned',
        name: 'Pin or unpin conversation',
        description: 'Change a conversation pin. This action is reversible.',
        tier: 1,
        inputSchema: ConversationPinnedSchema
      },
      {
        id: 'archive',
        name: 'Archive conversation',
        description: 'Hide a saved conversation. This action can be undone.',
        tier: 1,
        inputSchema: ConversationIdSchema
      },
      {
        id: 'restore',
        name: 'Restore conversation',
        description: 'Restore a previously archived conversation. This action can be undone.',
        tier: 1,
        inputSchema: ConversationIdSchema
      },
      {
        id: 'delete',
        name: 'Permanently delete conversation',
        description: 'Permanently delete a conversation and its saved messages.',
        tier: 3,
        inputSchema: ConversationIdSchema
      },
      {
        id: 'clear',
        name: 'Permanently clear chat history',
        description: 'Permanently delete the selected set of saved conversations and messages.',
        tier: 3,
        inputSchema: ConversationClearParamsSchema
      }
    ]
  })
  manifests.register({
    id: 'code-agent',
    actions: [
      {
        id: 'run-task',
        name: 'Run Code Agent task',
        description:
          'Run the selected coding CLI in its isolated ORBIT workspace. Network access is disabled.',
        tier: 3,
        inputSchema: CodeAgentApprovalParamsSchema
      },
      {
        id: 'copy-out',
        name: 'Apply Code Agent changes to source',
        description:
          'Tier 3 on-screen approval to apply the exact reviewed diff transactionally to the selected source folder.',
        tier: 3,
        inputSchema: CodeAgentDiffApprovalParamsSchema
      },
      {
        id: 'revert',
        name: 'Revert Code Agent changes',
        description:
          'Tier 3 on-screen approval to restore copy-out preimages and move newly added files to the Recycle Bin.',
        tier: 3,
        inputSchema: CodeAgentRevertApprovalParamsSchema
      }
    ]
  })
  toolPluginLoader.seal()

  policyEngine = new PolicyEngine({
    manifests,
    authorizePermission: async (permission, params) => {
      if (permission === 'files.read') {
        if (typeof params !== 'object' || params === null || !('path' in params)) return false
        const path = params.path
        return typeof path === 'string' && requireApprovedFolderAccess().isPathAllowed(path)
      }
      if (permission === 'processes.read' || permission === 'scheduler.read') return true
      if (permission === 'scheduler.write') return true
      if (permission.startsWith('system.')) return process.platform === 'win32'
      return false
    },
    approvals: approvalCoordinator,
    audit: {
      record: (entry) => {
        const payload: AuditPayload = {
          toolId: entry.toolId,
          actionId: entry.actionId,
          taskId: entry.taskId,
          tier: entry.tier,
          outcome: entry.outcome,
          denialReason: entry.denialReason ?? null,
          actionName: entry.actionName ?? null,
          actionHash: entry.actionHash ?? null
        }
        requireStore().appendAuditEntry('policy.action', payload)
      }
    },
    undoJournal: requireUndoJournal(),
    killSwitch,
    createId: randomUUID
  })
  toolPluginLoader.setPolicyEngine(policyEngine)
}

const initializeGatewayService = (): void => {
  const store = requireStore()
  const service = new GatewayService(
    store,
    new GatewayKeyVault(store, safeStorage, randomUUID),
    requirePolicyEngine(),
    new GeminiAdapter(),
    broadcastGatewayUpdate,
    () => new Date(),
    requireToolPluginLoader(),
    new OpenAICompatibleAdapter(),
    killSwitch
  )
  gatewayService = service
  conversationChatService = new ConversationChatService(store, service, randomUUID)
}

const initializeBrainService = (): void => {
  const cloudModel = requireGatewayService()
  const quarantine = new ContentQuarantine(cloudModel)
  contentQuarantine = quarantine
  const memory = new BrainMemoryService(requireStore())
  const router = new IntentRouter(
    cloudModel,
    requireToolPluginLoader(),
    memory,
    randomUUID,
    () => new Date(),
    quarantine
  )
  brainService = new BrainService(
    router,
    memory,
    requireGatewayService(),
    requireToolPluginLoader(),
    requireJobQueue(),
    approvalCoordinator,
    randomUUID,
    quarantine,
    () => requireStore().getSettings().rememberVoiceChatInMemory
  )
}

const initializeCodeAgentTaskService = async (): Promise<void> => {
  if (!codeAgentProcessRunner) return
  const managedRoot = join(app.getPath('userData'), 'code-agent')
  const workspaceManager = new CodeAgentWorkspaceManager({
    rootPath: join(managedRoot, 'tasks'),
    applicationRoot: app.getAppPath(),
    protectedRoots: [app.getPath('userData')]
  })
  const devFakeCli = isDevFakeCliEnabled(app.isPackaged, process.env['ORBIT_DEV_FAKE_CLI'])
    ? {
        executablePath: join(process.cwd(), 'build', 'native', 'OrbitFakeCodeAgentCli.exe'),
        sourcePath: join(process.cwd(), 'tests', 'fakes', 'code-agent-dev-workspace')
      }
    : undefined
  if (
    devFakeCli &&
    (!existsSync(devFakeCli.executablePath) || !existsSync(devFakeCli.sourcePath))
  ) {
    throw new Error('The development fake CLI or its workspace seed is missing.')
  }
  const service = new CodeAgentTaskService({
    runner: codeAgentProcessRunner,
    workspaceManager,
    copyOutTransactions: new CodeAgentCopyOutTransactions({
      rootPath: join(app.getPath('userData'), 'code-agent-transactions'),
      audit: (action, payload) => requireStore().appendAuditEntry(action, payload),
      recycleFile: (path) => shell.trashItem(path)
    }),
    store: requireStore(),
    policyEngine: requirePolicyEngine(),
    approvals: approvalCoordinator,
    killSwitch,
    devFakeCli,
    getQuarantine: () => {
      if (!contentQuarantine) throw new Error('Content quarantine is not initialized.')
      return contentQuarantine
    },
    onTaskChanged: (task) => {
      const validatedTask = CodeAgentTaskSchema.parse(task)
      if (validatedTask.status === 'running' || validatedTask.status === 'cancelling') {
        orbitalStatusService.startOperation(validatedTask.id, 'acting')
      } else {
        orbitalStatusService.finishOperation(validatedTask.id, validatedTask.status === 'failed')
      }
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('code-agent:task-changed', validatedTask)
      }
    },
    onOutput: (batch) => {
      const validatedBatch = CodeAgentOutputBatchSchema.parse(batch)
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('code-agent:output', validatedBatch)
      }
    },
    reportError: (error) => console.error('Code Agent task failed.', error)
  })
  await service.initialize()
  codeAgentTaskService = service
}

const initializeTools = (): void => {
  const store = requireStore()
  approvedFolderAccess = new ApprovedFolderAccess(store, randomUUID)
  jobQueue = new PersistentJobQueue(store, broadcastToolJob, randomUUID)
  const journal = new InMemoryUndoJournal()
  undoJournal = journal
  const adapter = new WindowsSystemAdapter(
    new WindowsPowerShellRunner(process.platform),
    {
      capturePrimaryDisplay: async () => {
        const primaryDisplayId = String(screen.getPrimaryDisplay().id)
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1920, height: 1080 }
        })
        const source = sources.find((candidate) => candidate.display_id === primaryDisplayId)
        if (!source) throw new Error('Windows did not provide a screenshot source.')
        const { width, height } = source.thumbnail.getSize()
        return { png: source.thumbnail.toPNG(), width, height }
      }
    },
    randomUUID,
    () => new Date(),
    () => app.getAppMetrics().map((metric) => metric.pid)
  )
  systemAdapter = adapter
  timelineService = new TimelineService(store, journal, adapter)
}

const initializeReminderService = (): void => {
  reminderService = new ReminderService(requireStore(), (reminder) => {
    if (!Notification.isSupported()) {
      console.error('ORBIT cannot display system notifications on this device.')
      return
    }
    new Notification({ title: 'ORBIT reminder', body: reminder.title }).show()
  })
  reminderService.start()
}

const setKillSwitch = (enabled: boolean): PolicyState => {
  if (killSwitch.isEnabled === enabled) return getPolicyState()

  if (enabled) {
    engageKillSwitch(
      killSwitch,
      () => brainService?.cancelAllPlans(),
      () => jobQueue?.cancelActive()
    )
    for (const request of activeGatewayRequests.cancelAll()) {
      approvalCoordinator.cancelTask(request.taskId)
    }
    gatewayService?.abortInternalRequests()
    updateTrayMenu()
    broadcastPolicyState()
    requireStore().appendAuditEntry('policy.kill_switch', { enabled: true })
  } else {
    requireStore().appendAuditEntry('policy.kill_switch', { enabled: false })
    killSwitch.release()
    updateTrayMenu()
    broadcastPolicyState()
  }

  return getPolicyState()
}

const reportSafetyError = (title: string, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(title, error)
  dialog.showErrorBox(title, message)
}

const saveSettings = async (settings: Settings): Promise<Settings> => {
  const store = requireStore()
  const current = store.getSettings()
  const launchSettingChanged = current.startWithWindows !== settings.startWithWindows
  const hotkeysChanged =
    current.killSwitchHotkey !== settings.killSwitchHotkey ||
    current.muteHotkey !== settings.muteHotkey
  const microphoneDeviceChanged = current.microphoneDeviceId !== settings.microphoneDeviceId

  if (launchSettingChanged) applyStartWithWindows(settings.startWithWindows)

  let hotkeysApplied = false
  let microphoneDeviceApplied = false
  let savedSettings: Settings
  try {
    if (hotkeysChanged) {
      registerGlobalHotkeys(settings)
      hotkeysApplied = true
    }
    if (microphoneDeviceChanged) {
      if (settings.microphoneDeviceId !== null) {
        const devices = await requireVoiceCaptureManager().listDevices()
        if (!devices.some((device) => device.id === settings.microphoneDeviceId)) {
          throw new Error('The selected microphone is not available.')
        }
      }
      await requireVoiceCaptureManager().setDevice(settings.microphoneDeviceId)
      microphoneDeviceApplied = true
    }
    savedSettings = store.saveSettings(settings)
  } catch (error) {
    const rollbackErrors: unknown[] = []
    if (microphoneDeviceApplied) {
      try {
        await requireVoiceCaptureManager().setDevice(current.microphoneDeviceId)
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (hotkeysApplied) {
      try {
        registerGlobalHotkeys(current)
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (launchSettingChanged) {
      try {
        applyStartWithWindows(current.startWithWindows)
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Saving settings failed and one or more system settings could not be restored.',
        { cause: error }
      )
    }
    throw error
  }

  if (launchSettingChanged || hotkeysChanged || microphoneDeviceChanged) updateTrayMenu()
  return SettingsSchema.parse(savedSettings)
}

const registerStorageIpc = (): void => {
  ipcMain.handle('settings:get', (_event: IpcMainInvokeEvent, ...args: unknown[]): Settings => {
    noArgumentsSchema.parse(args)
    return SettingsSchema.parse(requireStore().getSettings())
  })

  ipcMain.handle(
    'settings:save',
    async (_event: IpcMainInvokeEvent, ...args: unknown[]): Promise<Settings> => {
      const [input] = settingsArgumentsSchema.parse(args)
      return SettingsSchema.parse(await saveSettings(SettingsSchema.parse(input)))
    }
  )

  ipcMain.handle(
    'settings:export-portable',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<boolean> => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT window is unavailable.')
      const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Export portable settings',
        defaultPath: 'orbit-settings.json',
        filters: [{ name: 'JSON settings', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) return false
      const transfer = SettingsExportSchema.parse({
        format: 'orbit-settings',
        version: 1,
        settings: toPortableSettings(requireStore().getSettings())
      })
      await writeFile(result.filePath, JSON.stringify(transfer, null, 2), {
        encoding: 'utf8',
        flag: 'w'
      })
      return true
    }
  )

  ipcMain.handle(
    'settings:import-portable',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<Settings | null> => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT window is unavailable.')
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Import portable settings',
        filters: [{ name: 'JSON settings', extensions: ['json'] }],
        properties: ['openFile']
      })
      if (result.canceled || result.filePaths.length === 0) return null
      const source = result.filePaths[0]
      if (!source) return null
      const file = await readFile(source)
      if (file.byteLength > 65_536) throw new Error('Settings files must be at most 64 KiB.')
      const transfer = SettingsExportSchema.parse(JSON.parse(file.toString('utf8')))
      const current = SettingsSchema.parse(requireStore().getSettings())
      return SettingsSchema.parse(
        await saveSettings(SettingsSchema.parse({ ...current, ...transfer.settings }))
      )
    }
  )

  ipcMain.handle('database-backups:get-info', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    assertDatabaseNotRestoring()
    const directoryPath = join(app.getPath('userData'), 'backups')
    return DatabaseBackupInfoSchema.parse({
      directoryPath,
      isSyncedFolder: isSyncedFolderPath(directoryPath)
    })
  })

  ipcMain.handle('database-backups:list', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    assertDatabaseNotRestoring()
    const [retentionDays] = databaseBackupListArgumentsSchema.parse(args)
    return z
      .array(DatabaseBackupEntrySchema)
      .parse(await requireDatabaseBackupService().listBackups(retentionDays))
  })

  ipcMain.handle(
    'database-backups:create',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      assertDatabaseNotRestoring()
      noArgumentsSchema.parse(args)
      const backup = DatabaseBackupEntrySchema.parse(
        await requireDatabaseBackupService().createBackup()
      )
      requireStore().appendAuditEntry('database_backup.created', {
        backupName: backup.name,
        sizeBytes: backup.sizeBytes,
        schemaVersion: backup.schemaVersion
      })
      return backup
    }
  )

  ipcMain.handle(
    'database-backups:delete',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<boolean> => {
      requireTrustedMainWindow(event)
      assertDatabaseNotRestoring()
      const [{ name }] = databaseBackupDeleteArgumentsSchema.parse(args)
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT window is unavailable.')
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Delete database backup',
        message: `Delete "${name}"?`,
        detail: 'This backup will be permanently removed. This action cannot be undone.',
        buttons: ['Cancel', 'Delete backup'],
        cancelId: 0,
        defaultId: 0,
        noLink: true
      })
      if (response !== 1) return false
      await requireDatabaseBackupService().deleteBackup(BackupNameSchema.parse(name))
      requireStore().appendAuditEntry('database_backup.deleted', { backupName: name })
      return true
    }
  )

  ipcMain.handle(
    'database-backups:restore',
    async (
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<ReturnType<typeof DatabaseBackupRestoreOutcomeSchema.parse>> => {
      requireTrustedMainWindow(event)
      assertDatabaseNotRestoring()
      const [{ name }] = databaseBackupRestoreArgumentsSchema.parse(args)
      try {
        const restored = await requireDatabaseBackupService().restoreBackup(
          BackupNameSchema.parse(name)
        )
        requireStore().appendAuditEntry('database_backup.restored', {
          backupName: restored.backupName,
          preRestoreBackupName: restored.preRestoreBackupName
        })
        if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT window is unavailable.')
        await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Backup restored',
          message: `"${name}" was restored.`,
          detail: 'ORBIT will restart now.',
          buttons: ['Restart ORBIT'],
          noLink: true
        })
        setTimeout(() => {
          app.relaunch()
          app.quit()
        }, 250)
        return DatabaseBackupRestoreOutcomeSchema.parse({
          name: restored.backupName,
          restartRequired: true
        })
      } catch (error) {
        if (error instanceof Error && error.message === 'Database restore was not confirmed.') {
          return null
        }
        const rollbackIncomplete = error instanceof AggregateError
        const message = rollbackIncomplete
          ? 'The restore failed and ORBIT could not confirm that the previous database was restored. Recovery files were retained. Keep this window open and contact support.'
          : `The restore of "${name}" failed. ORBIT will restart using the previous database.`
        if (mainWindow && !mainWindow.isDestroyed()) {
          await dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: 'Restore failed',
            message,
            buttons: ['Close'],
            noLink: true
          })
        }
        if (!rollbackIncomplete) {
          setTimeout(() => {
            app.relaunch()
            app.quit()
          }, 250)
        }
        throw new Error(message, { cause: error })
      }
    }
  )

  ipcMain.handle('audit:verify', (_event: IpcMainInvokeEvent, ...args: unknown[]) => {
    noArgumentsSchema.parse(args)
    return AuditVerificationSchema.parse(requireStore().verifyAuditLog())
  })
}

const registerOrbitalIpc = (): void => {
  ipcMain.handle('orbital:get-status', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return OrbitalStatusSnapshotSchema.parse(orbitalStatusService.getSnapshot())
  })

  ipcMain.handle('orbital:dismiss-error', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    orbitalStatusService.dismissError()
    return z.undefined().parse(undefined)
  })
}

const registerPolicyIpc = (): void => {
  ipcMain.handle('policy:get-state', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return PolicyStateSchema.parse(getPolicyState())
  })

  ipcMain.handle('policy:set-kill-switch', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = killSwitchArgumentsSchema.parse(args)
    return PolicyStateSchema.parse(setKillSwitch(input.enabled))
  })

  ipcMain.handle('policy:respond-to-approval', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [response] = approvalResponseArgumentsSchema.parse(args)
    const result = approvalCoordinator.respond(
      response.requestId,
      response.actionHash,
      response.approved
    )
    if (!result.accepted) {
      throw new Error(`Approval response rejected: ${result.reason}.`)
    }
    return PolicyStateSchema.parse(getPolicyState())
  })

  ipcMain.handle(
    'policy:demo-delete',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<string> => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      const result = await requirePolicyEngine().execute({
        toolId: 'demo',
        actionId: 'delete-files',
        taskId: randomUUID(),
        params: {},
        execute: () => 'Approved. No files were read or modified.'
      })
      return DemoActionResultSchema.parse(result)
    }
  )
}

const registerCodeAgentIpc = (): void => {
  ipcMain.handle('code-agent:get-state', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return CodeAgentStateSchema.parse(await requireCodeAgentTaskService().getState())
  })

  ipcMain.handle(
    'code-agent:choose-source',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<string | null> => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT window is unavailable.')
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose a project folder to copy into the isolated workspace',
        properties: ['openDirectory']
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    }
  )

  ipcMain.handle('code-agent:start', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = codeAgentStartArgumentsSchema.parse(args)
    return CodeAgentTaskSchema.parse(await requireCodeAgentTaskService().start(input))
  })

  ipcMain.handle('code-agent:run-fake', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    if (!isDevFakeCliEnabled(app.isPackaged, process.env['ORBIT_DEV_FAKE_CLI'])) {
      throw new Error('The developer fake CLI is available only through npm run dev.')
    }
    const [mode] = codeAgentFakeModeArgumentsSchema.parse(args)
    return CodeAgentTaskSchema.parse(await requireCodeAgentTaskService().runFake(mode))
  })

  ipcMain.handle('code-agent:cancel', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = codeAgentTaskIdArgumentsSchema.parse(args)
    await requireCodeAgentTaskService().cancel(input.taskId)
  })

  ipcMain.handle(
    'code-agent:prepare-diff-review',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = codeAgentDiffReviewArgumentsSchema.parse(args)
      return CodeAgentDiffReviewSchema.parse(
        await requireCodeAgentTaskService().prepareDiffReview(input.taskId)
      )
    }
  )

  ipcMain.handle(
    'code-agent:mark-diff-page-viewed',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = codeAgentDiffPageViewedArgumentsSchema.parse(args)
      requireCodeAgentTaskService().markDiffReviewPageViewed(input.reviewId, input.pageIndex)
      return z.undefined().parse(undefined)
    }
  )

  ipcMain.handle(
    'code-agent:approve-diff-review',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = codeAgentDiffApprovalArgumentsSchema.parse(args)
      await requireCodeAgentTaskService().approveDiffReview(input.reviewId, input.diffHash)
      return z.undefined().parse(undefined)
    }
  )

  ipcMain.handle(
    'code-agent:cancel-diff-review',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = codeAgentDiffReviewIdArgumentsSchema.parse(args)
      requireCodeAgentTaskService().cancelDiffReview(input.reviewId)
      return z.undefined().parse(undefined)
    }
  )

  ipcMain.handle(
    'code-agent:list-reverts',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      return z
        .array(CodeAgentRevertStatusSchema)
        .parse(await requireCodeAgentTaskService().getRevertStatuses())
    }
  )

  ipcMain.handle('code-agent:revert', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = codeAgentRevertArgumentsSchema.parse(args)
    await requireCodeAgentTaskService().revertTransaction(
      input.transactionId,
      input.currentHashSetHash
    )
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('code-agent:cancel-revert', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = codeAgentRevertCancelArgumentsSchema.parse(args)
    requireCodeAgentTaskService().cancelRevert(input.transactionId)
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('code-agent:kill-all', (event: IpcMainInvokeEvent, ...args: unknown[]): void => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    setKillSwitch(true)
  })

  ipcMain.handle('code-agent:summarize', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = codeAgentTaskIdArgumentsSchema.parse(args)
    return CodeAgentSummarySchema.parse(await requireCodeAgentTaskService().summarize(input.taskId))
  })

  ipcMain.handle(
    'code-agent:delete-saved-output',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = codeAgentTaskIdArgumentsSchema.parse(args)
      await requireCodeAgentTaskService().deleteSavedOutput(input.taskId)
    }
  )

  ipcMain.handle('code-agent:clear-history', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    requireCodeAgentTaskService().clearHistory()
  })
}

const registerGatewayIpc = (): void => {
  ipcMain.handle('gateway:get-dashboard', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    const gateway = requireGatewayService()
    const dashboard = GatewayDashboardSchema.parse(await gateway.getDashboard())
    orbitalStatusService.recordGatewayDashboard(dashboard, gateway.getCompatibleEndpoint())
    return dashboard
  })

  ipcMain.handle('gateway:get-models', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    const models = z.array(GatewayModelSchema).parse(await requireGatewayService().getModels())
    return models
  })

  ipcMain.handle(
    'gateway:get-provider-consents',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      return z
        .array(GatewayProviderConsentStatusSchema)
        .parse(requireGatewayService().getProviderConsents())
    }
  )

  ipcMain.handle(
    'gateway:grant-provider-consent',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = gatewayProviderConsentArgumentsSchema.parse(args)
      return GatewayProviderConsentStatusSchema.parse(
        requireGatewayService().grantProviderConsent(input)
      )
    }
  )

  ipcMain.handle(
    'gateway:revoke-provider-consent',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = gatewayProviderConsentArgumentsSchema.parse(args)
      return GatewayProviderConsentStatusSchema.parse(
        requireGatewayService().revokeProviderConsent(input)
      )
    }
  )

  ipcMain.handle(
    'gateway:get-compatible-endpoint',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      return OpenAICompatibleEndpointViewSchema.nullable().parse(
        requireGatewayService().getCompatibleEndpoint()
      )
    }
  )

  ipcMain.handle(
    'gateway:configure-compatible-endpoint',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = compatibleEndpointArgumentsSchema.parse(args)
      return OpenAICompatibleEndpointViewSchema.parse(
        await requireGatewayService().configureCompatibleEndpoint(input)
      )
    }
  )

  ipcMain.handle(
    'gateway:clear-compatible-endpoint',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      requireGatewayService().clearCompatibleEndpoint()
      return z.undefined().parse(undefined)
    }
  )

  ipcMain.handle('gateway:add-compatible-key', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = addCompatibleGatewayKeyArgumentsSchema.parse(args)
    return GatewayKeySchema.parse(requireGatewayService().addCompatibleKey(input))
  })

  ipcMain.handle(
    'gateway:list-compatible-models',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [{ keyId }] = gatewayKeyIdArgumentsSchema.parse(args)
      return CompatibleProviderModelListSchema.parse(
        await requireGatewayService().listCompatibleModels(keyId)
      )
    }
  )

  ipcMain.handle(
    'gateway:test-compatible-connection',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [{ keyId }] = gatewayKeyIdArgumentsSchema.parse(args)
      const requestId = randomUUID()
      const taskId = randomUUID()
      const active = activeGatewayRequests.register({
        requestId,
        taskId,
        ownerId: event.sender.id,
        conversationId: null
      })
      orbitalStatusService.setProviderAvailability('openai-compatible', true, 'unknown')
      orbitalStatusService.startOperation(taskId, 'thinking')
      let failed = false
      try {
        const result = CompatibleProviderTestResultSchema.parse(
          await requireGatewayService().testCompatibleConnection(keyId, {
            requestId,
            taskId,
            signal: active.controller.signal
          })
        )
        orbitalStatusService.recordProviderResponse('openai-compatible', true)
        return result
      } catch (error) {
        if (
          error instanceof GatewayPipelineError &&
          (error.code === 'network_error' || error.code === 'provider_unavailable')
        ) {
          orbitalStatusService.recordProviderResponse('openai-compatible', false)
        }
        failed = true
        throw error
      } finally {
        orbitalStatusService.finishOperation(taskId, failed)
        activeGatewayRequests.finish(requestId, event.sender.id)
      }
    }
  )

  ipcMain.handle('gateway:add-key', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = addGatewayKeyArgumentsSchema.parse(args)
    return GatewayKeySchema.parse(requireGatewayService().addKey(input))
  })

  ipcMain.handle('gateway:validate-key', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ keyId }] = gatewayKeyIdArgumentsSchema.parse(args)
    const key = await requireGatewayService().validateKey(keyId)
    const availability =
      key.health === 'healthy'
        ? 'reachable'
        : key.health === 'unavailable' || key.health === 'invalid'
          ? 'unreachable'
          : 'unknown'
    if (key.provider === 'openai-compatible') {
      orbitalStatusService.setProviderAvailability(
        key.provider,
        key.status === 'enabled',
        availability
      )
    }
    return GatewayKeySchema.parse(key)
  })

  ipcMain.handle('gateway:rotate-key', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ keyId, secret }] = rotateGatewayKeyArgumentsSchema.parse(args)
    return GatewayKeySchema.parse(requireGatewayService().rotateKey(keyId, secret))
  })

  ipcMain.handle('gateway:revoke-key', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ keyId }] = gatewayKeyIdArgumentsSchema.parse(args)
    requireGatewayService().revokeKey(keyId)
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('gateway:set-key-enabled', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ keyId, enabled }] = gatewayKeyEnabledArgumentsSchema.parse(args)
    return GatewayKeySchema.parse(requireGatewayService().setKeyEnabled(keyId, enabled))
  })

  ipcMain.handle('gateway:set-monthly-budget', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ keyId, monthlyBudgetNanoUsd }] = gatewayBudgetArgumentsSchema.parse(args)
    return GatewayKeySchema.parse(
      requireGatewayService().setMonthlyBudget(keyId, monthlyBudgetNanoUsd)
    )
  })

  ipcMain.handle(
    'gateway:chat',
    async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<void> => {
      requireTrustedMainWindow(event)
      const [request] = gatewayChatArgumentsSchema.parse(args)
      const active = activeGatewayRequests.register({
        requestId: request.requestId,
        taskId: request.taskId,
        ownerId: event.sender.id,
        conversationId: null
      })
      if (request.provider === 'openai-compatible') {
        orbitalStatusService.setProviderAvailability(request.provider, true, 'unknown')
      }
      orbitalStatusService.startOperation(request.requestId, 'thinking')
      let terminalSent = false
      let operationFailed = false
      try {
        await requireGatewayService().streamChat(
          request,
          (streamEvent) => {
            const validatedEvent = GatewayStreamEventSchema.parse(streamEvent)
            trackGatewayStatusEvent(request.provider, validatedEvent)
            if (validatedEvent.type === 'done' || validatedEvent.type === 'error') {
              terminalSent = true
            }
            if (validatedEvent.type === 'error') operationFailed = true
            if (!event.sender.isDestroyed()) {
              event.sender.send('gateway:chat:event', validatedEvent)
            }
          },
          { allowTools: false, signal: active.controller.signal }
        )
      } catch (error) {
        operationFailed = true
        throw error
      } finally {
        const result = activeGatewayRequests.finish(request.requestId, event.sender.id)
        if (result === 'cancelled' && !terminalSent && !event.sender.isDestroyed()) {
          event.sender.send(
            'gateway:chat:event',
            GatewayStreamEventSchema.parse({
              requestId: request.requestId,
              type: 'error',
              code: 'cancelled',
              message: 'Generation was stopped.'
            })
          )
        }
        orbitalStatusService.finishOperation(request.requestId, operationFailed)
      }
      z.undefined().parse(undefined)
    }
  )
}

const registerConversationIpc = (): void => {
  ipcMain.handle('conversations:list', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ includeArchived }] = conversationListArgumentsSchema.parse(args)
    return z
      .array(ConversationSummarySchema)
      .parse(requireStore().listConversations(includeArchived))
  })

  ipcMain.handle('conversations:search', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ query }] = conversationSearchArgumentsSchema.parse(args)
    return z.array(ConversationSummarySchema).parse(requireStore().searchConversations(query))
  })

  ipcMain.handle('conversations:list-branches', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ conversationId }] = conversationIdArgumentsSchema.parse(args)
    return z
      .array(ConversationBranchSchema)
      .parse(requireStore().listConversationBranches(conversationId))
  })

  ipcMain.handle('conversations:create', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return ConversationSummarySchema.parse(requireStore().createConversation(randomUUID()))
  })

  ipcMain.handle('conversations:rename', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = conversationRenameArgumentsSchema.parse(args)
    return ConversationSummarySchema.parse(
      requireStore().renameConversation(input.conversationId, input.title)
    )
  })

  ipcMain.handle('conversations:load-messages', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ conversationId, beforeMessageId, limit }] =
      conversationMessagesArgumentsSchema.parse(args)
    return z
      .array(ConversationMessageSchema)
      .parse(requireStore().listConversationMessages(conversationId, beforeMessageId, limit))
  })

  ipcMain.handle('conversations:archive', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = conversationIdArgumentsSchema.parse(args)
    await requirePolicyEngine().execute({
      toolId: 'conversations',
      actionId: 'archive',
      taskId: randomUUID(),
      params: input,
      execute: (params) => {
        const { conversationId } = ConversationIdSchema.parse(params)
        cancelConversationRequests(conversationId)
        requireStore().archiveConversation(conversationId)
      },
      undo: (params) => {
        const { conversationId } = ConversationIdSchema.parse(params)
        requireStore().restoreConversation(conversationId)
      }
    })
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('conversations:restore', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = conversationIdArgumentsSchema.parse(args)
    await requirePolicyEngine().execute({
      toolId: 'conversations',
      actionId: 'restore',
      taskId: randomUUID(),
      params: input,
      execute: (params) => {
        const { conversationId } = ConversationIdSchema.parse(params)
        requireStore().restoreConversation(conversationId)
      },
      undo: (params) => {
        const { conversationId } = ConversationIdSchema.parse(params)
        requireStore().archiveConversation(conversationId)
      }
    })
    return z.undefined().parse(undefined)
  })

  ipcMain.handle(
    'conversations:set-pinned',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [input] = conversationPinnedArgumentsSchema.parse(args)
      await requirePolicyEngine().execute({
        toolId: 'conversations',
        actionId: 'set-pinned',
        taskId: randomUUID(),
        params: input,
        execute: (params) => {
          const { conversationId, pinned } = ConversationPinnedSchema.parse(params)
          requireStore().setConversationPinned(conversationId, pinned)
        },
        undo: (params) => {
          const { conversationId, pinned } = ConversationPinnedSchema.parse(params)
          requireStore().setConversationPinned(conversationId, !pinned)
        }
      })
      const updated = requireStore().getConversation(input.conversationId)
      if (!updated) throw new Error('The updated conversation could not be loaded.')
      return ConversationSummarySchema.parse(updated)
    }
  )

  ipcMain.handle('conversations:delete', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = conversationIdArgumentsSchema.parse(args)
    await requirePolicyEngine().execute({
      toolId: 'conversations',
      actionId: 'delete',
      taskId: randomUUID(),
      params: input,
      approvalDetails: 'Permanently delete this conversation and all of its saved messages.',
      execute: (params) => {
        const { conversationId } = ConversationIdSchema.parse(params)
        cancelConversationRequests(conversationId)
        requireStore().deleteConversation(conversationId)
      }
    })
    return z.undefined().parse(undefined)
  })

  ipcMain.handle(
    'conversations:clear-all',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      const conversationIds = requireStore()
        .listConversations(true)
        .map((conversation) => conversation.id)
        .sort()
      if (conversationIds.length === 0) return z.undefined().parse(undefined)
      const params = ConversationClearParamsSchema.parse({ conversationIds })
      await requirePolicyEngine().execute({
        toolId: 'conversations',
        actionId: 'clear',
        taskId: randomUUID(),
        params,
        approvalDetails: `Permanently delete all ${conversationIds.length} conversations and their saved messages.`,
        execute: (rawParams) => {
          const { conversationIds: approvedIds } = ConversationClearParamsSchema.parse(rawParams)
          const currentIds = requireStore()
            .listConversations(true)
            .map((conversation) => conversation.id)
            .sort()
          if (
            approvedIds.length !== currentIds.length ||
            approvedIds.some((id, index) => id !== currentIds[index])
          ) {
            throw new Error('Chat history changed during approval. Review the clear request again.')
          }
          for (const id of approvedIds) cancelConversationRequests(id)
          requireStore().clearConversations(approvedIds)
        }
      })
      return z.undefined().parse(undefined)
    }
  )
}

const registerExternalLinkIpc = (): void => {
  ipcMain.handle('links:open-external', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [request] = args
    const input = ExternalLinkRequestSchema.parse(request)
    const parent = mainWindow
    if (!parent || parent.isDestroyed()) {
      throw new Error('The ORBIT window is unavailable for link confirmation.')
    }

    const result = await confirmAndOpenExternalLink(
      input,
      async (target) => {
        const confirmation = await dialog.showMessageBox(parent, {
          type: 'warning',
          title: 'Open external link?',
          message: 'A conversation contains a link that will leave ORBIT.',
          detail: getExternalLinkConfirmationDetails(target),
          buttons: [target.protocol === 'http:' ? 'Open insecure link' : 'Open link', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        })
        return confirmation.response === 0
      },
      async (href) => {
        await shell.openExternal(href)
      }
    )
    return ExternalLinkResultSchema.parse(result)
  })
}

const registerChatIpc = (): void => {
  ipcMain.handle('chat:cancel', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ requestId }] = chatCancelArgumentsSchema.parse(args)
    const result = activeGatewayRequests.cancel(requestId, event.sender.id)
    if (result.cancelled && result.taskId) approvalCoordinator.cancelTask(result.taskId)
    return ChatCancelResultSchema.parse({ cancelled: result.cancelled })
  })

  ipcMain.handle('chat:send', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [request] = conversationChatArgumentsSchema.parse(args)
    const active = activeGatewayRequests.register({
      requestId: request.requestId,
      taskId: request.taskId,
      ownerId: event.sender.id,
      conversationId: request.conversationId
    })
    orbitalStatusService.setProviderAvailability(request.provider, true, 'unknown')
    orbitalStatusService.startOperation(request.requestId, 'thinking')
    let terminalSent = false
    let operationFailed = false
    const emit = (rawEvent: ConversationStreamEvent): void => {
      const streamEvent = ConversationStreamEventSchema.parse(rawEvent)
      if (
        streamEvent.type === 'done' ||
        streamEvent.type === 'error' ||
        streamEvent.type === 'stopped'
      ) {
        terminalSent = true
      }
      if (streamEvent.type === 'error') {
        operationFailed = true
        if (streamEvent.code === 'network_error' || streamEvent.code === 'provider_unavailable') {
          orbitalStatusService.recordProviderResponse(request.provider, false)
        }
      } else if (streamEvent.type === 'done') {
        orbitalStatusService.recordProviderResponse(request.provider, true)
      } else if (streamEvent.type === 'tool-status') {
        trackGatewayStatusEvent(request.provider, streamEvent)
      }
      if (!event.sender.isDestroyed()) event.sender.send('chat:event', streamEvent)
    }
    try {
      await requireConversationChatService().sendMessage(
        request,
        'typed',
        active.controller,
        () => activeGatewayRequests.finish(request.requestId, event.sender.id),
        emit
      )
    } catch (error) {
      operationFailed = true
      const finish = activeGatewayRequests.finish(request.requestId, event.sender.id)
      if (!terminalSent) {
        if (finish === 'cancelled') {
          emit({ requestId: request.requestId, type: 'stopped' })
        } else {
          emit({
            requestId: request.requestId,
            type: 'error',
            code: 'chat_error',
            message:
              error instanceof Error
                ? error.message.slice(0, 256)
                : 'ORBIT could not complete the request.'
          })
        }
      }
    } finally {
      if (!terminalSent) {
        const finish = activeGatewayRequests.finish(request.requestId, event.sender.id)
        if (finish === 'cancelled') {
          emit({ requestId: request.requestId, type: 'stopped' })
        } else {
          emit({
            requestId: request.requestId,
            type: 'error',
            code: 'chat_error',
            message: 'The chat request ended without a final status.'
          })
        }
      }
      orbitalStatusService.finishOperation(request.requestId, operationFailed)
      z.undefined().parse(undefined)
    }
  })
}

const registerBrainIpc = (): void => {
  ipcMain.handle('brain:route', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = z.tuple([BrainRouteInputSchema]).parse(args)
    return BrainRouteResultSchema.parse(await requireBrainService().route(input))
  })

  ipcMain.handle('brain:chat', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [input] = z.tuple([BrainRouteInputSchema]).parse(args)
    orbitalStatusService.startOperation(input.requestId, 'thinking')
    let failed = false
    try {
      await requireBrainService().chat(input, (progress: BrainProgressEvent) => {
        const validatedProgress = BrainProgressEventSchema.parse(progress)
        if (validatedProgress.type === 'chat-error') failed = true
        if (!event.sender.isDestroyed()) {
          event.sender.send('brain:progress', validatedProgress)
        }
      })
      return z.undefined().parse(undefined)
    } catch (error) {
      failed = true
      throw error
    } finally {
      orbitalStatusService.finishOperation(input.requestId, failed)
    }
  })

  ipcMain.handle('brain:run-plan', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ planId }] = z.tuple([BrainRunInputSchema]).parse(args)
    orbitalStatusService.startOperation(planId, 'thinking')
    let failed = false
    try {
      await requireBrainService().runPlan(planId, (progress: BrainProgressEvent) => {
        const validatedProgress = BrainProgressEventSchema.parse(progress)
        if (validatedProgress.type === 'step-started') {
          orbitalStatusService.setOperationActivity(planId, 'acting')
        } else if (validatedProgress.type === 'step-succeeded') {
          orbitalStatusService.setOperationActivity(planId, 'thinking')
        } else if (validatedProgress.type === 'run-failed') {
          failed = true
        }
        if (!event.sender.isDestroyed()) {
          event.sender.send('brain:progress', validatedProgress)
        }
      })
      return z.undefined().parse(undefined)
    } catch (error) {
      failed = true
      throw error
    } finally {
      orbitalStatusService.finishOperation(planId, failed)
    }
  })

  ipcMain.handle('brain:cancel-plan', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ planId }] = z.tuple([BrainRunInputSchema]).parse(args)
    requireBrainService().cancelPlan(planId)
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('brain:list-memories', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return z.array(BrainMemoryEntrySchema).parse(requireBrainService().listMemories())
  })

  ipcMain.handle('brain:delete-memory', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ memoryId }] = z.tuple([BrainMemoryIdSchema]).parse(args)
    requireBrainService().deleteMemory(memoryId)
    return z.undefined().parse(undefined)
  })

  ipcMain.handle('brain:save-long-term', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ memoryId }] = z.tuple([BrainMemoryIdSchema]).parse(args)
    return BrainMemoryEntrySchema.parse(await requireBrainService().saveLongTerm(memoryId))
  })
}

const registerVoiceIpc = (): void => {
  ipcMain.handle('voice:get-state', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return VoiceStateSchema.parse(requireVoiceCaptureManager().getState())
  })

  ipcMain.handle('voice:list-devices', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return VoiceDeviceListSchema.parse(await requireVoiceCaptureManager().listDevices())
  })

  ipcMain.handle('voice:set-muted', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [muted] = voiceMutedArgumentsSchema.parse(args)
    return VoiceStateSchema.parse(await requireVoiceCaptureManager().setMuted(muted))
  })

  ipcMain.handle('voice:stop-interaction', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    requireBrainService().cancelVoiceInteractions()
  })

  ipcMain.handle('voice:stop-everything', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    setKillSwitch(true)
    return z.undefined().parse(undefined)
  })
}

const registerToolsIpc = (): void => {
  ipcMain.handle('tools:list-approved-folders', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return z.array(ApprovedFolderSchema).parse(requireApprovedFolderAccess().list())
  })

  ipcMain.handle(
    'tools:add-approved-folder',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('ORBIT’s window is unavailable.')
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose a folder ORBIT may read',
        properties: ['openDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return ApprovedFolderSchema.parse(requireApprovedFolderAccess().add(result.filePaths[0]))
    }
  )

  ipcMain.handle(
    'tools:remove-approved-folder',
    (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      const [{ folderId }] = approvedFolderIdArgumentsSchema.parse(args)
      requireApprovedFolderAccess().remove(folderId)
      return z.undefined().parse(undefined)
    }
  )

  ipcMain.handle('tools:list-jobs', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return z.array(ToolJobSchema).parse(requireToolPluginLoader().listJobs())
  })

  ipcMain.handle('tools:cancel-job', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ jobId }] = toolJobIdArgumentsSchema.parse(args)
    return ToolJobSchema.parse(requireToolPluginLoader().cancelJob(jobId))
  })

  ipcMain.handle('tools:list-reminders', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return z.array(ReminderSchema).parse(requireReminderService().list())
  })

  ipcMain.handle('tools:cancel-reminder', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ reminderId }] = reminderIdArgumentsSchema.parse(args)
    return ReminderSchema.parse(requireReminderService().cancel(reminderId))
  })
}

const registerSystemIpc = (): void => {
  ipcMain.handle(
    'system:run-diagnostics',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      return SystemDiagnosticsSchema.parse(await requireSystemAdapter().runDiagnostics())
    }
  )

  ipcMain.handle(
    'system:get-clipboard-history',
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      requireTrustedMainWindow(event)
      noArgumentsSchema.parse(args)
      const result = await requireToolPluginLoader().call(
        randomUUID(),
        'system__clipboard_history',
        {}
      )
      return ClipboardHistoryResultSchema.parse(result)
    }
  )

  ipcMain.handle('system:get-screenshot', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ id }] = z.tuple([ScreenshotIdSchema]).parse(args)
    const dataUrl = requireSystemAdapter().getScreenshotDataUrl(id)
    const result = ScreenshotDataSchema.nullable().parse(dataUrl === null ? null : { id, dataUrl })
    return result?.dataUrl ?? null
  })

  ipcMain.handle('timeline:get', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    noArgumentsSchema.parse(args)
    return TimelineDataSchema.parse(requireTimelineService().getTimeline())
  })

  ipcMain.handle('timeline:undo', async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    requireTrustedMainWindow(event)
    const [{ id }] = timelineUndoArgumentsSchema.parse(args)
    await requireTimelineService().undo(id)
    return z.undefined().parse(undefined)
  })
}

const showMainWindow = (): void => {
  if (!mainWindow) {
    if (app.isReady()) createWindow()
    return
  }

  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

const updateTrayMenu = (): void => {
  const menuItems: MenuItemConstructorOptions[] = [
    { label: 'Open ORBIT', click: showMainWindow },
    {
      label: 'Pause listening',
      type: 'checkbox',
      checked: voiceCaptureManager?.getState().muted ?? true,
      click: (): void => {
        void requireVoiceCaptureManager()
          .setMuted(!voiceCaptureManager?.getState().muted)
          .catch((error: unknown) => reportSafetyError('ORBIT microphone error', error))
      }
    },
    {
      label: 'Kill switch',
      type: 'checkbox',
      checked: killSwitch.isEnabled,
      click: (): void => {
        if (killSwitch.isEnabled) {
          showMainWindow()
          updateTrayMenu()
          return
        }
        try {
          setKillSwitch(true)
        } catch (error: unknown) {
          reportSafetyError('ORBIT kill switch error', error)
        }
      }
    },
    { label: 'Settings', click: showMainWindow },
    { type: 'separator' }
  ]

  if (process.platform === 'win32') {
    menuItems.push({
      label: 'Start with Windows',
      type: 'checkbox',
      checked: requireStore().getSettings().startWithWindows,
      click: (menuItem): void => {
        void saveSettings({
          ...requireStore().getSettings(),
          startWithWindows: menuItem.checked
        }).catch((error: unknown) => reportSafetyError('ORBIT settings error', error))
      }
    })
  }

  menuItems.push({
    label: 'Quit',
    click: (): void => {
      isQuitting = true
      app.quit()
    }
  })

  tray?.setContextMenu(Menu.buildFromTemplate(menuItems))
}

const createTray = (): void => {
  tray = new Tray(icon)
  tray.setToolTip('ORBIT')
  tray.on('double-click', showMainWindow)
  updateTrayMenu()
}

const registerGlobalHotkeys = (
  settings: Pick<Settings, 'killSwitchHotkey' | 'muteHotkey'>
): void => {
  const previous = registeredHotkeys
  if (
    previous?.killSwitchHotkey === settings.killSwitchHotkey &&
    previous.muteHotkey === settings.muteHotkey
  ) {
    return
  }

  if (previous) {
    globalShortcut.unregister(previous.killSwitchHotkey)
    globalShortcut.unregister(previous.muteHotkey)
  }

  const registered: string[] = []
  const registerPair = (hotkeys: Pick<Settings, 'killSwitchHotkey' | 'muteHotkey'>): void => {
    const killSwitchRegistered = globalShortcut.register(hotkeys.killSwitchHotkey, () => {
      try {
        setKillSwitch(true)
      } catch (error: unknown) {
        reportSafetyError('ORBIT kill switch error', error)
      }
    })
    if (!killSwitchRegistered) throw new Error('The kill-switch hotkey is already in use.')
    registered.push(hotkeys.killSwitchHotkey)

    const muteRegistered = globalShortcut.register(hotkeys.muteHotkey, () => {
      const currentManager = voiceCaptureManager
      if (!currentManager) return
      void currentManager
        .setMuted(!currentManager.getState().muted)
        .catch((error: unknown) => reportSafetyError('ORBIT microphone error', error))
    })
    if (!muteRegistered) throw new Error('The microphone mute hotkey is already in use.')
    registered.push(hotkeys.muteHotkey)
  }

  try {
    registerPair(settings)
    registeredHotkeys = { ...settings }
  } catch (registrationError) {
    for (const accelerator of registered) globalShortcut.unregister(accelerator)
    registeredHotkeys = null
    if (previous) {
      try {
        registerPair(previous)
        registeredHotkeys = previous
      } catch (rollbackError) {
        for (const accelerator of registered) globalShortcut.unregister(accelerator)
        registeredHotkeys = null
        throw new AggregateError(
          [registrationError, rollbackError],
          'Hotkey registration failed and the previous hotkeys could not be restored.',
          { cause: rollbackError }
        )
      }
    }
    throw registrationError
  }
}

function createWindow(): void {
  const window = new BrowserWindow({
    title: 'ORBIT',
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow = window
  window.on('show', handleOrbitalWindowShown)
  window.on('hide', syncOrbitalHeartbeatVisibility)
  window.on('minimize', syncOrbitalHeartbeatVisibility)
  window.on('restore', syncOrbitalHeartbeatVisibility)
  const rendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  trustedAppUrl = rendererUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href

  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error(`Failed to load preload script at ${preloadPath}:`, error)
  })

  window.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) {
      brainService?.cancelAllPlans()
      approvalCoordinator.cancelPending()
    }
  })

  window.on('ready-to-show', () => {
    window.show()
  })

  window.on('close', (event) => {
    brainService?.cancelAllPlans()
    approvalCoordinator.cancelPending()
    if (!isQuitting) {
      event.preventDefault()
      window.hide()
    }
  })

  window.on('closed', () => {
    brainService?.cancelAllPlans()
    approvalCoordinator.cancelPending()
    if (mainWindow === window) {
      mainWindow = null
      trustedAppUrl = null
    }
  })

  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // HMR for renderer based on electron-vite cli.
  if (rendererUrl) {
    window.loadURL(rendererUrl)
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.setName('ORBIT')
const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)

  app
    .whenReady()
    .then(async () => {
      electronApp.setAppUserModelId('com.mukesh.orbit')

      app.on('browser-window-created', (_, window) => {
        optimizer.watchWindowShortcuts(window)
      })

      initializeLocalStore()
      initializeVoiceCaptureManager()
      await initializeCodeAgentProcessRunner()
      initializeTools()
      initializePolicyEngine()
      requireToolPluginLoader().resumePendingJobs()
      initializeReminderService()
      initializeGatewayService()
      initializeBrainService()
      await initializeCodeAgentTaskService()
      registerStorageIpc()
      registerOrbitalIpc()
      registerPolicyIpc()
      registerCodeAgentIpc()
      registerGatewayIpc()
      registerConversationIpc()
      registerExternalLinkIpc()
      registerChatIpc()
      registerBrainIpc()
      registerVoiceIpc()
      registerToolsIpc()
      registerSystemIpc()
      unsubscribeOrbitalStatus = orbitalStatusService.subscribe(broadcastOrbitalStatus)
      createTray()
      try {
        registerGlobalHotkeys(requireStore().getSettings())
      } catch (error: unknown) {
        reportSafetyError('ORBIT hotkeys unavailable', error)
      }
      createWindow()
      app.on('activate', showMainWindow)
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('ORBIT failed to initialize', message)
      app.quit()
    })
}

app.on('window-all-closed', () => {
  // Keep the process alive while the app is in the system tray.
})

const handleBeforeQuitShutdown = createBeforeQuitShutdownHandler({
  getDisposers: () => [
    ...(codeAgentTaskService ? [() => codeAgentTaskService!.dispose()] : []),
    ...(codeAgentProcessRunner ? [() => codeAgentProcessRunner!.dispose()] : []),
    ...(voiceCaptureManager ? [() => voiceCaptureManager!.dispose()] : [])
  ],
  onComplete: ({ timedOut, errors }) => {
    codeAgentTaskService = null
    codeAgentProcessRunner = null
    voiceCaptureManager = null
    if (timedOut) {
      reportSafetyError(
        'ORBIT shutdown cleanup timed out',
        new Error('Shutdown exceeded 15 seconds.')
      )
    }
    for (const error of errors) reportSafetyError('ORBIT shutdown cleanup failed', error)
    isQuitting = true
    app.quit()
  }
})

app.on('before-quit', (event) => {
  approvalCoordinator.cancelPending()
  if (handleBeforeQuitShutdown(event)) return
  brainService?.cancelAllPlans()
  brainService = null
  unsubscribeOrbitalStatus?.()
  unsubscribeOrbitalStatus = null
  orbitalStatusService.dispose()
  approvalCoordinator.cancelPending()
  isQuitting = true
  globalShortcut.unregisterAll()
  reminderService?.stop()
  reminderService = null
  localStore?.close()
  localStore = null
})
