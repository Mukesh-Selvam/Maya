import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import type { ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  ClipboardHistoryResultSchema,
  SYSTEM_APP_REGISTRY,
  SystemAppIdSchema,
  SystemBrightnessInputSchema,
  SystemCloseResultSchema,
  SystemDiagnosticsSchema,
  SystemScreenshotSchema,
  SystemVolumeInputSchema,
  type SystemAppId,
  type ClipboardHistoryResult,
  type SystemAppIdentity,
  type SystemDiagnostics,
  type SystemScreenshot
} from '../../shared/system'
import type {
  PowerShellRunner,
  PowerShellTask,
  ScreenshotCapture,
  SystemAdapter
} from './system-adapter'

const execFileAsync = promisify(execFile)
export type WindowsPowerShellExecutor = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string; stderr: string }>
const executePowerShell: WindowsPowerShellExecutor = (file, args, options) =>
  execFileAsync(file, args, options)
const MAX_SCREENSHOTS = 10
const POWERSHELL_TIMEOUT_MS = 15_000
const ProcessResultSchema = z
  .object({
    pid: z.number().int().positive(),
    executablePath: z.string().min(1).max(32_768),
    processStartTime: z.string().datetime()
  })
  .strict()
const FocusResultSchema = z.object({ previousWindow: z.number().int().nonnegative() }).strict()
const LevelResultSchema = z.object({ percent: z.number().int().min(0).max(100) }).strict()
const EmptyResultSchema = z.object({}).strict()
const ClipboardDiagnosticResultSchema = z
  .object({
    available: z.boolean(),
    reason: z.enum(['not_supported', 'permission_denied', 'disabled']).nullable()
  })
  .strict()
const AppControlDiagnosticResultSchema = z.object({ available: z.boolean() }).strict()
const DarkModeApplyResultSchema = z
  .object({
    enabled: z.boolean(),
    previousAppsUseLightTheme: z.boolean(),
    previousSystemUsesLightTheme: z.boolean(),
    appsUseLightTheme: z.boolean(),
    systemUsesLightTheme: z.boolean()
  })
  .strict()
const SystemAppIdentitySchema = z
  .object({
    executablePath: z.string().min(1).max(32_768),
    processStartTime: z.string().datetime()
  })
  .strict()
const SetLevelResultSchema = z
  .object({
    previousPercent: z.number().int().min(0).max(100),
    percent: z.number().int().min(0).max(100)
  })
  .strict()

const scripts: Record<PowerShellTask, string> = {
  'open-app': `
$ErrorActionPreference = 'Stop'
$apps = @{ notepad = 'notepad.exe'; calculator = 'calc.exe'; paint = 'mspaint.exe' }
$app = $env:ORBIT_SYSTEM_APP
if (-not $apps.ContainsKey($app) -or $apps[$app] -cne $env:ORBIT_SYSTEM_EXECUTABLE) {
  throw 'The app ID is not in the registered app allowlist.'
}
$process = Start-Process -FilePath $apps[$app] -PassThru
$process.Refresh()
$identity = @{
  pid = $process.Id
  executablePath = $process.MainModule.FileName
  processStartTime = $process.StartTime.ToUniversalTime().ToString('o')
}
[Console]::Out.WriteLine(($identity | ConvertTo-Json -Compress))
`,
  'close-app': `
$ErrorActionPreference = 'Stop'
$processNames = @{ notepad = @('Notepad'); calculator = @('CalculatorApp','calc'); paint = @('mspaint') }
$executables = @{ notepad = 'notepad.exe'; calculator = 'calc.exe'; paint = 'mspaint.exe' }
$app = $env:ORBIT_SYSTEM_APP
if (-not $processNames.ContainsKey($app) -or $executables[$app] -cne $env:ORBIT_SYSTEM_EXECUTABLE) {
  throw 'The app ID is not in the registered app allowlist.'
}
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$targetIds = @(Get-Process -ErrorAction SilentlyContinue |
  Where-Object { $processNames[$app] -contains $_.ProcessName -and $_.SessionId -eq $sessionId -and $_.MainWindowHandle -ne 0 } |
  Select-Object -ExpandProperty Id)
if ($env:ORBIT_SYSTEM_PID) {
  if ($env:ORBIT_SYSTEM_PID -notmatch '^[1-9]\\d*$') { throw 'The process ID is invalid.' }
  if (-not $env:ORBIT_SYSTEM_EXPECTED_START -or -not $env:ORBIT_SYSTEM_EXPECTED_PATH) {
    throw 'The expected process identity is missing; undo was not performed.'
  }
  $requestedPid = [int]$env:ORBIT_SYSTEM_PID
  if ($targetIds -notcontains $requestedPid) { throw 'The launched app process is no longer available to undo.' }
  $targetIds = @($requestedPid)
}
$closed = 0
$errors = 0
foreach ($targetPid in $targetIds) {
  try {
    $process = [Diagnostics.Process]::GetProcessById([int]$targetPid)
    if ($processNames[$app] -notcontains $process.ProcessName -or $process.SessionId -ne $sessionId -or $process.MainWindowHandle -eq 0) {
      throw 'The selected process is not an eligible app window.'
    }
    if ($env:ORBIT_SYSTEM_PID) {
      $actualPath = $process.MainModule.FileName
      $actualStart = $process.StartTime.ToUniversalTime().ToString('o')
      if (-not [string]::Equals($actualPath, $env:ORBIT_SYSTEM_EXPECTED_PATH, [StringComparison]::OrdinalIgnoreCase)) {
        [Console]::Out.WriteLine((@{requested=1;closed=0;errors=0;reason='Undo skipped: the process executable path changed.'} | ConvertTo-Json -Compress))
        return
      }
      if (-not [string]::Equals($actualStart, $env:ORBIT_SYSTEM_EXPECTED_START, [StringComparison]::Ordinal)) {
        [Console]::Out.WriteLine((@{requested=1;closed=0;errors=0;reason='Undo skipped: the process start time changed.'} | ConvertTo-Json -Compress))
        return
      }
    }
    if ($process.CloseMainWindow()) { $closed += 1 }
  } catch {
    if ($env:ORBIT_SYSTEM_PID) {
      [Console]::Out.WriteLine((@{requested=1;closed=0;errors=0;reason='Undo skipped: the process could not be verified safely.'} | ConvertTo-Json -Compress))
      return
    }
    $errors += 1
  }
}
[Console]::Out.WriteLine((@{requested=$targetIds.Count;closed=$closed;errors=$errors} | ConvertTo-Json -Compress))
`,
  'focus-app': `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
public static class OrbitWindowApi {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr handle, int command);
}
'@
Add-Type -TypeDefinition $source -ErrorAction SilentlyContinue
$processNames = @{ notepad = @('Notepad'); calculator = @('CalculatorApp','calc'); paint = @('mspaint') }
$app = $env:ORBIT_SYSTEM_APP
if (-not $processNames.ContainsKey($app)) { throw 'Unsupported app.' }
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$targetPid = Get-Process -ErrorAction SilentlyContinue |
  Where-Object { $processNames[$app] -contains $_.ProcessName -and $_.SessionId -eq $sessionId -and $_.MainWindowHandle -ne 0 } |
  Select-Object -First 1 -ExpandProperty Id
if (-not $targetPid) { throw 'The requested app is not open.' }
$target = [Diagnostics.Process]::GetProcessById([int]$targetPid)
$previous = [OrbitWindowApi]::GetForegroundWindow().ToInt64()
[void][OrbitWindowApi]::ShowWindow($target.MainWindowHandle, 9)
if (-not [OrbitWindowApi]::SetForegroundWindow($target.MainWindowHandle)) { throw 'Windows refused to focus the app.' }
[Console]::Out.WriteLine((@{previousWindow=$previous} | ConvertTo-Json -Compress))
`,
  'restore-focus': `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
public static class OrbitWindowApi {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr handle, int command);
}
'@
Add-Type -TypeDefinition $source -ErrorAction SilentlyContinue
$handle = [IntPtr]([Int64]::Parse($env:ORBIT_SYSTEM_WINDOW))
if ($handle -ne [IntPtr]::Zero) {
  [void][OrbitWindowApi]::ShowWindow($handle, 9)
  if (-not [OrbitWindowApi]::SetForegroundWindow($handle)) { throw 'Windows refused to restore focus.' }
}
[Console]::Out.WriteLine('{}')
`,
  'close-all-apps': `
$ErrorActionPreference = 'Stop'
$protected = @('explorer','SearchHost','SearchIndexer','StartMenuExperienceHost','ShellExperienceHost','ApplicationFrameHost','LockApp','TextInputHost','Orbit','powershell','pwsh','System','Idle','Registry','smss','csrss','wininit','services','lsass','winlogon','svchost','fontdrvhost','dwm','spoolsv')
$protectedPids = @($env:ORBIT_SYSTEM_PROTECTED_PIDS -split ',' | Where-Object { $_ -match '^[1-9]\\d*$' } | ForEach-Object { [int]$_ })
$protectedPids += @(Get-Process -ErrorAction SilentlyContinue |
  Where-Object { $protected -contains $_.ProcessName } |
  Select-Object -ExpandProperty Id)
$protectedPids += [Diagnostics.Process]::GetCurrentProcess().Id
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$targets = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
  $protectedPids -notcontains $_.Id -and $_.SessionId -eq $sessionId -and
  $_.MainWindowHandle -ne 0 -and $protected -notcontains $_.ProcessName
} | Select-Object -ExpandProperty Id)
$closed = 0
$errors = 0
foreach ($targetPid in $targets) {
  if ($protectedPids -contains $targetPid) { continue }
  try {
    $process = [Diagnostics.Process]::GetProcessById([int]$targetPid)
    if ($protected -contains $process.ProcessName -or $process.SessionId -ne $sessionId -or $process.MainWindowHandle -eq 0) { continue }
    $cimProcess = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $targetPid" -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $cimProcess -MethodName GetOwner -ErrorAction Stop
    $owner = if ($ownerResult.ReturnValue -eq 0) { "$($ownerResult.Domain)\\$($ownerResult.User)" } else { '' }
    if ($owner -ine $currentUser) { continue }
    if ($process.CloseMainWindow()) { $closed += 1 }
  }
  catch { $errors += 1 }
}
[Console]::Out.WriteLine((@{requested=$targets.Count;closed=$closed;errors=$errors} | ConvertTo-Json -Compress))
`,
  'get-volume': `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class OrbitDeviceEnumerator {}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitDeviceEnumerator { void EnumAudioEndpoints(int flow, int mask, out IntPtr devices); void GetDefaultAudioEndpoint(int flow, int role, out IOrbitDevice device); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitDevice { void Activate(ref Guid iid, int context, IntPtr parameters, out IOrbitEndpoint endpoint); void OpenPropertyStore(int mode, out IntPtr store); void GetId(out IntPtr id); void GetState(out int state); }
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitEndpoint {
  void RegisterControlChangeNotify(IntPtr notify); void UnregisterControlChangeNotify(IntPtr notify);
  void GetChannelCount(out uint count); void SetMasterVolumeLevel(float level, ref Guid context);
  void SetMasterVolumeLevelScalar(float level, ref Guid context); void GetMasterVolumeLevel(out float level);
  void GetMasterVolumeLevelScalar(out float level); void SetChannelVolumeLevel(uint channel, float level, ref Guid context);
  void SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context); void GetChannelVolumeLevel(uint channel, out float level);
  void GetChannelVolumeLevelScalar(uint channel, out float level); void SetMute(bool mute, ref Guid context);
  void GetMute(out bool mute); void GetVolumeStepInfo(out uint step, out uint count); void VolumeStepUp(ref Guid context);
  void VolumeStepDown(ref Guid context); void QueryHardwareSupport(out uint mask); void GetVolumeRange(out float min, out float max, out float increment);
}
public static class OrbitAudio {
  static IOrbitEndpoint Endpoint() {
    var enumerator = (IOrbitDeviceEnumerator)new OrbitDeviceEnumerator();
    IOrbitDevice device; enumerator.GetDefaultAudioEndpoint(0, 1, out device);
    var iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A"); IOrbitEndpoint endpoint;
    device.Activate(ref iid, 23, IntPtr.Zero, out endpoint); return endpoint;
  }
  public static int GetPercent() { float value; Endpoint().GetMasterVolumeLevelScalar(out value); return (int)Math.Round(value * 100); }
  public static void SetPercent(int percent) { var context = Guid.Empty; Endpoint().SetMasterVolumeLevelScalar(percent / 100f, ref context); }
}
'@
Add-Type -TypeDefinition $source -ErrorAction SilentlyContinue
[Console]::Out.WriteLine((@{percent=[OrbitAudio]::GetPercent()} | ConvertTo-Json -Compress))
`,
  'set-volume': `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class OrbitDeviceEnumerator {}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitDeviceEnumerator { void EnumAudioEndpoints(int flow, int mask, out IntPtr devices); void GetDefaultAudioEndpoint(int flow, int role, out IOrbitDevice device); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitDevice { void Activate(ref Guid iid, int context, IntPtr parameters, out IOrbitEndpoint endpoint); void OpenPropertyStore(int mode, out IntPtr store); void GetId(out IntPtr id); void GetState(out int state); }
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOrbitEndpoint {
  void RegisterControlChangeNotify(IntPtr notify); void UnregisterControlChangeNotify(IntPtr notify);
  void GetChannelCount(out uint count); void SetMasterVolumeLevel(float level, ref Guid context);
  void SetMasterVolumeLevelScalar(float level, ref Guid context); void GetMasterVolumeLevel(out float level);
  void GetMasterVolumeLevelScalar(out float level); void SetChannelVolumeLevel(uint channel, float level, ref Guid context);
  void SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context); void GetChannelVolumeLevel(uint channel, out float level);
  void GetChannelVolumeLevelScalar(uint channel, out float level); void SetMute(bool mute, ref Guid context);
  void GetMute(out bool mute); void GetVolumeStepInfo(out uint step, out uint count); void VolumeStepUp(ref Guid context);
  void VolumeStepDown(ref Guid context); void QueryHardwareSupport(out uint mask); void GetVolumeRange(out float min, out float max, out float increment);
}
public static class OrbitAudio {
  static IOrbitEndpoint Endpoint() {
    var enumerator = (IOrbitDeviceEnumerator)new OrbitDeviceEnumerator();
    IOrbitDevice device; enumerator.GetDefaultAudioEndpoint(0, 1, out device);
    var iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A"); IOrbitEndpoint endpoint;
    device.Activate(ref iid, 23, IntPtr.Zero, out endpoint); return endpoint;
  }
  public static int GetPercent() { float value; Endpoint().GetMasterVolumeLevelScalar(out value); return (int)Math.Round(value * 100); }
  public static void SetPercent(int percent) { var context = Guid.Empty; Endpoint().SetMasterVolumeLevelScalar(percent / 100f, ref context); }
}
'@
Add-Type -TypeDefinition $source -ErrorAction SilentlyContinue
$previous = [OrbitAudio]::GetPercent()
[OrbitAudio]::SetPercent([int]$env:ORBIT_SYSTEM_PERCENT)
[Console]::Out.WriteLine((@{previousPercent=$previous;percent=[OrbitAudio]::GetPercent()} | ConvertTo-Json -Compress))
`,
  'get-brightness': `
$ErrorActionPreference = 'Stop'
$monitor = Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightness | Select-Object -First 1
if (-not $monitor) { throw 'No brightness-capable display was found.' }
$percent = [int]$monitor.CurrentBrightness
[Console]::Out.WriteLine((@{percent=$percent} | ConvertTo-Json -Compress))
`,
  'set-brightness': `
$ErrorActionPreference = 'Stop'
$monitor = Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightness | Select-Object -First 1
$target = Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods |
  Where-Object { $_.InstanceName -eq $monitor.InstanceName } | Select-Object -First 1
if (-not $monitor -or -not $target) { throw 'No brightness-controllable display was found.' }
$previous = [int]$monitor.CurrentBrightness
$percent = [byte]([int]$env:ORBIT_SYSTEM_PERCENT)
[void]$target.WmiSetBrightness(1, $percent)
[Console]::Out.WriteLine((@{previousPercent=$previous;percent=[int]$percent} | ConvertTo-Json -Compress))
`,
  'set-dark-mode': `
$ErrorActionPreference = 'Stop'
$path = 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($path)
$apps = [int]$key.GetValue('AppsUseLightTheme', 1)
$system = [int]$key.GetValue('SystemUsesLightTheme', 1)
if ($env:ORBIT_SYSTEM_APPS_USE_LIGHT_THEME -and $env:ORBIT_SYSTEM_SYSTEM_USE_LIGHT_THEME) {
  $appsValue = if ($env:ORBIT_SYSTEM_APPS_USE_LIGHT_THEME -eq 'true') { 1 } else { 0 }
  $systemValue = if ($env:ORBIT_SYSTEM_SYSTEM_USE_LIGHT_THEME -eq 'true') { 1 } else { 0 }
} else {
  $value = if ($env:ORBIT_SYSTEM_ENABLED -eq 'true') { 0 } else { 1 }
  $appsValue = $value
  $systemValue = $value
}
$key.SetValue('AppsUseLightTheme', $appsValue, [Microsoft.Win32.RegistryValueKind]::DWord)
$key.SetValue('SystemUsesLightTheme', $systemValue, [Microsoft.Win32.RegistryValueKind]::DWord)
$key.Close()
$source = @'
using System;
using System.Runtime.InteropServices;
public static class OrbitSettingsApi {
  [DllImport("user32.dll", CharSet=CharSet.Auto, SetLastError=true)]
  public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
}
'@
Add-Type -TypeDefinition $source -ErrorAction SilentlyContinue
$result = [UIntPtr]::Zero
[void][OrbitSettingsApi]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'ImmersiveColorSet', 2, 1000, [ref]$result)
[Console]::Out.WriteLine((@{
  enabled=($appsValue -eq 0 -and $systemValue -eq 0)
  previousAppsUseLightTheme=($apps -eq 1)
  previousSystemUsesLightTheme=($system -eq 1)
  appsUseLightTheme=($appsValue -eq 1)
  systemUsesLightTheme=($systemValue -eq 1)
} | ConvertTo-Json -Compress))
`,
  'check-clipboard-history': `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
  $clipboardType = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
  $operation = $clipboardType::GetHistoryItemsAsync()
  $asTask = [System.WindowsRuntimeSystemExtensions]::GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
  if (-not $asTask) { throw 'Clipboard history is unavailable.' }
  $task = $asTask.MakeGenericMethod($operation.GetType().GenericTypeArguments[0]).Invoke($null, @($operation))
  $task.Wait()
  $status = $task.Result.Status.ToString()
  if ($status -eq 'Success') {
    [Console]::Out.WriteLine((@{available=$true;reason=$null} | ConvertTo-Json -Compress))
  } else {
    $reason = if ($status -match 'AccessDenied') { 'permission_denied' } elseif ($status -match 'Disabled') { 'disabled' } else { 'not_supported' }
    [Console]::Out.WriteLine((@{available=$false;reason=$reason} | ConvertTo-Json -Compress))
  }
} catch {
  $message = $_.Exception.Message
  if ($message -match 'access|denied|capability') { $reason = 'permission_denied' }
  elseif ($message -match 'disabled|not enabled') { $reason = 'disabled' }
  elseif ($message -match 'not supported|cannot find type|unable to find type|method not found') { $reason = 'not_supported' }
  else { throw }
  [Console]::Out.WriteLine((@{available=$false;reason=$reason} | ConvertTo-Json -Compress))
}
`,
  'check-app-control': `
$ErrorActionPreference = 'Stop'
$commands = @(Get-Command Get-Process, Start-Process -ErrorAction Stop)
$source = @'
using System;
using System.Runtime.InteropServices;
public static class OrbitDiagnosticsWindowApi {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
}
'@
Add-Type -TypeDefinition $source -ErrorAction Stop
if ($commands.Count -ne 2) { throw 'Required app-control commands are unavailable.' }
[Console]::Out.WriteLine((@{available=$true} | ConvertTo-Json -Compress))
`,
  'clipboard-history': `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
  $clipboardType = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
  $operation = $clipboardType::GetHistoryItemsAsync()
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
  if (-not $asTask) { throw 'Clipboard history is unavailable.' }
  $task = $asTask.MakeGenericMethod($operation.GetType().GenericTypeArguments[0]).Invoke($null, @($operation))
  $task.Wait()
  $result = $task.Result
  $status = $result.Status.ToString()
  if ($status -ne 'Success') {
    $reason = if ($status -match 'AccessDenied') { 'permission_denied' } elseif ($status -match 'Disabled') { 'disabled' } else { 'not_supported' }
    [Console]::Out.WriteLine((@{available=$false;reason=$reason;items=@()} | ConvertTo-Json -Compress))
    return
  }
  $items = @()
  foreach ($item in @($result.Items | Select-Object -First 20)) {
    $text = $null
    try {
      if ($item.Content.Contains([Windows.ApplicationModel.DataTransfer.StandardDataFormats]::Text)) {
        $textOperation = $item.Content.GetTextAsync()
        $textTask = $asTask.MakeGenericMethod($textOperation.GetType().GenericTypeArguments[0]).Invoke($null, @($textOperation))
        $textTask.Wait()
        $text = [string]$textTask.Result
        if ($text.Length -gt 8000) { $text = $text.Substring(0, 8000) }
      }
    } catch { $text = $null }
    $items += @{id=[string]$item.Id;copiedAt=$item.Timestamp.ToString('o');text=$text}
  }
  [Console]::Out.WriteLine((@{available=$true;reason=$null;items=$items} | ConvertTo-Json -Compress -Depth 5))
} catch {
  $message = $_.Exception.Message
  if ($message -match 'access|denied|capability') { $reason = 'permission_denied' }
  elseif ($message -match 'disabled|not enabled') { $reason = 'disabled' }
  elseif ($message -match 'not supported|cannot find type|unable to find type|method not found') { $reason = 'not_supported' }
  else { throw }
  [Console]::Out.WriteLine((@{available=$false;reason=$reason;items=@()} | ConvertTo-Json -Compress))
}
`
}

export class WindowsPowerShellRunner implements PowerShellRunner {
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly execute: WindowsPowerShellExecutor = executePowerShell
  ) {}

  async run(
    task: PowerShellTask,
    environment: Readonly<Record<string, string>> = {},
    signal?: AbortSignal
  ): Promise<string> {
    if (this.platform !== 'win32') {
      throw new Error('Windows PowerShell system actions are available only on Windows.')
    }

    if (!Object.hasOwn(scripts, task)) {
      throw new Error('The requested Windows system operation is not supported.')
    }
    const script = scripts[task]
    const { stdout } = await this.execute(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: POWERSHELL_TIMEOUT_MS,
        maxBuffer: 2_000_000,
        env: { ...process.env, ...environment },
        ...(signal ? { signal } : {})
      }
    )
    return stdout.trim()
  }
}

export class WindowsSystemAdapter implements SystemAdapter {
  private readonly screenshots = new Map<string, { info: SystemScreenshot; png: Buffer }>()

  constructor(
    private readonly runner: PowerShellRunner = new WindowsPowerShellRunner(),
    private readonly screenshotCapture?: ScreenshotCapture,
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly getProtectedProcessIds: () => number[] = () => [process.pid]
  ) {}

  async runDiagnostics(signal?: AbortSignal): Promise<SystemDiagnostics> {
    const probe = async (
      operation: () => Promise<unknown>,
      successMessage: string
    ): Promise<{ status: 'available' | 'unavailable'; message: string }> => {
      try {
        await operation()
        return { status: 'available', message: successMessage }
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message.slice(0, 256)
            : 'The control check failed.'
        return { status: 'unavailable', message }
      }
    }

    const [audio, brightness, clipboard, appControl] = await Promise.all([
      probe(() => this.getVolume(signal), 'Windows audio endpoint responded.'),
      probe(() => this.getBrightness(signal), 'A brightness-capable display responded.'),
      probe(async () => {
        const result = await this.runJson(
          'check-clipboard-history',
          ClipboardDiagnosticResultSchema,
          {},
          signal
        )
        if (!result.available) throw new Error(result.reason ?? 'Clipboard history is unavailable.')
      }, 'Windows clipboard history is available.'),
      probe(async () => {
        const result = await this.runJson(
          'check-app-control',
          AppControlDiagnosticResultSchema,
          {},
          signal
        )
        if (!result.available) throw new Error('Windows app-control APIs are unavailable.')
      }, 'Read-only app-control checks are available.')
    ])

    return SystemDiagnosticsSchema.parse({
      checkedAt: this.now().toISOString(),
      audio,
      brightness,
      clipboard,
      appControl
    })
  }

  async openApp(
    app: SystemAppId,
    signal?: AbortSignal
  ): Promise<{ pid: number } & SystemAppIdentity> {
    const validatedApp = SystemAppIdSchema.parse(app)
    if (!Object.hasOwn(SYSTEM_APP_REGISTRY, validatedApp)) {
      throw new Error('The requested app is not registered.')
    }
    return this.runJson(
      'open-app',
      ProcessResultSchema,
      {
        ORBIT_SYSTEM_APP: validatedApp,
        ORBIT_SYSTEM_EXECUTABLE: SYSTEM_APP_REGISTRY[validatedApp].executable
      },
      signal
    )
  }

  async closeApp(
    app: SystemAppId,
    signal?: AbortSignal
  ): Promise<{ requested: number; closed: number; errors: number }> {
    const validatedApp = SystemAppIdSchema.parse(app)
    return this.runJson(
      'close-app',
      SystemCloseResultSchema,
      { ORBIT_SYSTEM_APP: validatedApp },
      signal
    )
  }

  async closeAppInstance(
    app: SystemAppId,
    pid: number,
    identity: SystemAppIdentity,
    signal?: AbortSignal
  ): Promise<void> {
    const validatedApp = SystemAppIdSchema.parse(app)
    if (!Number.isSafeInteger(pid) || pid < 1) {
      throw new Error('The target process ID is invalid.')
    }
    const validatedIdentity = SystemAppIdentitySchema.parse(identity)
    if (this.getAllProtectedProcessIds().includes(pid)) {
      throw new Error('Orbit will not close one of its own protected processes.')
    }
    const output = await this.runner.run(
      'close-app',
      {
        ORBIT_SYSTEM_APP: validatedApp,
        ORBIT_SYSTEM_EXECUTABLE: SYSTEM_APP_REGISTRY[validatedApp].executable,
        ORBIT_SYSTEM_PID: String(pid),
        ORBIT_SYSTEM_EXPECTED_START: validatedIdentity.processStartTime,
        ORBIT_SYSTEM_EXPECTED_PATH: validatedIdentity.executablePath
      },
      signal
    )
    const result = SystemCloseResultSchema.parse(JSON.parse(output))
    if (result.closed !== 1) {
      throw new Error(
        result.reason ?? 'The launched app did not accept the graceful close request.'
      )
    }
  }

  async focusApp(
    app: SystemAppId,
    signal?: AbortSignal
  ): Promise<{ previousWindow: number | null }> {
    const validatedApp = SystemAppIdSchema.parse(app)
    const result = await this.runJson(
      'focus-app',
      FocusResultSchema,
      { ORBIT_SYSTEM_APP: validatedApp },
      signal
    )
    return { previousWindow: result.previousWindow > 0 ? result.previousWindow : null }
  }

  async restoreFocus(windowHandle: number | null): Promise<void> {
    if (windowHandle === null) return
    if (!Number.isSafeInteger(windowHandle) || windowHandle < 1) {
      throw new Error('The saved window handle is invalid.')
    }
    const output = await this.runner.run('restore-focus', {
      ORBIT_SYSTEM_WINDOW: String(windowHandle)
    })
    EmptyResultSchema.parse(JSON.parse(output))
  }

  async closeAllApps(
    signal?: AbortSignal
  ): Promise<{ requested: number; closed: number; errors: number }> {
    const processIds = this.getAllProtectedProcessIds()
    return this.runJson(
      'close-all-apps',
      SystemCloseResultSchema,
      { ORBIT_SYSTEM_PROTECTED_PIDS: processIds.join(',') },
      signal
    )
  }

  async getVolume(signal?: AbortSignal): Promise<number> {
    return this.runJson('get-volume', LevelResultSchema, {}, signal).then(
      (result) => result.percent
    )
  }

  async setVolume(percent: number, signal?: AbortSignal): Promise<number> {
    const { percent: validatedPercent } = SystemVolumeInputSchema.parse({ percent })
    const result = await this.runJson(
      'set-volume',
      SetLevelResultSchema,
      {
        ORBIT_SYSTEM_PERCENT: String(validatedPercent)
      },
      signal
    )
    return result.previousPercent
  }

  async getBrightness(signal?: AbortSignal): Promise<number> {
    return this.runJson('get-brightness', LevelResultSchema, {}, signal).then(
      (result) => result.percent
    )
  }

  async setBrightness(percent: number, signal?: AbortSignal): Promise<number> {
    const { percent: validatedPercent } = SystemBrightnessInputSchema.parse({ percent })
    const result = await this.runJson(
      'set-brightness',
      SetLevelResultSchema,
      {
        ORBIT_SYSTEM_PERCENT: String(validatedPercent)
      },
      signal
    )
    return result.previousPercent
  }

  async setDarkMode(
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<{ previousAppsUseLightTheme: boolean; previousSystemUsesLightTheme: boolean }> {
    const validatedEnabled = z.boolean().parse(enabled)
    const output = await this.runner.run(
      'set-dark-mode',
      { ORBIT_SYSTEM_ENABLED: String(validatedEnabled) },
      signal
    )
    const result = DarkModeApplyResultSchema.parse(JSON.parse(output))
    if (result.enabled !== validatedEnabled) {
      throw new Error('Windows did not apply the requested theme.')
    }
    return {
      previousAppsUseLightTheme: result.previousAppsUseLightTheme,
      previousSystemUsesLightTheme: result.previousSystemUsesLightTheme
    }
  }

  async restoreDarkMode(appsUseLightTheme: boolean, systemUsesLightTheme: boolean): Promise<void> {
    const appsLight = z.boolean().parse(appsUseLightTheme)
    const systemLight = z.boolean().parse(systemUsesLightTheme)
    const output = await this.runner.run('set-dark-mode', {
      ORBIT_SYSTEM_APPS_USE_LIGHT_THEME: String(appsLight),
      ORBIT_SYSTEM_SYSTEM_USE_LIGHT_THEME: String(systemLight)
    })
    const result = DarkModeApplyResultSchema.parse(JSON.parse(output))
    if (result.appsUseLightTheme !== appsLight || result.systemUsesLightTheme !== systemLight) {
      throw new Error('Windows did not restore the previous theme settings.')
    }
  }

  async getClipboardHistory(signal?: AbortSignal): Promise<ClipboardHistoryResult> {
    const output = await this.runner.run('clipboard-history', {}, signal)
    try {
      return ClipboardHistoryResultSchema.parse(JSON.parse(output))
    } catch (error) {
      throw new Error('Windows returned invalid clipboard history data.', { cause: error })
    }
  }

  async captureScreenshot(signal?: AbortSignal): Promise<SystemScreenshot> {
    if (!this.screenshotCapture) throw new Error('Screenshot capture is unavailable.')
    if (signal?.aborted) throw new Error('Screenshot capture was cancelled.')
    const { png, width, height } = await this.screenshotCapture.capturePrimaryDisplay()
    if (signal?.aborted) throw new Error('Screenshot capture was cancelled.')
    if (!Buffer.isBuffer(png) || png.length === 0 || png.length > 16_000_000) {
      throw new Error('The screenshot data was empty or exceeded the size limit.')
    }
    const id = this.createId()
    const info = SystemScreenshotSchema.parse({
      id,
      capturedAt: this.now().toISOString(),
      width,
      height
    })
    this.screenshots.set(id, { info, png })
    while (this.screenshots.size > MAX_SCREENSHOTS) {
      const oldest = this.screenshots.keys().next().value
      if (oldest === undefined) break
      this.screenshots.delete(oldest)
    }
    return info
  }

  listScreenshots(): SystemScreenshot[] {
    return [...this.screenshots.values()].map(({ info }) => info)
  }

  getScreenshotDataUrl(id: string): string | null {
    const screenshot = this.screenshots.get(id)
    return screenshot ? `data:image/png;base64,${screenshot.png.toString('base64')}` : null
  }

  private async runJson<T>(
    task: PowerShellTask,
    schema: z.ZodType<T>,
    environment: Record<string, string> = {},
    signal?: AbortSignal
  ): Promise<T> {
    const output = await this.runner.run(task, environment, signal)
    try {
      return schema.parse(JSON.parse(output))
    } catch (error) {
      throw new Error(`Windows returned invalid data for ${task}.`, { cause: error })
    }
  }

  private getAllProtectedProcessIds(): number[] {
    const processIds = [...new Set([process.pid, ...this.getProtectedProcessIds()])]
    if (processIds.some((pid) => !Number.isSafeInteger(pid) || pid < 1)) {
      throw new Error('The protected process list contains an invalid process ID.')
    }
    return processIds
  }
}
