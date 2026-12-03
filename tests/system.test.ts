import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PersistentJobQueue } from '../src/main/jobs/job-queue'
import { KillSwitch } from '../src/main/policy/kill-switch'
import {
  PolicyDeniedError,
  PolicyEngine,
  type PolicyAuditEntry
} from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import { createSystemTools } from '../src/main/tools/system-tools'
import { ToolPluginLoader } from '../src/main/tools/tool-runtime'
import type {
  PowerShellRunner,
  PowerShellTask,
  SystemAdapter
} from '../src/main/system/system-adapter'
import {
  WindowsPowerShellRunner,
  WindowsSystemAdapter
} from '../src/main/system/windows-system-adapter'
import { SYSTEM_APP_REGISTRY, SystemAppIdSchema } from '../src/shared/system'
import { TimelineService } from '../src/main/system/timeline-service'
import { createGatewayToolOptions } from '../src/main/gateway/service'

describe('Orbit Windows system tools', () => {
  let directory: string
  let store: LocalStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-system-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
  })

  afterEach(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('maps every system operation to a tier and undo behavior', () => {
    const registry = new ToolManifestRegistry()
    const tools = createSystemTools(createFakeAdapter())
    for (const manifest of tools.manifests) registry.register(manifest)

    const expected = [
      ['open-app', 1, true],
      ['focus-app', 1, true],
      ['close-app', 2, false],
      ['close-all-apps', 3, false],
      ['set-volume', 1, true],
      ['set-brightness', 1, true],
      ['set-dark-mode', 1, true],
      ['clipboard-history', 2, false],
      ['screenshot', 2, false]
    ] as const

    expect(
      expected.map(([actionId]) => ({
        actionId,
        tier: registry.resolve('system', actionId)?.tier,
        undoable: Boolean(tools.handlers.get(`system.${actionId}`)?.undo)
      }))
    ).toEqual(expected.map(([actionId, tier, undoable]) => ({ actionId, tier, undoable })))
  })

  it('keeps clipboard history out of Gemini tool calls and available locally', async () => {
    const { loader } = createRuntime(store, createFakeAdapter())
    const taskId = randomUUID()
    const gemini = createGatewayToolOptions(loader, taskId, 'gemini')
    const ollama = createGatewayToolOptions(loader, taskId, 'ollama')

    expect(gemini.tools.map((tool) => tool.name)).not.toContain('system__clipboard_history')
    expect(ollama.tools.map((tool) => tool.name)).toContain('system__clipboard_history')
    expect(() => gemini.execute('system__clipboard_history', {})).toThrow(
      'only available to local providers'
    )
  })

  it('opens Notepad automatically at Tier 1 and exposes a working undo entry', async () => {
    const adapter = createFakeAdapter()
    const { loader, undoJournal, approvals } = createRuntime(store, adapter)
    const taskId = randomUUID()

    await expect(
      loader.call(taskId, 'system__open_app', { app: 'notepad' })
    ).resolves.toMatchObject({
      app: 'notepad',
      pid: 4321,
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      processStartTime: '2026-01-02T03:04:05.000Z'
    })
    expect(approvals).toHaveLength(0)

    const [entry] = undoJournal.list()
    expect(entry).toMatchObject({
      taskId,
      actionId: 'system.open-app',
      description: expect.any(String)
    })
    if (!entry) throw new Error('Expected the app launch to be undoable.')

    await undoJournal.undo(entry.id)
    expect(adapter.closeAppInstance).toHaveBeenCalledWith('notepad', 4321, {
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      processStartTime: '2026-01-02T03:04:05.000Z'
    })
  })

  it('allows app launches only for IDs registered with fixed executables', async () => {
    const calls: Array<{ task: PowerShellTask; environment?: Readonly<Record<string, string>> }> =
      []
    const runner: PowerShellRunner = {
      run: async (task, environment) => {
        calls.push({ task, environment })
        return JSON.stringify({
          pid: 4321,
          executablePath: 'C:\\Windows\\System32\\notepad.exe',
          processStartTime: '2026-01-02T03:04:05.1234567Z'
        })
      }
    }
    const adapter = new WindowsSystemAdapter(runner)

    expect(Object.keys(SYSTEM_APP_REGISTRY)).toEqual(['notepad', 'calculator', 'paint'])
    expect(SystemAppIdSchema.safeParse('powershell').success).toBe(false)
    await expect(adapter.openApp('powershell' as never)).rejects.toThrow()
    expect(calls).toEqual([])

    await adapter.openApp('notepad')
    expect(calls).toEqual([
      {
        task: 'open-app',
        environment: {
          ORBIT_SYSTEM_APP: 'notepad',
          ORBIT_SYSTEM_EXECUTABLE: 'notepad.exe'
        }
      }
    ])
  })

  it('requires explicit Tier 3 approval before attempting to close all apps', async () => {
    const adapter = createFakeAdapter()
    const { loader, approvals } = createRuntime(store, adapter, false)

    await expect(loader.call(randomUUID(), 'system__close_all_apps', {})).rejects.toMatchObject<
      Partial<PolicyDeniedError>
    >({ reason: 'approval_denied' })
    expect(approvals).toMatchObject([{ tier: 3, actionId: 'system.close-all-apps' }])
    expect(adapter.closeAllApps).not.toHaveBeenCalled()
  })

  it('requires per-action Tier 2 approval and warns closing may lose unsaved work', async () => {
    const adapter = createFakeAdapter()
    const { loader, approvals } = createRuntime(store, adapter, true)

    await expect(
      loader.call(randomUUID(), 'system__close_app', { app: 'notepad' })
    ).resolves.toEqual({
      requested: 1,
      closed: 1,
      errors: 0
    })
    expect(approvals).toMatchObject([{ tier: 2, actionId: 'system.close-app' }])
    expect(
      createSystemTools(adapter).manifests[0]?.actions.find((action) => action.id === 'close-app')
        ?.description
    ).toContain('may lose unsaved work')
    expect(adapter.closeApp).toHaveBeenCalledWith('notepad', expect.any(AbortSignal))
  })

  it('runs close-all only after approval', async () => {
    const adapter = createFakeAdapter()
    const { loader, approvals } = createRuntime(store, adapter, true)

    await expect(loader.call(randomUUID(), 'system__close_all_apps', {})).resolves.toEqual({
      requested: 3,
      closed: 2,
      errors: 0
    })
    expect(approvals).toMatchObject([{ tier: 3, actionId: 'system.close-all-apps' }])
    expect(adapter.closeAllApps).toHaveBeenCalledOnce()
  })

  it('restores volume through the policy undo journal', async () => {
    const adapter = createFakeAdapter()
    const { loader, undoJournal } = createRuntime(store, adapter)

    await loader.call(randomUUID(), 'system__set_volume', { percent: 18 })
    const [entry] = undoJournal.list()
    if (!entry) throw new Error('Expected the volume change to be undoable.')

    await undoJournal.undo(entry.id)
    expect(adapter.setVolume).toHaveBeenNthCalledWith(1, 18, expect.any(AbortSignal))
    expect(adapter.setVolume).toHaveBeenNthCalledWith(2, 55)
  })

  it('restores both previous Windows theme values through the undo journal', async () => {
    const adapter = createFakeAdapter()
    const { loader, undoJournal } = createRuntime(store, adapter)

    await loader.call(randomUUID(), 'system__set_dark_mode', { enabled: true })
    const [entry] = undoJournal.list()
    if (!entry) throw new Error('Expected the theme change to be undoable.')

    await undoJournal.undo(entry.id)
    expect(adapter.setDarkMode).toHaveBeenCalledWith(true, expect.any(AbortSignal))
    expect(adapter.restoreDarkMode).toHaveBeenCalledWith(true, false)
  })

  it('preserves both Windows theme values when applying and restoring dark mode', async () => {
    const calls: Array<{ task: PowerShellTask; environment?: Readonly<Record<string, string>> }> =
      []
    const runner: PowerShellRunner = {
      run: async (task, environment) => {
        calls.push({ task, environment })
        if (environment?.ORBIT_SYSTEM_ENABLED === 'true') {
          return JSON.stringify({
            enabled: true,
            previousAppsUseLightTheme: true,
            previousSystemUsesLightTheme: false,
            appsUseLightTheme: false,
            systemUsesLightTheme: false
          })
        }
        return JSON.stringify({
          enabled: false,
          previousAppsUseLightTheme: false,
          previousSystemUsesLightTheme: false,
          appsUseLightTheme: true,
          systemUsesLightTheme: false
        })
      }
    }
    const adapter = new WindowsSystemAdapter(runner)

    await expect(adapter.setDarkMode(true)).resolves.toEqual({
      previousAppsUseLightTheme: true,
      previousSystemUsesLightTheme: false
    })
    await adapter.restoreDarkMode(true, false)

    expect(calls).toEqual([
      { task: 'set-dark-mode', environment: { ORBIT_SYSTEM_ENABLED: 'true' } },
      {
        task: 'set-dark-mode',
        environment: {
          ORBIT_SYSTEM_APPS_USE_LIGHT_THEME: 'true',
          ORBIT_SYSTEM_SYSTEM_USE_LIGHT_THEME: 'false'
        }
      }
    ])
  })

  it('requires Tier 2 approval for clipboard history and never audits the action', async () => {
    const adapter = createFakeAdapter()
    const { loader, approvals, auditEntries } = createRuntime(store, adapter)

    await loader.call(randomUUID(), 'system__clipboard_history', {})

    expect(approvals).toMatchObject([{ tier: 2, actionId: 'system.clipboard-history' }])
    expect(adapter.getClipboardHistory).toHaveBeenCalledOnce()
    expect(auditEntries).toEqual([])
    expect(loader.listJobs()).toEqual([])
  })

  it('requires Tier 2 approval for screenshots', async () => {
    const adapter = createFakeAdapter()
    const { loader, approvals } = createRuntime(store, adapter)

    await loader.call(randomUUID(), 'system__screenshot', {})

    expect(approvals).toMatchObject([{ tier: 2, actionId: 'system.screenshot' }])
    expect(adapter.captureScreenshot).toHaveBeenCalledOnce()
  })

  it('uses fixed PowerShell tasks with validated values and serves local screenshots', async () => {
    const calls: Array<{ task: string; environment?: Readonly<Record<string, string>> }> = []
    const runner: PowerShellRunner = {
      run: async (task, environment) => {
        calls.push({ task, environment })
        if (task === 'get-volume') return '{"percent":42}'
        if (task === 'set-volume') return '{"previousPercent":42,"percent":73}'
        if (task === 'clipboard-history') {
          return '{"available":false,"reason":"not_supported","items":[]}'
        }
        return '{}'
      }
    }
    const adapter = new WindowsSystemAdapter(
      runner,
      {
        capturePrimaryDisplay: async () => ({
          png: Buffer.from('png-data'),
          width: 1200,
          height: 800
        })
      },
      randomUUID,
      () => new Date('2026-01-02T03:04:05.000Z')
    )

    expect(await adapter.getVolume()).toBe(42)
    await adapter.setVolume(73)
    expect(calls).toContainEqual({
      task: 'set-volume',
      environment: { ORBIT_SYSTEM_PERCENT: '73' }
    })
    await expect(adapter.getClipboardHistory()).resolves.toEqual({
      available: false,
      reason: 'not_supported',
      items: []
    })

    const capture = await adapter.captureScreenshot()
    expect(adapter.listScreenshots()).toEqual([capture])
    expect(adapter.getScreenshotDataUrl(capture.id)).toBe(
      `data:image/png;base64,${Buffer.from('png-data').toString('base64')}`
    )
  })

  it('runs read-only diagnostics and reports each control independently', async () => {
    const calls: PowerShellTask[] = []
    const runner: PowerShellRunner = {
      run: async (task) => {
        calls.push(task)
        if (task === 'get-volume') return '{"percent":42}'
        if (task === 'get-brightness') throw new Error('No brightness-capable display was found.')
        if (task === 'check-clipboard-history') {
          return '{"available":false,"reason":"disabled"}'
        }
        if (task === 'check-app-control') return '{"available":true}'
        throw new Error(`Unexpected operation: ${task}`)
      }
    }
    const adapter = new WindowsSystemAdapter(
      runner,
      undefined,
      randomUUID,
      () => new Date('2026-01-02T03:04:05.000Z')
    )

    await expect(adapter.runDiagnostics()).resolves.toEqual({
      checkedAt: '2026-01-02T03:04:05.000Z',
      audio: { status: 'available', message: 'Windows audio endpoint responded.' },
      brightness: {
        status: 'unavailable',
        message: 'No brightness-capable display was found.'
      },
      clipboard: { status: 'unavailable', message: 'disabled' },
      appControl: { status: 'available', message: 'Read-only app-control checks are available.' }
    })
    expect(calls.sort()).toEqual(
      ['get-volume', 'get-brightness', 'check-clipboard-history', 'check-app-control'].sort()
    )
    expect(calls).not.toContain('set-volume')
    expect(calls).not.toContain('set-brightness')
    expect(calls).not.toContain('set-dark-mode')
    expect(calls).not.toContain('open-app')
    expect(calls).not.toContain('clipboard-history')
  })

  it('validates runtime inputs and protects Orbit process IDs before launching PowerShell', async () => {
    const calls: Array<{ task: PowerShellTask; environment?: Readonly<Record<string, string>> }> =
      []
    const runner: PowerShellRunner = {
      run: async (task, environment) => {
        calls.push({ task, environment })
        if (task === 'close-app') return '{"requested":1,"closed":1,"errors":0}'
        return '{"percent":42}'
      }
    }
    const adapter = new WindowsSystemAdapter(runner, undefined, randomUUID, undefined, () => [9001])
    const processIdentity = {
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      processStartTime: '2026-01-02T03:04:05.000Z'
    }

    await expect(adapter.openApp('powershell' as never)).rejects.toThrow()
    await expect(adapter.setVolume(Number.NaN)).rejects.toThrow()
    await expect(
      adapter.setVolume('73; Invoke-Expression $env:ORBIT_SYSTEM_INJECTION' as never)
    ).rejects.toThrow()
    await expect(adapter.setBrightness(101)).rejects.toThrow()
    await expect(adapter.setDarkMode('true' as never)).rejects.toThrow()
    await expect(adapter.closeAppInstance('notepad', process.pid, processIdentity)).rejects.toThrow(
      'Orbit will not close one of its own protected processes.'
    )
    await expect(adapter.closeAppInstance('notepad', 9001, processIdentity)).rejects.toThrow(
      'Orbit will not close one of its own protected processes.'
    )
    await expect(adapter.closeAppInstance('notepad', 0, processIdentity)).rejects.toThrow(
      'The target process ID is invalid.'
    )
    expect(calls).toEqual([])

    await adapter.closeAppInstance('notepad', 3210, processIdentity)
    expect(calls).toEqual([
      {
        task: 'close-app',
        environment: {
          ORBIT_SYSTEM_APP: 'notepad',
          ORBIT_SYSTEM_EXECUTABLE: 'notepad.exe',
          ORBIT_SYSTEM_PID: '3210',
          ORBIT_SYSTEM_EXPECTED_START: processIdentity.processStartTime,
          ORBIT_SYSTEM_EXPECTED_PATH: processIdentity.executablePath
        }
      }
    ])
  })

  it('reports an identity mismatch and does not treat the undo as successful', async () => {
    const calls: Array<{ task: PowerShellTask; environment?: Readonly<Record<string, string>> }> =
      []
    const runner: PowerShellRunner = {
      run: async (task, environment) => {
        calls.push({ task, environment })
        return JSON.stringify({
          requested: 1,
          closed: 0,
          errors: 0,
          reason: 'Undo skipped: the process start time changed.'
        })
      }
    }
    const adapter = new WindowsSystemAdapter(runner, undefined, randomUUID, undefined, () => [])

    await expect(
      adapter.closeAppInstance('notepad', 3210, {
        executablePath: 'C:\\Windows\\System32\\notepad.exe',
        processStartTime: '2026-01-02T03:04:05.000Z'
      })
    ).rejects.toThrow('Undo skipped: the process start time changed.')
    expect(calls[0]?.task).toBe('close-app')
  })

  it('keeps PowerShell scripts fixed, uses environment inputs, and enforces a timeout', async () => {
    const invocations: Array<{
      file: string
      args: string[]
      timeout?: number
      environment?: NodeJS.ProcessEnv
    }> = []
    const execute = async (
      file: string,
      args: string[],
      options: {
        timeout?: number
        env?: NodeJS.ProcessEnv
      }
    ): Promise<{ stdout: string; stderr: string }> => {
      invocations.push({
        file,
        args,
        timeout: options.timeout,
        environment: options.env
      })
      return { stdout: '{"percent":73}', stderr: '' }
    }
    const runner = new WindowsPowerShellRunner('win32', execute)
    const controller = new AbortController()
    const maliciousPercent = '73; Invoke-Expression $env:ORBIT_SYSTEM_INJECTION'

    await runner.run('set-volume', { ORBIT_SYSTEM_PERCENT: maliciousPercent }, controller.signal)
    await runner.run(
      'open-app',
      { ORBIT_SYSTEM_APP: 'notepad', ORBIT_SYSTEM_EXECUTABLE: 'notepad.exe' },
      controller.signal
    )

    expect(invocations).toHaveLength(2)
    expect(invocations[0]).toMatchObject({
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', expect.any(String)],
      timeout: 15_000,
      environment: { ORBIT_SYSTEM_PERCENT: maliciousPercent }
    })
    expect(invocations[0]?.args[4]).not.toContain(maliciousPercent)
    expect(invocations[0]?.args[4]).toContain('$env:ORBIT_SYSTEM_PERCENT')
    expect(invocations[1]?.args.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command'
    ])
    expect(invocations[1]?.args[4]).toContain('$env:ORBIT_SYSTEM_APP')
    expect(invocations[1]?.args[4]).toContain('$env:ORBIT_SYSTEM_EXECUTABLE')
  })

  it('targets app processes by PID and rechecks protected system/Orbit processes', async () => {
    const invocations: string[][] = []
    const runner = new WindowsPowerShellRunner('win32', async (_file, args) => {
      invocations.push(args)
      return { stdout: '{}', stderr: '' }
    })
    await runner.run('close-app')
    await runner.run('close-all-apps', { ORBIT_SYSTEM_PROTECTED_PIDS: '1234,5678' })

    const closeAppScript = invocations[0]?.[4] ?? ''
    const closeAllScript = invocations[1]?.[4] ?? ''
    expect(closeAppScript).toContain('[Diagnostics.Process]::GetProcessById')
    expect(closeAppScript).toContain('$process.CloseMainWindow()')
    expect(closeAppScript).not.toContain('Stop-Process')
    expect(closeAppScript).toContain('$targetIds')
    expect(closeAppScript).toContain('$env:ORBIT_SYSTEM_EXPECTED_START')
    expect(closeAppScript).toContain('$env:ORBIT_SYSTEM_EXPECTED_PATH')
    expect(closeAppScript).toContain('Undo skipped: the process start time changed.')
    expect(closeAppScript.indexOf('Undo skipped: the process start time changed.')).toBeLessThan(
      closeAppScript.indexOf('$process.CloseMainWindow()')
    )
    expect(closeAllScript).toContain('[Diagnostics.Process]::GetProcessById')
    expect(closeAllScript).toContain('[Security.Principal.WindowsIdentity]::GetCurrent().Name')
    expect(closeAllScript).toContain('$protectedPids')
    expect(closeAllScript).toContain("'explorer'")
    expect(closeAllScript).toContain("'lsass'")
    expect(closeAllScript).toContain("'Orbit'")
    expect(invocations[0]?.[4]).toContain('$executables[$app] -cne $env:ORBIT_SYSTEM_EXECUTABLE')
  })

  it('shows policy actions and records undo results in the hash-chained Timeline', async () => {
    const undoJournal = new InMemoryUndoJournal()
    const entryId = randomUUID()
    const taskId = randomUUID()
    undoJournal.record({
      id: entryId,
      taskId,
      actionId: 'system.open-app',
      description: 'Open an app',
      undo: async () => {}
    })
    store.appendAuditEntry('policy.action', {
      toolId: 'system',
      actionId: 'open-app',
      taskId,
      tier: 1,
      outcome: 'succeeded',
      actionName: 'Open an app',
      denialReason: null,
      actionHash: 'abc'
    })
    const timeline = new TimelineService(store, undoJournal, createFakeAdapter())

    expect(timeline.getTimeline()).toMatchObject({
      entries: [{ toolId: 'system', actionName: 'Open an app', outcome: 'succeeded' }],
      undoEntries: [{ id: entryId, taskId, actionId: 'system.open-app' }]
    })
    await timeline.undo(entryId)

    const updatedTimeline = timeline.getTimeline()
    expect(updatedTimeline.entries[0]).toMatchObject({
      toolId: 'undo',
      actionName: 'Undo system.open-app',
      outcome: 'undo-succeeded'
    })
    expect(updatedTimeline.undoEntries).toEqual([])
    expect(store.verifyAuditLog().valid).toBe(true)
  })

  it('fails explicitly when PowerShell actions are requested off Windows', async () => {
    await expect(new WindowsPowerShellRunner('linux').run('get-volume')).rejects.toThrow(
      'available only on Windows'
    )
  })
})

function createRuntime(
  store: LocalStore,
  adapter: SystemAdapter,
  approve = true
): {
  loader: ToolPluginLoader
  adapter: SystemAdapter
  undoJournal: InMemoryUndoJournal
  approvals: Array<{ tier: number; actionId: string }>
  auditEntries: PolicyAuditEntry[]
} {
  const registry = new ToolManifestRegistry()
  const queue = new PersistentJobQueue(store)
  const tools = createSystemTools(adapter)
  const loader = new ToolPluginLoader(registry, queue)
  for (const manifest of tools.manifests) loader.registerPlugin(manifest, tools.handlers)
  loader.seal()
  const approvals: Array<{ tier: number; actionId: string }> = []
  const auditEntries: PolicyAuditEntry[] = []
  const undoJournal = new InMemoryUndoJournal()
  const policy = new PolicyEngine({
    manifests: registry,
    approvals: {
      requestApproval: async (input) => {
        approvals.push({ tier: input.tier, actionId: input.actionId })
        return approve ? { approved: true } : { approved: false, reason: 'approval_denied' }
      },
      cancelPending: () => {}
    },
    authorizePermission: async () => true,
    audit: {
      record: (entry) => {
        auditEntries.push(entry)
      }
    },
    undoJournal,
    killSwitch: new KillSwitch(),
    createId: randomUUID
  })
  loader.setPolicyEngine(policy)
  return { loader, adapter, undoJournal, approvals, auditEntries }
}

function createFakeAdapter(): SystemAdapter {
  return {
    runDiagnostics: vi.fn(async () => ({
      checkedAt: new Date().toISOString(),
      audio: { status: 'available', message: 'Audio available.' },
      brightness: { status: 'available', message: 'Brightness available.' },
      clipboard: { status: 'unavailable', message: 'disabled' },
      appControl: { status: 'available', message: 'App control available.' }
    })),
    openApp: vi.fn(async () => ({
      pid: 4321,
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      processStartTime: '2026-01-02T03:04:05.000Z'
    })),
    closeApp: vi.fn(async () => ({ requested: 1, closed: 1, errors: 0 })),
    closeAppInstance: vi.fn(async () => {}),
    focusApp: vi.fn(async () => ({ previousWindow: 123 })),
    restoreFocus: vi.fn(async () => {}),
    closeAllApps: vi.fn(async () => ({ requested: 3, closed: 2, errors: 0 })),
    getVolume: vi.fn(async () => 55),
    setVolume: vi.fn(async () => 55),
    getBrightness: vi.fn(async () => 68),
    setBrightness: vi.fn(async () => 68),
    setDarkMode: vi.fn(async () => ({
      previousAppsUseLightTheme: true,
      previousSystemUsesLightTheme: false
    })),
    restoreDarkMode: vi.fn(async () => {}),
    getClipboardHistory: vi.fn(async () => ({
      available: false,
      reason: 'not_supported',
      items: []
    })),
    captureScreenshot: vi.fn(async () => ({
      id: randomUUID(),
      capturedAt: new Date().toISOString(),
      width: 100,
      height: 100
    })),
    listScreenshots: () => [],
    getScreenshotDataUrl: () => null
  }
}
