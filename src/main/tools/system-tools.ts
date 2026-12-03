import {
  ClipboardHistoryResultSchema,
  SystemBrightnessInputSchema,
  SystemCloseAppInputSchema,
  SystemCloseResultSchema,
  SystemDarkModeInputSchema,
  SystemDarkModeResultSchema,
  SystemEmptyInputSchema,
  SystemFocusAppInputSchema,
  SystemFocusAppResultSchema,
  SystemOpenAppInputSchema,
  SystemOpenAppResultSchema,
  SystemScreenshotSchema,
  SystemVolumeInputSchema,
  SystemLevelResultSchema
} from '../../shared/system'
import type { ToolManifest } from '../policy/tool-manifest'
import type { BuiltinTools, ToolActionHandler } from './builtins'
import type { SystemAdapter } from '../system/system-adapter'

export function createSystemTools(adapter: SystemAdapter): BuiltinTools {
  const handlers = new Map<string, ToolActionHandler>()
  const register = (handler: ToolActionHandler): void => {
    handlers.set(`system.${handler.manifest.id}`, handler)
  }

  const manifest: ToolManifest = {
    id: 'system',
    actions: [
      {
        id: 'open-app',
        name: 'Open an app',
        description:
          'Launch an allowlisted Windows app. Orbit can undo this by gracefully closing the launched process.',
        tier: 1,
        permission: 'system.control',
        inputSchema: SystemOpenAppInputSchema,
        outputSchema: SystemOpenAppResultSchema
      },
      {
        id: 'focus-app',
        name: 'Focus an app',
        description:
          'Bring an allowlisted open app to the foreground; the previous focus can be restored.',
        tier: 1,
        permission: 'system.control',
        inputSchema: SystemFocusAppInputSchema,
        outputSchema: SystemFocusAppResultSchema
      },
      {
        id: 'close-app',
        name: 'Close an app',
        description:
          'Gracefully ask an allowlisted app to close. This may lose unsaved work and requires approval.',
        tier: 2,
        permission: 'system.close',
        inputSchema: SystemCloseAppInputSchema,
        outputSchema: SystemCloseResultSchema
      },
      {
        id: 'close-all-apps',
        name: 'Close all eligible apps',
        description:
          'Gracefully ask visible user apps to close, excluding Orbit and protected Windows shell processes. Requires explicit approval.',
        tier: 3,
        permission: 'system.close',
        inputSchema: SystemEmptyInputSchema,
        outputSchema: SystemCloseResultSchema
      },
      {
        id: 'set-volume',
        name: 'Set system volume',
        description:
          'Set the Windows master volume from 0 to 100 percent; the previous value can be restored.',
        tier: 1,
        permission: 'system.control',
        inputSchema: SystemVolumeInputSchema,
        outputSchema: SystemLevelResultSchema
      },
      {
        id: 'set-brightness',
        name: 'Set display brightness',
        description:
          'Set supported Windows display brightness from 0 to 100 percent; the previous value can be restored.',
        tier: 1,
        permission: 'system.control',
        inputSchema: SystemBrightnessInputSchema,
        outputSchema: SystemLevelResultSchema
      },
      {
        id: 'set-dark-mode',
        name: 'Set Windows dark mode',
        description:
          'Change the Windows theme and restore both prior personalization values from Timeline.',
        tier: 1,
        permission: 'system.configuration',
        inputSchema: SystemDarkModeInputSchema,
        outputSchema: SystemDarkModeResultSchema
      },
      {
        id: 'clipboard-history',
        name: 'Read Windows clipboard history',
        description:
          'Read available text items from Windows clipboard history. History may be unavailable unless Windows allows access.',
        tier: 2,
        permission: 'system.observe',
        localOnly: true,
        audit: false,
        persist: false,
        inputSchema: SystemEmptyInputSchema,
        outputSchema: ClipboardHistoryResultSchema
      },
      {
        id: 'screenshot',
        name: 'Capture the primary display',
        description:
          'Capture a screenshot of the primary display. The image stays local in Orbit and can be viewed from Timeline.',
        tier: 2,
        permission: 'system.observe',
        inputSchema: SystemEmptyInputSchema,
        outputSchema: SystemScreenshotSchema
      }
    ]
  }

  register({
    manifest: manifest.actions[0],
    handler: async (params, signal) => {
      const { app } = SystemOpenAppInputSchema.parse(params)
      return SystemOpenAppResultSchema.parse({ app, ...(await adapter.openApp(app, signal)) })
    },
    undo: async (params, result) => {
      const { app } = SystemOpenAppInputSchema.parse(params)
      const { pid, executablePath, processStartTime } = SystemOpenAppResultSchema.parse(result)
      await adapter.closeAppInstance(app, pid, { executablePath, processStartTime })
    }
  })

  register({
    manifest: manifest.actions[1],
    handler: async (params, signal) => {
      const { app } = SystemFocusAppInputSchema.parse(params)
      return SystemFocusAppResultSchema.parse({ app, ...(await adapter.focusApp(app, signal)) })
    },
    undo: async (_params, result) => {
      const { previousWindow } = SystemFocusAppResultSchema.parse(result)
      await adapter.restoreFocus(previousWindow)
    }
  })

  register({
    manifest: manifest.actions[2],
    handler: async (params, signal) => {
      const { app } = SystemCloseAppInputSchema.parse(params)
      return SystemCloseResultSchema.parse(await adapter.closeApp(app, signal))
    }
  })

  register({
    manifest: manifest.actions[3],
    handler: async (params, signal) => {
      SystemEmptyInputSchema.parse(params)
      return SystemCloseResultSchema.parse(await adapter.closeAllApps(signal))
    }
  })

  register({
    manifest: manifest.actions[4],
    handler: async (params, signal) => {
      const { percent } = SystemVolumeInputSchema.parse(params)
      const previousPercent = await adapter.setVolume(percent, signal)
      return SystemLevelResultSchema.parse({ previousPercent, percent })
    },
    undo: async (_params, result) => {
      const { previousPercent } = SystemLevelResultSchema.parse(result)
      await adapter.setVolume(previousPercent)
    }
  })

  register({
    manifest: manifest.actions[5],
    handler: async (params, signal) => {
      const { percent } = SystemBrightnessInputSchema.parse(params)
      const previousPercent = await adapter.setBrightness(percent, signal)
      return SystemLevelResultSchema.parse({ previousPercent, percent })
    },
    undo: async (_params, result) => {
      const { previousPercent } = SystemLevelResultSchema.parse(result)
      await adapter.setBrightness(previousPercent)
    }
  })

  register({
    manifest: manifest.actions[6],
    handler: async (params, signal) => {
      const { enabled } = SystemDarkModeInputSchema.parse(params)
      const previous = await adapter.setDarkMode(enabled, signal)
      return SystemDarkModeResultSchema.parse({ enabled, ...previous })
    },
    undo: async (_params, result) => {
      const { previousAppsUseLightTheme, previousSystemUsesLightTheme } =
        SystemDarkModeResultSchema.parse(result)
      await adapter.restoreDarkMode(previousAppsUseLightTheme, previousSystemUsesLightTheme)
    }
  })

  register({
    manifest: manifest.actions[7],
    handler: async (params, signal) => {
      SystemEmptyInputSchema.parse(params)
      return ClipboardHistoryResultSchema.parse(await adapter.getClipboardHistory(signal))
    }
  })

  register({
    manifest: manifest.actions[8],
    handler: async (params, signal) => {
      SystemEmptyInputSchema.parse(params)
      return SystemScreenshotSchema.parse(await adapter.captureScreenshot(signal))
    }
  })

  return { manifests: [manifest], handlers }
}
