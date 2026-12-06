import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { removeDirectoryWithRetry } from './test-cleanup'
import type {
  CodeCliInvocation,
  DetectedCodeCli
} from '../../src/main/tools/code-agent/cli-adapter'
import { KillSwitch } from '../../src/main/policy/kill-switch'
import {
  CodeAgentProcessRunner,
  isProcessIdentityMatch,
  PINNED_LAUNCHER_SHA256
} from '../../src/main/tools/code-agent/process-runner'
import { CodeAgentCliBundleManager } from '../../src/main/tools/code-agent/cli-bundle-manager'

const isWindows = process.platform === 'win32'
const repoRoot = process.cwd()
const launcherPath = join(repoRoot, 'build', 'native', 'OrbitLauncher.exe')
const compilerPath = join(
  process.env['WINDIR'] ?? 'C:\\Windows',
  'Microsoft.NET',
  'Framework64',
  'v4.0.30319',
  'csc.exe'
)
const fakeSource = join(repoRoot, 'tests', 'fakes', 'launcher-fake-cli.cs')
const profileHelperSource = join(repoRoot, 'tests', 'fakes', 'appcontainer-profile.cs')
let root = ''
let sourceCli = ''
let fakeCli = ''
let profileHelper = ''
const runners: CodeAgentProcessRunner[] = []
const createdProfiles: string[] = []

beforeAll(() => {
  if (!isWindows) return
  root = mkdtempSync(join(tmpdir(), 'orbit-restricted-runner-'))
  sourceCli = join(root, 'source')
  mkdirSync(sourceCli)
  fakeCli = join(sourceCli, 'FakeCli.exe')
  profileHelper = join(root, 'AppContainerProfileHelper.exe')
  execFileSync(
    compilerPath,
    ['/nologo', '/target:exe', '/platform:x64', `/out:${fakeCli}`, fakeSource],
    {
      stdio: 'pipe',
      windowsHide: true
    }
  )
  execFileSync(
    compilerPath,
    ['/nologo', '/target:exe', '/platform:x64', `/out:${profileHelper}`, profileHelperSource],
    { stdio: 'pipe', windowsHide: true }
  )
})

afterAll(async () => {
  await Promise.all(runners.map((runner) => runner.dispose()))
  for (const profile of createdProfiles) {
    execFileSync(profileHelper, ['delete', profile], { stdio: 'ignore', windowsHide: true })
  }
  if (root && existsSync(root)) await removeDirectoryWithRetry(root)
})

describe.skipIf(!isWindows)('restricted Code Agent process runner', { timeout: 60_000 }, () => {
  it('denies outside writes, profile reads, and writes to the read-only CLI bundle', async () => {
    const task = await createTask()
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const outsidePath = join(root, 'outside.txt')
    const outsideWrite = await task.runner.run(makeRequest(task, ['write-outside', outsidePath]))
    expect(outsideWrite.stdout.toString()).toBe('outside-write-denied')
    expect(existsSync(outsidePath)).toBe(false)
    expect(readDirectorySddl(task.workspace)).toBe(workspaceAclBefore)

    const profileFolder = join(homedir(), `orbit-profile-canary-${randomUUID()}`)
    const profileFile = join(profileFolder, 'canary.txt')
    mkdirSync(profileFolder)
    writeFileSync(profileFile, 'profile-secret-canary')
    try {
      const read = await task.runner.run(makeRequest(task, ['read-file', profileFile]))
      expect(read.stdout.toString()).toBe('read-denied')
    } finally {
      await removeDirectoryWithRetry(profileFolder)
    }

    const cliTaskId = randomUUID()
    const writeCli = await task.runner.run(
      makeRequest(
        task,
        [
          'write-path',
          join(task.managedRoot, 'adapters', task.adapterId, cliTaskId, 'runtime', 'blocked.txt')
        ],
        { taskId: cliTaskId }
      )
    )
    expect(writeCli.stdout.toString()).toBe('write-denied')
  })

  it('starts with an allowlisted environment and enforces the stdout byte cap', async () => {
    process.env['ORBIT_TEST_ONLY_SECRET'] = 'must-not-reach-child'
    try {
      const task = await createTask()
      const secret = await task.runner.run(
        makeRequest(task, ['read-env', 'ORBIT_TEST_ONLY_SECRET'])
      )
      expect(secret.stdout.toString()).toBe('env-absent')

      const flood = await task.runner.run(
        makeRequest(task, ['flood', '1000000'], {
          maxStdoutBytes: 4096
        })
      )
      expect(flood.outcome).toBe('output_limit')
      expect(flood.stdout.byteLength).toBe(4096)
    } finally {
      delete process.env['ORBIT_TEST_ONLY_SECRET']
    }
  })

  it('kills a hanging CLI at the configured timeout', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const running = task.runner.run(makeRequest(task, ['hang'], { taskId, timeoutMs: 300 }))
    const sid = await waitForProfileSid(taskId)
    const result = await running
    expect(result.outcome).toBe('timeout')
    expectNoTaskResidue(task, taskId, result.pid, sid, workspaceAclBefore)
  })

  it('cleans the profile, container ACLs, and process after normal completion', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const releasePath = join(task.workspace, 'release-cli.txt')
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const running = task.runner.run(makeRequest(task, ['wait-file', releasePath], { taskId }))
    const sid = await waitForProfileSid(taskId)
    const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
    await waitForSidAce(task.workspace, sid)
    expect(hasSidAce(task.workspace, sid)).toBe(true)
    expect(hasSidAce(cliRoot, sid)).toBe(true)
    writeFileSync(releasePath, 'finish')
    const result = await running
    expect(result.outcome).toBe('exited')
    expectNoTaskResidue(task, taskId, result.pid, sid, workspaceAclBefore)
  })

  it('cancels the launcher job and kills a detached grandchild', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const laterMarker = join(task.workspace, 'grandchild-later.txt')
    const running = task.runner.run(
      makeRequest(task, ['spawn-grandchild', laterMarker], { taskId })
    )
    const pidFile = `${laterMarker}.pid`
    await waitForFile(pidFile)
    const grandchildPid = Number(readFileSync(pidFile, 'utf8'))
    const sid = await waitForProfileSid(taskId)
    await task.runner.cancel(taskId)
    const result = await running
    expect(result.outcome).toBe('cancelled')
    expectNoTaskResidue(task, taskId, result.pid, sid, workspaceAclBefore)
    await waitForCondition(
      () => !isWindowsProcessRunning(grandchildPid),
      10_000,
      'detached grandchild process to exit'
    )
    expect(existsSync(laterMarker)).toBe(false)
  })

  it('stops writes when cancelled during a write loop and blocks duplicate starts', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const writePath = join(task.workspace, 'write-loop.txt')
    const running = task.runner.run(makeRequest(task, ['write-loop', writePath], { taskId }))
    await waitForFile(writePath)
    await expect(task.runner.run(makeRequest(task, ['hang'], { taskId }))).rejects.toThrow(
      'already running'
    )
    await task.runner.cancel(taskId)
    const result = await running
    expect(result.outcome).toBe('cancelled')
    const stoppedAt = statSync(writePath).size
    await waitForStableFileSize(writePath, 300, 10_000)
    expect(statSync(writePath).size).toBe(stoppedAt)
  })

  it('cancels a running task when the kill switch is engaged', async () => {
    const killSwitch = new KillSwitch()
    const task = await createTask(PINNED_LAUNCHER_SHA256, killSwitch)
    const taskId = randomUUID()
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const writePath = join(task.workspace, 'kill-switch-write.txt')
    const running = task.runner.run(makeRequest(task, ['write-loop', writePath], { taskId }))
    await waitForFile(writePath)
    const sid = await waitForProfileSid(taskId)
    killSwitch.engage()
    const result = await running
    expect(result.outcome).toBe('cancelled')
    expectNoTaskResidue(task, taskId, result.pid, sid, workspaceAclBefore)
    await expect(task.runner.run(makeRequest(task, ['hang']))).rejects.toThrow(
      'blocked by the kill switch'
    )
  })

  it('denies CLI writes to its own staged executable and restores the bundle ACL', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const readyPath = join(task.workspace, 'self-write-attempted.txt')
    const releasePath = join(task.workspace, 'release-self-write-check.txt')
    const running = task.runner.run(
      makeRequest(task, ['modify-self-hold', readyPath, releasePath], { taskId })
    )
    try {
      const sid = await waitForProfileSid(taskId)
      await waitForFile(readyPath)
      await waitForSidAce(cliRoot, sid)
      const permissions = readSidPermissions(cliRoot, sid)
      expect(permissions).toContain('Allow:ReadAndExecute')
      expect(permissions).not.toMatch(
        /WriteData|WriteAttributes|Delete|ChangePermissions|TakeOwnership/
      )
      writeFileSync(releasePath, 'release')
      const result = await running
      expect(result.stdout.toString()).toBe('self-write-denied')
      expectNoTaskResidue(task, taskId, result.pid, sid, workspaceAclBefore)
    } finally {
      writeFileSync(releasePath, 'release')
      await running.catch(() => undefined)
    }
  })

  it('rejects a staged CLI binary modified before its next pre-launch hash check', async () => {
    const task = await createTask(PINNED_LAUNCHER_SHA256, undefined, {
      beforeBundleIntegrityCheck: (bundleRoot) => {
        writeFileSync(join(bundleRoot, 'runtime', 'FakeCli.exe'), 'tampered staged executable')
      }
    })
    await expect(task.runner.run(makeRequest(task, ['exit']))).rejects.toThrow(
      'staged CLI bundle integrity check failed'
    )
    expect(task.audit.some((event) => event.action === 'start')).toBe(false)
  })

  it('launches the verified private copy if the source launcher is swapped before spawn', async () => {
    const sourcePath = join(root, `launcher-source-${randomUUID()}.exe`)
    const originalBytes = readFileSync(launcherPath)
    copyFileSync(launcherPath, sourcePath)
    let stagingSwapBlocked = false
    const task = await createTask(PINNED_LAUNCHER_SHA256, undefined, {
      launcherPath: sourcePath,
      beforeLauncherSpawn: (stagedPath) => {
        try {
          renameSync(stagedPath, `${stagedPath}.swapped`)
        } catch {
          stagingSwapBlocked = true
        }
        writeFileSync(sourcePath, 'swapped after verification')
      }
    })
    try {
      const result = await task.runner.run(makeRequest(task, ['exit']))
      expect(result.stdout.toString()).toBe('fake-cli-complete')
      expect(stagingSwapBlocked).toBe(true)
    } finally {
      writeFileSync(sourcePath, originalBytes)
      await removeDirectoryWithRetry(sourcePath)
    }
  })

  it('rejects malformed, oversized, and unknown-field launcher requests', async () => {
    const cases = [
      '{not-json}\n',
      `${' '.repeat(1024 * 1024 + 1)}\n`,
      '{"operation":"sweep","managedRoot":"C:\\\\invalid","stateRoot":"C:\\\\invalid","unexpected":true}\n'
    ]
    for (const input of cases) {
      const result = await runRawLauncher(input)
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: 'result',
          outcome: 'error',
          code: 'REQUEST_INVALID'
        })
      )
    }
  })

  it('refuses launcher hash mismatch before spawning anything', async () => {
    const task = await createTask('0'.repeat(64))
    await expect(task.runner.run(makeRequest(task, ['read-env', 'PATH']))).rejects.toThrow(
      'integrity check failed'
    )
    expect(task.audit.some((event) => event.action === 'start')).toBe(false)
  })

  it('refuses to start when AppContainer creation fails', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const profile = `Orbit-Code-Agent-${taskId}`
    execFileSync(profileHelper, ['create', profile], { stdio: 'ignore', windowsHide: true })
    createdProfiles.push(profile)
    await expect(task.runner.run(makeRequest(task, ['hang'], { taskId }))).rejects.toThrow(
      'APPCONTAINER_CREATE_FAILED'
    )
    expect(task.audit.find((event) => event.action === 'cleanup')?.cleanupOk).toBe(true)
  })

  it('denies DNS, TCP, loopback, and UDP attempts in the capability-free container', async () => {
    const server = createServer()
    const udpServer = createSocket('udp4')
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Loopback test server did not bind.')
    await new Promise<void>((resolve, reject) => {
      udpServer.once('error', reject)
      udpServer.bind(address.port, '127.0.0.1', resolve)
    })
    udpServer.on('message', (message, remote) =>
      udpServer.send(message, remote.port, remote.address)
    )
    try {
      const task = await createTask()
      const result = await task.runner.run(
        makeRequest(task, ['network', 'orbit-test.invalid', '127.0.0.1', String(address.port)], {
          timeoutMs: 8000
        })
      )
      expect(result.stdout.toString()).toBe('dns-denied|tcp-denied|udp-denied')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await new Promise<void>((resolve) => udpServer.close(() => resolve()))
    }
  }, 15_000)

  it('uses process creation time to distinguish reused PIDs', () => {
    expect(
      isProcessIdentityMatch({ pid: 1234, creationTime: '100' }, { pid: 1234, creationTime: 100 })
    ).toBe(true)
    expect(
      isProcessIdentityMatch({ pid: 1234, creationTime: '100' }, { pid: 1234, creationTime: '101' })
    ).toBe(false)
  })

  it('does not terminate a different process when an orphan PID has been reused', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const profile = `Orbit-Code-Agent-${taskId}`
    execFileSync(profileHelper, ['create', profile], { stdio: 'ignore', windowsHide: true })
    const workspace = join(task.managedRoot, 'tasks', taskId)
    const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
    mkdirSync(workspace, { recursive: true })
    mkdirSync(cliRoot, { recursive: true })
    const markerPath = join(task.stateRoot, `${taskId}.json`)
    writeFileSync(
      markerPath,
      JSON.stringify({
        profile,
        workspace,
        cliRoot,
        managedRoot: task.managedRoot,
        workspaceSddl: readDirectorySddl(workspace),
        cliSddl: readDirectorySddl(cliRoot),
        pid: process.pid,
        creationTime: 1
      })
    )

    await expect(task.runner.sweepOrphans()).resolves.toBe(1)
    expect(isWindowsProcessRunning(process.pid)).toBe(true)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('cleans legacy profiles, grants, CLI bundles, and launcher staging after rename', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const profile = `${formerProductName()}-Code-Agent-${taskId}`
    execFileSync(profileHelper, ['create', profile], { stdio: 'ignore', windowsHide: true })
    createdProfiles.push(profile)
    const containerSid = readProfileSid(profile)
    const workspace = join(task.managedRoot, 'tasks', taskId)
    const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
    const launcherStage = join(task.managedRoot, 'launcher-staging', 'verified-legacy')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(cliRoot, { recursive: true })
    mkdirSync(launcherStage, { recursive: true })
    writeFileSync(join(launcherStage, 'OrbitLauncher.exe'), 'stale launcher')
    const workspaceAclBefore = readDirectorySddl(workspace)
    const cliAclBefore = readDirectorySddl(cliRoot)
    execFileSync(profileHelper, ['grant', workspace, containerSid], {
      stdio: 'ignore',
      windowsHide: true
    })
    execFileSync(profileHelper, ['grant', cliRoot, containerSid], {
      stdio: 'ignore',
      windowsHide: true
    })
    const markerPath = join(task.stateRoot, `${taskId}.json`)
    writeFileSync(
      markerPath,
      JSON.stringify({
        profile,
        workspace,
        cliRoot,
        managedRoot: task.managedRoot,
        workspaceSddl: workspaceAclBefore,
        cliSddl: cliAclBefore,
        pid: 0,
        creationTime: 0
      })
    )

    await expect(task.runner.sweepLegacyOrphans(task.managedRoot, task.stateRoot)).resolves.toBe(1)
    expect(existsSync(markerPath)).toBe(false)
    expect(readDirectorySddl(workspace)).toBe(workspaceAclBefore)
    expect(hasSidAce(workspace, containerSid)).toBe(false)
    expectProfileAbsent(profile)
    expect(existsSync(cliRoot)).toBe(false)
    expect(existsSync(launcherStage)).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['mismatched', 'another-managed-root']
  ])(
    'rejects a legacy cleanup marker with a %s managed root without deleting its profile',
    async (_kind, managedRootValue) => {
      const task = await createTask()
      const taskId = randomUUID()
      const profile = `${formerProductName()}-Code-Agent-${taskId}`
      execFileSync(profileHelper, ['create', profile], { stdio: 'ignore', windowsHide: true })
      createdProfiles.push(profile)
      const workspace = join(task.managedRoot, 'tasks', taskId)
      const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
      mkdirSync(workspace, { recursive: true })
      mkdirSync(cliRoot, { recursive: true })
      const workspaceAclBefore = readDirectorySddl(workspace)
      const cliAclBefore = readDirectorySddl(cliRoot)
      const marker: Record<string, unknown> = {
        profile,
        workspace,
        cliRoot,
        workspaceSddl: workspaceAclBefore,
        cliSddl: cliAclBefore,
        pid: 0,
        creationTime: 0
      }
      if (managedRootValue === 'another-managed-root') {
        marker['managedRoot'] = task.workspaceRoot
      } else if (managedRootValue !== undefined) {
        marker['managedRoot'] = managedRootValue
      }
      const markerPath = join(task.stateRoot, `${taskId}.json`)
      writeFileSync(markerPath, JSON.stringify(marker))

      await expect(task.runner.sweepOrphans()).rejects.toThrow('Launcher orphan sweep failed:')
      expect(existsSync(markerPath)).toBe(true)
      expect(readProfileSid(profile)).toBeTruthy()
      expect(readDirectorySddl(workspace)).toBe(workspaceAclBefore)
      expect(readDirectorySddl(cliRoot)).toBe(cliAclBefore)
    }
  )

  it('sweeps an orphan marker after a simulated launcher crash', async () => {
    const task = await createTask()
    const taskId = randomUUID()
    const bundle = await new CodeAgentCliBundleManager(task.managedRoot).prepare({
      adapterId: task.adapterId,
      taskId,
      executablePath: fakeCli,
      prefixArguments: []
    })
    const marker = join(task.stateRoot, `${taskId}.json`)
    const laterMarker = join(task.workspace, 'orphan-grandchild-later.txt')
    const workspaceAclBefore = readDirectorySddl(task.workspace)
    const cliAclBefore = readDirectorySddl(bundle.rootPath)
    const request = {
      operation: 'run',
      taskId,
      executable: bundle.executablePath,
      args: ['spawn-grandchild', laterMarker],
      workspace: task.workspace,
      cliRoot: bundle.rootPath,
      managedRoot: task.managedRoot,
      stateRoot: task.stateRoot,
      envAllowlist: [],
      env: {},
      timeoutMs: 15000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      maxMemoryBytes: 134217728,
      maxProcesses: 4
    }
    const child = spawn(launcherPath, [], {
      shell: false,
      windowsHide: true,
      env: {
        SystemRoot: process.env['SystemRoot'],
        PATH: `${process.env['SystemRoot']}\\System32`
      },
      stdio: ['pipe', 'pipe', 'ignore']
    })
    let pending = ''
    const started = new Promise<void>((resolveStarted, rejectStarted) => {
      child.once('error', rejectStarted)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        pending += chunk
        const parts = pending.split(/\r?\n/)
        pending = parts.pop() ?? ''
        for (const line of parts) {
          if (!line) continue
          const event: unknown = JSON.parse(line)
          if (typeof event === 'object' && event && 'type' in event && event.type === 'started') {
            resolveStarted()
          } else if (
            typeof event === 'object' &&
            event &&
            'type' in event &&
            event.type === 'result'
          ) {
            rejectStarted(new Error(JSON.stringify(event)))
          }
        }
      })
    })
    child.stdin.write(`${JSON.stringify(request)}\n`)
    try {
      await waitForPromise(started, 60_000, 'Launcher did not start the fake CLI.')
      await waitForFile(`${laterMarker}.pid`)
      const grandchildPid = Number(readFileSync(`${laterMarker}.pid`, 'utf8'))
      const profile = `Orbit-Code-Agent-${taskId}`
      const containerSid = readProfileSid(profile)
      child.kill()
      await new Promise<void>((resolveClose) => child.once('close', () => resolveClose()))
      expect(existsSync(marker)).toBe(true)
      const markerData = JSON.parse(readFileSync(marker, 'utf8')) as { pid: number }
      const removed = await task.runner.sweepOrphans()
      expect(removed).toBeGreaterThanOrEqual(1)
      expect(existsSync(marker)).toBe(false)
      expect(readDirectorySddl(task.workspace)).toBe(workspaceAclBefore)
      expect(readDirectorySddl(bundle.rootPath)).toBe(cliAclBefore)
      expect(hasSidAce(task.workspace, containerSid)).toBe(false)
      expect(hasSidAce(bundle.rootPath, containerSid)).toBe(false)
      expectProfileAbsent(profile)
      expect(isWindowsProcessRunning(grandchildPid)).toBe(false)
      expect(isWindowsProcessRunning(markerData.pid)).toBe(false)
      await waitForCondition(
        () => !isWindowsProcessRunning(grandchildPid),
        10_000,
        'detached grandchild process to exit'
      )
      expect(existsSync(laterMarker)).toBe(false)
    } finally {
      if (!child.killed) child.kill()
      await bundle.dispose()
    }
  }, 20_000)
})

interface TestTask {
  adapterId: string
  managedRoot: string
  workspaceRoot: string
  workspace: string
  stateRoot: string
  runner: CodeAgentProcessRunner
  audit: Array<{ action: string; cleanupOk?: boolean }>
}

async function createTask(
  expectedHash = PINNED_LAUNCHER_SHA256,
  killSwitch?: KillSwitch,
  hooks: {
    launcherPath?: string
    beforeLauncherSpawn?: (stagedPath: string) => void
    beforeBundleIntegrityCheck?: (bundleRoot: string) => void
  } = {}
): Promise<TestTask> {
  const taskRoot = join(root, randomUUID())
  const managedRoot = join(taskRoot, 'managed')
  const workspaceRoot = join(managedRoot, 'tasks')
  const workspace = join(workspaceRoot, randomUUID())
  const stateRoot = join(managedRoot, 'state')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(stateRoot, { recursive: true })
  const audit: TestTask['audit'] = []
  const runner = new CodeAgentProcessRunner({
    managedRoot,
    workspaceRoot,
    stateRoot,
    launcherPath: hooks.launcherPath ?? launcherPath,
    expectedLauncherSha256: expectedHash,
    killSwitch,
    beforeLauncherSpawn: hooks.beforeLauncherSpawn,
    beforeBundleIntegrityCheck: hooks.beforeBundleIntegrityCheck,
    onAudit: (event) => {
      audit.push(event)
    }
  })
  runners.push(runner)
  const adapterId = 'fake-cli'
  return { adapterId, managedRoot, workspaceRoot, workspace, stateRoot, runner, audit }
}

function makeRequest(
  task: TestTask,
  args: string[],
  overrides: { taskId?: string; timeoutMs?: number; maxStdoutBytes?: number } = {}
): {
  taskId?: string
  detectedCli: DetectedCodeCli
  invocation: CodeCliInvocation
  prefixArguments: string[]
  workspacePath: string
  timeoutMs?: number
  maxStdoutBytes?: number
} {
  return {
    taskId: overrides.taskId,
    detectedCli: {
      adapterId: task.adapterId,
      displayName: 'Fake CLI',
      commandPath: fakeCli,
      executablePath: fakeCli,
      prefixArguments: [],
      version: 'test',
      versionSource: 'unavailable-without-execution',
      networkMode: 'offline-capable',
      launchable: true
    },
    invocation: {
      adapterId: task.adapterId,
      executablePath: fakeCli,
      args,
      networkMode: 'offline-capable'
    },
    prefixArguments: [],
    workspacePath: task.workspace,
    timeoutMs: overrides.timeoutMs,
    maxStdoutBytes: overrides.maxStdoutBytes
  }
}

async function waitForFile(path: string): Promise<void> {
  await waitForCondition(() => existsSync(path), 30_000, `file ${path}`)
}

function readDirectorySddl(path: string): string {
  return execFileSync(profileHelper, ['acl', path], {
    encoding: 'utf8',
    windowsHide: true
  }).trim()
}

function readProfileSid(profile: string): string {
  return execFileSync(profileHelper, ['sid', profile], {
    encoding: 'utf8',
    windowsHide: true
  }).trim()
}

function formerProductName(): string {
  return String.fromCharCode(77, 97, 121, 97)
}

async function waitForProfileSid(taskId: string): Promise<string> {
  const profile = `Orbit-Code-Agent-${taskId}`
  let sid = ''
  await waitForCondition(
    () => {
      try {
        sid = readProfileSid(profile)
        return sid.length > 0
      } catch {
        return false
      }
    },
    30_000,
    `AppContainer profile ${profile}`
  )
  return sid
}

async function waitForSidAce(path: string, sid: string): Promise<void> {
  await waitForCondition(
    () => existsSync(path) && hasSidAce(path, sid),
    30_000,
    `container SID ACL on ${path}`
  )
}

async function waitForCondition(
  condition: () => boolean,
  timeoutMs: number,
  description: string
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (condition()) return
    await delay(25)
  }
  throw new Error(`Timed out waiting for ${description}.`)
}

async function waitForStableFileSize(
  path: string,
  stableForMs: number,
  timeoutMs: number
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  let previousSize = statSync(path).size
  let stableSince = performance.now()
  while (performance.now() < deadline) {
    await delay(25)
    const currentSize = statSync(path).size
    if (currentSize !== previousSize) {
      previousSize = currentSize
      stableSince = performance.now()
    } else if (performance.now() - stableSince >= stableForMs) {
      return
    }
  }
  throw new Error(`File size did not remain stable for ${stableForMs} ms: ${path}`)
}

async function waitForPromise(
  promise: Promise<void>,
  timeoutMs: number,
  message: string
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function hasSidAce(path: string, sid: string): boolean {
  return (
    execFileSync(profileHelper, ['has-ace', path, sid], {
      encoding: 'utf8',
      windowsHide: true
    }).trim() === 'true'
  )
}

function readSidPermissions(path: string, sid: string): string {
  return execFileSync(profileHelper, ['permissions', path, sid], {
    encoding: 'utf8',
    windowsHide: true
  })
}

function expectProfileAbsent(profile: string): void {
  execFileSync(profileHelper, ['assert-absent', profile], {
    stdio: 'ignore',
    windowsHide: true
  })
}

function expectNoTaskResidue(
  task: TestTask,
  taskId: string,
  pid: number,
  sid: string,
  workspaceAclBefore: string
): void {
  expectProfileAbsent(`Orbit-Code-Agent-${taskId}`)
  expect(hasSidAce(task.workspace, sid)).toBe(false)
  expect(readDirectorySddl(task.workspace)).toBe(workspaceAclBefore)
  const cliRoot = join(task.managedRoot, 'adapters', task.adapterId, taskId)
  if (existsSync(cliRoot)) expect(hasSidAce(cliRoot, sid)).toBe(false)
  expect(isWindowsProcessRunning(pid)).toBe(false)
}

async function runRawLauncher(
  input: string
): Promise<{ events: unknown[]; exitCode: number | null }> {
  const child = spawn(launcherPath, [], {
    shell: false,
    windowsHide: true,
    env: { SystemRoot: process.env['SystemRoot'], PATH: `${process.env['SystemRoot']}\\System32` },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    output += chunk
  })
  child.stdin.end(input)
  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (code) => resolveExit(code))
  })
  const events = output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown)
  return { events, exitCode }
}

function isWindowsProcessRunning(pid: number): boolean {
  try {
    execFileSync(profileHelper, ['running', String(pid)], { stdio: 'ignore', windowsHide: true })
    return false
  } catch {
    return true
  }
}
