import { randomUUID } from 'node:crypto'
import { app, shell, BrowserWindow, ipcMain, Menu, Tray, dialog, globalShortcut } from 'electron'
import type { IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'node:url'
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
import { AuditVerificationSchema, SettingsSchema, type Settings } from '../shared/settings'
import { ApprovalCoordinator } from './policy/approval-coordinator'
import { KillSwitch } from './policy/kill-switch'
import { PolicyEngine } from './policy/policy-engine'
import { ToolManifestRegistry } from './policy/tool-manifest'
import { isTrustedMainFrame } from './policy/trusted-sender'
import { InMemoryUndoJournal } from './policy/undo-journal'
import { LocalStore } from './store/database'
import type { AuditPayload } from './store/database'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let localStore: LocalStore | null = null
let policyEngine: PolicyEngine | null = null
let trustedAppUrl: string | null = null
let isQuitting = false
let isListeningPaused = false

const noArgumentsSchema = z.tuple([])
const settingsArgumentsSchema = z.tuple([SettingsSchema])
const killSwitchArgumentsSchema = z.tuple([KillSwitchUpdateSchema])
const approvalResponseArgumentsSchema = z.tuple([ApprovalResponseSchema])
const killSwitch = new KillSwitch()
const approvalCoordinator = new ApprovalCoordinator(randomUUID)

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

approvalCoordinator.subscribe(broadcastPolicyState)

const requireStore = (): LocalStore => {
  if (!localStore) throw new Error('Local storage is not initialized.')
  return localStore
}

const requirePolicyEngine = (): PolicyEngine => {
  if (!policyEngine) throw new Error('The policy engine is not initialized.')
  return policyEngine
}

const requireTrustedMainWindow = (event: IpcMainInvokeEvent): void => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !trustedAppUrl ||
    !isTrustedMainFrame(event, mainWindow.webContents, trustedAppUrl)
  ) {
    throw new Error("This request must come from Maya's trusted main window.")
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
  localStore = new LocalStore(join(app.getPath('userData'), 'maya.sqlite'))
  const startWithWindows = process.platform === 'win32' && app.getLoginItemSettings().openAtLogin
  const settings = requireStore().initializeSettings({ startWithWindows })
  applyStartWithWindows(settings.startWithWindows)
}

const initializePolicyEngine = (): void => {
  const manifests = new ToolManifestRegistry()
  manifests.register({
    id: 'demo',
    actions: [
      {
        id: 'delete-files',
        name: 'Delete files (demo)',
        description: 'Demonstration only. Maya will not read or modify any files.',
        tier: 3,
        inputSchema: z.object({}).strict()
      }
    ]
  })
  manifests.seal()

  policyEngine = new PolicyEngine({
    manifests,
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
    undoJournal: new InMemoryUndoJournal(),
    killSwitch,
    createId: randomUUID
  })
}

const setKillSwitch = (enabled: boolean): PolicyState => {
  if (killSwitch.isEnabled === enabled) return getPolicyState()

  if (enabled) {
    killSwitch.engage()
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

const saveSettings = (settings: Settings): Settings => {
  const store = requireStore()
  const current = store.getSettings()
  const launchSettingChanged = current.startWithWindows !== settings.startWithWindows

  if (launchSettingChanged) applyStartWithWindows(settings.startWithWindows)

  let savedSettings: Settings
  try {
    savedSettings = store.saveSettings(settings)
  } catch (error) {
    if (launchSettingChanged) {
      try {
        applyStartWithWindows(current.startWithWindows)
      } catch (rollbackError) {
        throw new AggregateError(
          [error],
          'Saving settings failed and the Windows startup setting could not be restored.',
          { cause: rollbackError }
        )
      }
    }

    throw error
  }

  if (launchSettingChanged) updateTrayMenu()
  return SettingsSchema.parse(savedSettings)
}

const registerStorageIpc = (): void => {
  ipcMain.handle('settings:get', (_event: IpcMainInvokeEvent, ...args: unknown[]): Settings => {
    noArgumentsSchema.parse(args)
    return SettingsSchema.parse(requireStore().getSettings())
  })

  ipcMain.handle('settings:save', (_event: IpcMainInvokeEvent, ...args: unknown[]): Settings => {
    const [input] = settingsArgumentsSchema.parse(args)
    return saveSettings(SettingsSchema.parse(input))
  })

  ipcMain.handle('audit:verify', (_event: IpcMainInvokeEvent, ...args: unknown[]) => {
    noArgumentsSchema.parse(args)
    return AuditVerificationSchema.parse(requireStore().verifyAuditLog())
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
    { label: 'Open Maya', click: showMainWindow },
    {
      label: 'Pause listening',
      type: 'checkbox',
      checked: isListeningPaused,
      click: (): void => {
        isListeningPaused = !isListeningPaused
        updateTrayMenu()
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
          reportSafetyError('Maya kill switch error', error)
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
        saveSettings({
          ...requireStore().getSettings(),
          startWithWindows: menuItem.checked
        })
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
  tray.setToolTip('Maya')
  tray.on('double-click', showMainWindow)
  updateTrayMenu()
}

const registerKillSwitchHotkey = (): void => {
  const registered = globalShortcut.register('Alt+M', () => {
    try {
      setKillSwitch(true)
    } catch (error: unknown) {
      reportSafetyError('Maya kill switch error', error)
    }
  })

  if (!registered) {
    const message = 'Could not register the Alt+M kill-switch hotkey. Use the tray or Settings.'
    console.error(message)
    dialog.showErrorBox('Kill switch hotkey unavailable', message)
  }
}

function createWindow(): void {
  const window = new BrowserWindow({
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
  const rendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  trustedAppUrl = rendererUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href

  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error(`Failed to load preload script at ${preloadPath}:`, error)
  })

  window.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) approvalCoordinator.cancelPending()
  })

  window.on('ready-to-show', () => {
    window.show()
  })

  window.on('close', (event) => {
    approvalCoordinator.cancelPending()
    if (!isQuitting) {
      event.preventDefault()
      window.hide()
    }
  })

  window.on('closed', () => {
    approvalCoordinator.cancelPending()
    if (mainWindow === window) {
      mainWindow = null
      trustedAppUrl = null
    }
  })

  window.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer based on electron-vite cli.
  if (rendererUrl) {
    window.loadURL(rendererUrl)
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)

  app
    .whenReady()
    .then(() => {
      electronApp.setAppUserModelId('com.electron')

      app.on('browser-window-created', (_, window) => {
        optimizer.watchWindowShortcuts(window)
      })

      initializeLocalStore()
      initializePolicyEngine()
      registerStorageIpc()
      registerPolicyIpc()
      createTray()
      registerKillSwitchHotkey()
      createWindow()
      app.on('activate', showMainWindow)
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('Maya failed to initialize', message)
      app.quit()
    })
}

app.on('window-all-closed', () => {
  // Keep the process alive while the app is in the system tray.
})

app.on('before-quit', () => {
  approvalCoordinator.cancelPending()
  isQuitting = true
  globalShortcut.unregisterAll()
  localStore?.close()
  localStore = null
})
