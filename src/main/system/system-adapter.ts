import type {
  ClipboardHistoryResult,
  SystemAppId,
  SystemAppIdentity,
  SystemDiagnostics,
  SystemScreenshot
} from '../../shared/system'

export interface SystemAdapter {
  runDiagnostics(signal?: AbortSignal): Promise<SystemDiagnostics>
  openApp(app: SystemAppId, signal?: AbortSignal): Promise<{ pid: number } & SystemAppIdentity>
  closeApp(
    app: SystemAppId,
    signal?: AbortSignal
  ): Promise<{ requested: number; closed: number; errors: number }>
  closeAppInstance(
    app: SystemAppId,
    pid: number,
    identity: SystemAppIdentity,
    signal?: AbortSignal
  ): Promise<void>
  focusApp(app: SystemAppId, signal?: AbortSignal): Promise<{ previousWindow: number | null }>
  restoreFocus(windowHandle: number | null): Promise<void>
  closeAllApps(signal?: AbortSignal): Promise<{ requested: number; closed: number; errors: number }>
  getVolume(signal?: AbortSignal): Promise<number>
  setVolume(percent: number, signal?: AbortSignal): Promise<number>
  getBrightness(signal?: AbortSignal): Promise<number>
  setBrightness(percent: number, signal?: AbortSignal): Promise<number>
  setDarkMode(
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<{ previousAppsUseLightTheme: boolean; previousSystemUsesLightTheme: boolean }>
  restoreDarkMode(appsUseLightTheme: boolean, systemUsesLightTheme: boolean): Promise<void>
  getClipboardHistory(signal?: AbortSignal): Promise<ClipboardHistoryResult>
  captureScreenshot(signal?: AbortSignal): Promise<SystemScreenshot>
  listScreenshots(): SystemScreenshot[]
  getScreenshotDataUrl(id: string): string | null
}

export interface PowerShellRunner {
  run(
    task: PowerShellTask,
    environment?: Readonly<Record<string, string>>,
    signal?: AbortSignal
  ): Promise<string>
}

export type PowerShellTask =
  | 'open-app'
  | 'close-app'
  | 'focus-app'
  | 'restore-focus'
  | 'close-all-apps'
  | 'get-volume'
  | 'set-volume'
  | 'get-brightness'
  | 'set-brightness'
  | 'set-dark-mode'
  | 'check-clipboard-history'
  | 'check-app-control'
  | 'clipboard-history'

export interface ScreenshotCapture {
  capturePrimaryDisplay(): Promise<{ png: Buffer; width: number; height: number }>
}
