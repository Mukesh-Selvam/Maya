import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm
} from 'node:fs/promises'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CodeCliInvocation, DetectedCodeCli } from './cli-adapter'
import { CodeAgentCliBundleManager, type CodeAgentCliBundle } from './cli-bundle-manager'
import type { KillSwitch } from '../../policy/kill-switch'
import { CODE_AGENT_LIMITS } from '../../../shared/code-agent'

export const PINNED_LAUNCHER_SHA256 =
  '02c02691e267345c737d6be32003fa821324eb7d27d768c9318d40bec77abf23'

const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: CODE_AGENT_LIMITS.timeoutMs,
  maxStdoutBytes: CODE_AGENT_LIMITS.maxOutputBytes,
  maxStderrBytes: CODE_AGENT_LIMITS.maxOutputBytes,
  maxMemoryBytes: CODE_AGENT_LIMITS.maxMemoryBytes,
  maxProcesses: 16
})

const MAX_LAUNCHER_LINE_BYTES = 6 * 1024 * 1024

export interface CodeAgentTaskRequest {
  taskId?: string
  detectedCli: DetectedCodeCli
  invocation: CodeCliInvocation
  prefixArguments: readonly string[]
  workspacePath: string
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  maxMemoryBytes?: number
  maxProcesses?: number
}

export interface CodeAgentProcessEvent {
  stream: 'stdout' | 'stderr'
  data: Buffer
}

export interface CodeAgentProcessResult {
  taskId: string
  outcome: 'exited' | 'timeout' | 'cancelled' | 'output_limit'
  exitCode: number
  pid: number
  creationTime: string
  stdout: Buffer
  stderr: Buffer
}

export interface CodeAgentAuditEvent {
  action: 'start' | 'cancel' | 'exit' | 'cleanup'
  taskId: string
  adapterId?: string
  outcome?: string
  pid?: number
  creationTime?: string
  exitCode?: number
  cleanupOk?: boolean
  reason?: 'user' | 'kill-switch' | 'timeout' | 'startup'
}

export interface CodeAgentProcessRunnerOptions {
  managedRoot: string
  workspaceRoot: string
  stateRoot: string
  launcherPath: string
  expectedLauncherSha256?: string
  onAudit: (event: CodeAgentAuditEvent) => void | Promise<void>
  onOutput?: (taskId: string, event: CodeAgentProcessEvent) => void
  onStarted?: (taskId: string, process: LauncherStartedEvent) => void
  killSwitch?: KillSwitch
  launcherSpawn?: typeof spawn
  beforeLauncherSpawn?: (stagedPath: string) => void
  beforeBundleIntegrityCheck?: (bundleRoot: string) => void
}

interface VerifiedLauncher {
  path: string
  dispose(): Promise<void>
}

interface LauncherStartedEvent {
  type: 'started'
  pid: number
  creationTime: string
}

interface LauncherResultEvent {
  type: 'result'
  outcome: string
  code?: string
  exitCode?: number
  pid?: number
  creationTime?: string
  timedOut?: boolean
  cancelled?: boolean
  outputLimited?: boolean
  message?: string
}

interface LauncherCleanupEvent {
  type: 'cleanup'
  taskId: string
  ok: boolean
}

interface TaskState {
  child?: ChildProcessWithoutNullStreams
  cancelReason?: CodeAgentAuditEvent['reason']
  cleanupOk?: boolean
  promise: Promise<CodeAgentProcessResult>
}

export class CodeAgentProcessRunner {
  private readonly tasks = new Map<string, TaskState>()
  private readonly bundleManager: CodeAgentCliBundleManager
  private readonly launcherHash: string
  private readonly spawnProcess: typeof spawn
  private readonly unsubscribeKillSwitch?: () => void
  private shuttingDown = false

  constructor(private readonly options: CodeAgentProcessRunnerOptions) {
    this.bundleManager = new CodeAgentCliBundleManager(options.managedRoot)
    this.launcherHash = options.expectedLauncherSha256 ?? PINNED_LAUNCHER_SHA256
    this.spawnProcess = options.launcherSpawn ?? spawn
    this.unsubscribeKillSwitch = options.killSwitch?.subscribe((enabled) => {
      if (enabled) {
        void this.cancelAll('kill-switch').catch((error: unknown) => {
          console.error('Code Agent kill-switch cancellation failed.', error)
        })
      }
    })
  }

  async run(request: CodeAgentTaskRequest): Promise<CodeAgentProcessResult> {
    if (this.shuttingDown) throw new Error('Code Agent process runner is shutting down.')
    if (this.options.killSwitch?.isEnabled)
      throw new Error('Code Agent tasks are blocked by the kill switch.')
    const taskId = request.taskId ?? randomUUID()
    validateTaskId(taskId)
    if (this.tasks.has(taskId))
      throw new Error('A Code Agent task with this identifier is already running.')

    let resolveTask!: (result: CodeAgentProcessResult) => void
    let rejectTask!: (error: Error) => void
    const promise = new Promise<CodeAgentProcessResult>((resolvePromise, rejectPromise) => {
      resolveTask = resolvePromise
      rejectTask = rejectPromise
    })
    const state: TaskState = { promise }
    this.tasks.set(taskId, state)
    void this.execute(taskId, request, state)
      .then(resolveTask, rejectTask)
      .finally(() => {
        if (this.tasks.get(taskId) === state) this.tasks.delete(taskId)
      })
    return promise
  }

  async cancel(taskId: string, reason: CodeAgentAuditEvent['reason'] = 'user'): Promise<void> {
    const task = this.tasks.get(taskId)
    if (!task) return
    if (task.cancelReason) {
      await task.promise.catch(() => undefined)
      return
    }
    task.cancelReason = reason
    if (task.child && !task.child.killed && task.child.stdin.writable) {
      try {
        task.child.stdin.write('{"type":"cancel"}\n')
      } catch {
        task.child.kill()
      }
    }
    const forcedKill = setTimeout(() => {
      if (task.child && !task.child.killed) task.child.kill()
    }, 3000)
    let auditError: unknown
    try {
      try {
        await this.options.onAudit({ action: 'cancel', taskId, reason })
      } catch (error) {
        auditError = error
      }
      await task.promise.catch(() => undefined)
    } finally {
      clearTimeout(forcedKill)
    }
    if (auditError) throw auditError
  }

  async cancelAll(reason: CodeAgentAuditEvent['reason'] = 'kill-switch'): Promise<void> {
    await Promise.all([...this.tasks.keys()].map((taskId) => this.cancel(taskId, reason)))
  }

  async sweepOrphans(): Promise<number> {
    await mkdir(this.options.stateRoot, { recursive: true })
    const request = {
      operation: 'sweep',
      managedRoot: await realpath(this.options.managedRoot),
      stateRoot: await realpath(this.options.stateRoot)
    }
    const output = await this.runLauncherRequest(request)
    const result = output.find((event) => isRecord(event) && event['type'] === 'result')
    if (
      !result ||
      !isRecord(result) ||
      result['outcome'] !== 'swept' ||
      typeof result['removed'] !== 'number'
    ) {
      throw new Error('Launcher orphan sweep returned an invalid result.')
    }
    await this.options.onAudit({
      action: 'cleanup',
      taskId: 'orphan-sweep',
      outcome: 'swept',
      cleanupOk: true
    })
    return result['removed']
  }

  async sweepLegacyOrphans(managedRoot: string, stateRoot: string): Promise<number> {
    if (!isAbsolute(managedRoot) || !isAbsolute(stateRoot)) {
      throw new Error('Legacy Code Agent cleanup roots must be absolute.')
    }

    let resolvedManagedRoot: string
    try {
      const metadata = await lstat(managedRoot)
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error('Legacy Code Agent managed root is not a regular directory.')
      }
      resolvedManagedRoot = await realpath(managedRoot)
    } catch (error) {
      if (isMissingFile(error)) return 0
      throw error
    }

    const expectedStateRoot = join(resolvedManagedRoot, 'state')
    let removed = 0
    try {
      const stateMetadata = await lstat(stateRoot)
      if (!stateMetadata.isDirectory() || stateMetadata.isSymbolicLink()) {
        throw new Error('Legacy Code Agent state root is not a regular directory.')
      }
      const resolvedStateRoot = await realpath(stateRoot)
      if (
        !isInsidePath(resolvedManagedRoot, resolvedStateRoot) ||
        resolve(resolvedStateRoot).toLowerCase() !== resolve(expectedStateRoot).toLowerCase()
      ) {
        throw new Error('Legacy Code Agent state root escapes its managed root.')
      }
      const output = await this.runLauncherRequest({
        operation: 'sweep',
        managedRoot: resolvedManagedRoot,
        stateRoot: resolvedStateRoot
      })
      const result = output.find((event) => isRecord(event) && event['type'] === 'result')
      if (
        !result ||
        !isRecord(result) ||
        result['outcome'] !== 'swept' ||
        typeof result['removed'] !== 'number'
      ) {
        throw new Error('Legacy launcher orphan sweep returned an invalid result.')
      }
      removed = result['removed']
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }

    await removeStaleLauncherStages(resolvedManagedRoot)
    await removeStaleCliBundles(resolvedManagedRoot)
    await this.options.onAudit({
      action: 'cleanup',
      taskId: 'legacy-orphan-sweep',
      outcome: 'swept',
      cleanupOk: true
    })
    return removed
  }

  async dispose(): Promise<void> {
    this.shuttingDown = true
    this.unsubscribeKillSwitch?.()
    await this.cancelAll('kill-switch')
  }

  private async execute(
    taskId: string,
    request: CodeAgentTaskRequest,
    state: TaskState
  ): Promise<CodeAgentProcessResult> {
    let bundle: CodeAgentCliBundle | undefined
    let launcher: VerifiedLauncher | undefined
    let exitAudited = false
    let cleanupAudited = false
    try {
      if (request.invocation.networkMode !== 'offline-capable') {
        throw new Error('Only offline-capable coding CLIs may run in the restricted launcher.')
      }
      if (request.detectedCli.adapterId !== request.invocation.adapterId) {
        throw new Error('The Code Agent invocation does not match the detected adapter.')
      }
      if (request.invocation.executablePath !== request.detectedCli.executablePath) {
        throw new Error('The resolved executable changed after CLI detection.')
      }
      await assertWorkspace(request.workspacePath, this.options.workspaceRoot)
      await mkdir(this.options.stateRoot, { recursive: true })
      const stateRoot = await realpath(this.options.stateRoot)
      const managedRoot = await realpath(this.options.managedRoot)
      bundle = await this.bundleManager.prepare({
        adapterId: request.detectedCli.adapterId,
        taskId,
        executablePath: request.detectedCli.executablePath,
        prefixArguments: request.prefixArguments
      })
      if (
        !request.prefixArguments.every(
          (argument, index) => request.invocation.args[index] === argument
        )
      ) {
        throw new Error('CLI arguments do not match the detected adapter prefix.')
      }
      if (state.cancelReason) throw new Error('Code Agent task cancelled before launch.')
      const requestEnv = buildRequestEnvironment(request)
      const payload = {
        operation: 'run',
        taskId,
        executable: bundle.executablePath,
        args: [
          ...bundle.prefixArguments,
          ...request.invocation.args.slice(request.prefixArguments.length)
        ],
        workspace: await realpath(request.workspacePath),
        cliRoot: await realpath(bundle.rootPath),
        managedRoot,
        stateRoot,
        envAllowlist: [...requestEnv.allowlist],
        env: requestEnv.values,
        timeoutMs: request.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
        maxStdoutBytes: request.maxStdoutBytes ?? DEFAULT_LIMITS.maxStdoutBytes,
        maxStderrBytes: request.maxStderrBytes ?? DEFAULT_LIMITS.maxStderrBytes,
        maxMemoryBytes: request.maxMemoryBytes ?? DEFAULT_LIMITS.maxMemoryBytes,
        maxProcesses: request.maxProcesses ?? DEFAULT_LIMITS.maxProcesses
      }
      if (state.cancelReason) throw new Error('Code Agent task cancelled before launch.')
      launcher = await this.stageVerifiedLauncher()
      this.options.beforeBundleIntegrityCheck?.(bundle.rootPath)
      await bundle.verifyIntegrity()
      this.options.beforeLauncherSpawn?.(launcher.path)
      const child = this.spawnProcess(launcher.path, [], {
        cwd: dirname(launcher.path),
        env: createLauncherEnvironment(request.workspacePath),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      state.child = child
      await this.options.onAudit({
        action: 'start',
        taskId,
        adapterId: request.detectedCli.adapterId
      })
      const protocol = this.consumeProtocol(taskId, child, state, payload)
      const close = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveClose, rejectClose) => {
          child.once('error', rejectClose)
          child.once('close', (code, signal) => resolveClose({ code, signal }))
        }
      )
      const taskTimeout = setTimeout(
        () => {
          state.cancelReason = 'timeout'
          if (state.child && !state.child.killed) state.child.kill()
        },
        (request.timeoutMs ?? DEFAULT_LIMITS.timeoutMs) + 5000
      )
      let protocolResult: { events: unknown[]; stdout: Buffer; stderr: Buffer }
      let closeResult: { code: number | null; signal: NodeJS.Signals | null }
      try {
        ;[protocolResult, closeResult] = await Promise.all([protocol, close])
      } finally {
        clearTimeout(taskTimeout)
      }
      const verified = verifyLauncherResult(taskId, protocolResult.events, closeResult.code)
      if (verified.outcome === 'timeout') {
        await this.options.onAudit({ action: 'cancel', taskId, reason: 'timeout' })
      }
      await this.options.onAudit({
        action: 'exit',
        taskId,
        outcome: verified.outcome,
        pid: verified.pid,
        creationTime: verified.creationTime,
        exitCode: verified.exitCode
      })
      exitAudited = true
      await this.options.onAudit({
        action: 'cleanup',
        taskId,
        outcome: verified.outcome,
        pid: verified.pid,
        creationTime: verified.creationTime,
        cleanupOk: true
      })
      cleanupAudited = true
      return {
        taskId,
        outcome: verified.outcome,
        exitCode: verified.exitCode,
        pid: verified.pid,
        creationTime: verified.creationTime,
        stdout: protocolResult.stdout,
        stderr: protocolResult.stderr
      }
    } catch (error) {
      if (state.child && !state.child.killed) state.child.kill()
      if (!exitAudited) {
        await this.options.onAudit({
          action: 'exit',
          taskId,
          outcome: 'error',
          reason: state.cancelReason ?? 'startup'
        })
      }
      if (!cleanupAudited) {
        await this.options.onAudit({
          action: 'cleanup',
          taskId,
          outcome: 'error',
          cleanupOk: state.cleanupOk ?? false
        })
      }
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      try {
        await bundle?.dispose()
      } finally {
        await launcher?.dispose()
      }
    }
  }

  private async consumeProtocol(
    taskId: string,
    child: ChildProcessWithoutNullStreams,
    state: TaskState,
    request: object
  ): Promise<{ events: unknown[]; stdout: Buffer; stderr: Buffer }> {
    const events: unknown[] = []
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let bufferedLine = ''
    let rejectProtocol!: (error: Error) => void
    const protocolFailure = new Promise<never>((_, reject) => {
      rejectProtocol = reject
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      bufferedLine += chunk
      if (Buffer.byteLength(bufferedLine, 'utf8') > MAX_LAUNCHER_LINE_BYTES) {
        rejectProtocol(new Error('Launcher protocol line exceeded its size limit.'))
        child.kill()
        return
      }
      let newline = bufferedLine.indexOf('\n')
      while (newline >= 0) {
        const line = bufferedLine.slice(0, newline)
        bufferedLine = bufferedLine.slice(newline + 1)
        if (line) {
          try {
            const event: unknown = JSON.parse(line)
            events.push(event)
            if (isRecord(event) && event['type'] === 'started') {
              if (!isStartedEvent(event))
                throw new Error('Launcher supplied an invalid process identity.')
              this.options.onStarted?.(taskId, event)
            } else if (isRecord(event) && event['type'] === 'cleanup') {
              if (typeof event['ok'] !== 'boolean')
                throw new Error('Launcher cleanup frame is malformed.')
              state.cleanupOk = event['ok']
            } else if (
              isRecord(event) &&
              (event['type'] === 'stdout' || event['type'] === 'stderr')
            ) {
              if (typeof event['data'] !== 'string')
                throw new Error('Launcher output frame is malformed.')
              const bytes = Buffer.from(event['data'], 'base64')
              if (bytes.toString('base64') !== event['data']) {
                throw new Error('Launcher output frame is not canonical base64.')
              }
              const outputRequest = request as {
                maxStdoutBytes: number
                maxStderrBytes: number
              }
              if (event['type'] === 'stdout') {
                stdoutBytes += bytes.byteLength
                if (stdoutBytes > outputRequest.maxStdoutBytes) {
                  throw new Error('Launcher exceeded the stdout byte cap.')
                }
                stdoutChunks.push(bytes)
              } else {
                stderrBytes += bytes.byteLength
                if (stderrBytes > outputRequest.maxStderrBytes) {
                  throw new Error('Launcher exceeded the stderr byte cap.')
                }
                stderrChunks.push(bytes)
              }
              this.options.onOutput?.(taskId, { stream: event['type'], data: bytes })
            }
          } catch (error) {
            rejectProtocol(
              error instanceof Error ? error : new Error('Launcher protocol is invalid.')
            )
            child.kill()
            return
          }
        }
        newline = bufferedLine.indexOf('\n')
      }
    })

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (Buffer.byteLength(chunk) > 16 * 1024) {
        rejectProtocol(new Error('Launcher diagnostic output exceeded its limit.'))
        child.kill()
      }
    })

    child.stdin.on('error', (error) => {
      if (!child.killed) rejectProtocol(error)
    })
    child.stdin.write(`${JSON.stringify(request)}\n`)

    const protocolComplete = new Promise<{ events: unknown[]; stdout: Buffer; stderr: Buffer }>(
      (resolveProtocol) => {
        child.once('close', () =>
          resolveProtocol({
            events,
            stdout: Buffer.concat(stdoutChunks),
            stderr: Buffer.concat(stderrChunks)
          })
        )
      }
    )
    return Promise.race([protocolComplete, protocolFailure])
  }

  private async runLauncherRequest(request: object): Promise<unknown[]> {
    const launcher = await this.stageVerifiedLauncher()
    try {
      this.options.beforeLauncherSpawn?.(launcher.path)
      const child = this.spawnProcess(launcher.path, [], {
        cwd: dirname(launcher.path),
        env: createLauncherEnvironment(this.options.stateRoot),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore']
      })
      const lines: string[] = []
      let output = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        output += chunk
        if (Buffer.byteLength(output, 'utf8') > MAX_LAUNCHER_LINE_BYTES) child.kill()
      })
      child.stdin.end(`${JSON.stringify(request)}\n`)
      const timer = setTimeout(() => child.kill(), 30_000)
      let result: number
      try {
        result = await new Promise<number>((resolveExit, rejectExit) => {
          child.once('error', rejectExit)
          child.once('close', (code) => resolveExit(code ?? -1))
        })
      } finally {
        clearTimeout(timer)
      }
      lines.push(...output.split(/\r?\n/).filter(Boolean))
      const events = lines.map((line) => JSON.parse(line) as unknown)
      if (result !== 0) {
        const failure = events.find(
          (event) => isRecord(event) && event['type'] === 'result' && event['outcome'] === 'error'
        )
        const message = isRecord(failure) && typeof failure['message'] === 'string'
          ? failure['message']
          : null
        throw new Error(message ? `Launcher orphan sweep failed: ${message}` : 'Launcher orphan sweep failed.')
      }
      return events
    } finally {
      await launcher.dispose()
    }
  }

  private async stageVerifiedLauncher(): Promise<VerifiedLauncher> {
    if (process.platform !== 'win32') {
      throw new Error('The restricted launcher is supported only on Windows.')
    }
    if (!isAbsolute(this.options.launcherPath)) throw new Error('Launcher path must be absolute.')
    const sourcePath = await realpath(this.options.launcherPath)
    const metadata = await lstat(sourcePath)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
      throw new Error('The restricted launcher is missing or is not a regular file.')
    }
    await mkdir(this.options.managedRoot, { recursive: true })
    const stagingRoot = join(this.options.managedRoot, 'launcher-staging')
    await mkdir(stagingRoot, { recursive: true })
    const stagingDirectory = await mkdtemp(join(stagingRoot, 'verified-'))
    const stagedPath = join(stagingDirectory, basename(sourcePath))
    let stagingComplete = false
    try {
      await copyFile(sourcePath, stagedPath, fsConstants.COPYFILE_EXCL)
      await chmod(stagedPath, 0o444)
      restrictDirectoryToReadExecute(stagingDirectory)
      if ((await hashFile(stagedPath)) !== this.launcherHash) {
        throw new Error('The restricted launcher integrity check failed.')
      }
      stagingComplete = true
      return {
        path: stagedPath,
        dispose: () => removeLauncherStage(stagingDirectory, stagedPath)
      }
    } finally {
      if (!stagingComplete) await removeLauncherStage(stagingDirectory, stagedPath)
    }
  }
}

async function removeLauncherStage(directory: string, executable: string): Promise<void> {
  const errors: unknown[] = []
  try {
    restoreStagingDirectoryAccess(directory)
  } catch (error) {
    errors.push(error)
  }
  try {
    await lstat(executable)
    await chmod(executable, 0o666)
  } catch (error) {
    if (!isMissingFile(error)) errors.push(error)
  }
  try {
    await rm(directory, { recursive: true, force: true })
  } catch (error) {
    errors.push(error)
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      'Could not fully remove the verified launcher staging directory.'
    )
  }
}

async function removeStaleLauncherStages(managedRoot: string): Promise<void> {
  const stagingRoot = join(managedRoot, 'launcher-staging')
  let stagingMetadata
  try {
    stagingMetadata = await lstat(stagingRoot)
  } catch (error) {
    if (isMissingFile(error)) return
    throw error
  }
  if (!stagingMetadata.isDirectory() || stagingMetadata.isSymbolicLink()) {
    throw new Error('Legacy launcher staging root is not a regular directory.')
  }
  const resolvedRoot = await realpath(managedRoot)
  const resolvedStagingRoot = await realpath(stagingRoot)
  if (!isInsidePath(resolvedRoot, resolvedStagingRoot)) {
    throw new Error('Legacy launcher staging root escapes its managed directory.')
  }

  for (const entry of await readdir(stagingRoot, { withFileTypes: true })) {
    if (!/^verified-[a-z0-9-]+$/i.test(entry.name)) continue
    const stage = join(stagingRoot, entry.name)
    const stageMetadata = await lstat(stage)
    if (!entry.isDirectory() || !stageMetadata.isDirectory() || stageMetadata.isSymbolicLink()) {
      throw new Error('Legacy launcher staging entry is not a regular directory.')
    }
    await assertSafeTree(stage, resolvedStagingRoot, true)
    restoreStagingDirectoryAccess(stage)
    await rm(stage, { recursive: true })
  }

  if ((await readdir(stagingRoot)).length === 0) {
    await rm(stagingRoot, { recursive: true })
  }
}

async function removeStaleCliBundles(managedRoot: string): Promise<void> {
  const adaptersRoot = join(managedRoot, 'adapters')
  let rootMetadata
  try {
    rootMetadata = await lstat(adaptersRoot)
  } catch (error) {
    if (isMissingFile(error)) return
    throw error
  }
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error('Legacy CLI staging root is not a regular directory.')
  }
  const resolvedManagedRoot = await realpath(managedRoot)
  const resolvedAdaptersRoot = await realpath(adaptersRoot)
  if (!isInsidePath(resolvedManagedRoot, resolvedAdaptersRoot)) {
    throw new Error('Legacy CLI staging root escapes its managed directory.')
  }

  for (const adapter of await readdir(adaptersRoot, { withFileTypes: true })) {
    if (!adapter.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(adapter.name)) continue
    const adapterRoot = join(adaptersRoot, adapter.name)
    const adapterMetadata = await lstat(adapterRoot)
    if (!adapterMetadata.isDirectory() || adapterMetadata.isSymbolicLink()) {
      throw new Error('Legacy CLI adapter staging entry is not a regular directory.')
    }
    const resolvedAdapterRoot = await realpath(adapterRoot)
    if (!isInsidePath(resolvedAdaptersRoot, resolvedAdapterRoot)) {
      throw new Error('Legacy CLI adapter staging entry escapes its root.')
    }

    for (const task of await readdir(adapterRoot, { withFileTypes: true })) {
      if (
        !task.isDirectory() ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          task.name
        )
      ) {
        continue
      }
      const taskRoot = join(adapterRoot, task.name)
      const taskMetadata = await lstat(taskRoot)
      if (!taskMetadata.isDirectory() || taskMetadata.isSymbolicLink()) {
        throw new Error('Legacy CLI task staging entry is not a regular directory.')
      }
      await assertSafeTree(taskRoot, resolvedAdapterRoot, false)
      await rm(taskRoot, { recursive: true })
    }
  }
}

async function assertSafeTree(
  root: string,
  boundary: string,
  makeFilesWritable: boolean
): Promise<void> {
  const resolvedRoot = await realpath(root)
  if (!isInsidePath(boundary, resolvedRoot)) {
    throw new Error('Legacy staging entry escapes its managed directory.')
  }
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const metadata = await lstat(path)
      if (metadata.isSymbolicLink()) {
        throw new Error('Legacy staging entry contains a link.')
      }
      const resolved = await realpath(path)
      if (!isInsidePath(resolvedRoot, resolved)) {
        throw new Error('Legacy staging entry escapes its task directory.')
      }
      if (metadata.isDirectory()) {
        await visit(path)
      } else if (metadata.isFile()) {
        if (makeFilesWritable) await chmod(path, 0o666)
      } else {
        throw new Error('Legacy staging entry contains an unsupported filesystem entry.')
      }
    }
  }
  await visit(root)
}

function restrictDirectoryToReadExecute(path: string): void {
  const identity = getCurrentUserSid()
  execFileSync(
    getSystemToolPath('icacls.exe'),
    [path, '/inheritance:r', '/grant:r', `*${identity}:(OI)(CI)RX`],
    { stdio: 'ignore', windowsHide: true }
  )
}

function restoreStagingDirectoryAccess(path: string): void {
  execFileSync(getSystemToolPath('icacls.exe'), [path, '/reset', '/T'], {
    stdio: 'ignore',
    windowsHide: true
  })
}

function getCurrentUserSid(): string {
  const output = execFileSync(getSystemToolPath('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true
  })
  const sid = output.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('Could not resolve the current Windows user SID.')
  return sid
}

function getSystemToolPath(name: string): string {
  const systemRoot = process.env['SystemRoot']
  if (!systemRoot) throw new Error('Windows system root is unavailable.')
  return join(systemRoot, 'System32', name)
}

function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

function verifyLauncherResult(
  taskId: string,
  events: readonly unknown[],
  launcherExitCode: number | null
): Omit<CodeAgentProcessResult, 'taskId' | 'stdout' | 'stderr'> {
  const result = events.find(
    (event): event is LauncherResultEvent => isRecord(event) && event['type'] === 'result'
  )
  const cleanup = events.find(
    (event): event is LauncherCleanupEvent => isRecord(event) && event['type'] === 'cleanup'
  )
  const started = events.find((event): event is LauncherStartedEvent => isStartedEvent(event))
  if (!result || !cleanup || cleanup.taskId !== taskId || cleanup.ok !== true) {
    throw new Error('Launcher cleanup verification failed.')
  }
  if (result.outcome === 'error') {
    throw new Error(`Restricted process refused to start (${result.code ?? 'unknown'}).`)
  }
  if (
    launcherExitCode !== 0 ||
    !started ||
    result.pid !== started.pid ||
    result.creationTime !== started.creationTime ||
    typeof result.exitCode !== 'number'
  ) {
    throw new Error('Launcher exit result did not match the started process identity.')
  }
  if (
    (result.outcome !== 'exited' &&
      result.outcome !== 'timeout' &&
      result.outcome !== 'cancelled' &&
      result.outcome !== 'output_limit') ||
    result.timedOut !== (result.outcome === 'timeout') ||
    result.cancelled !== (result.outcome === 'cancelled') ||
    result.outputLimited !== (result.outcome === 'output_limit')
  ) {
    throw new Error('Launcher returned an inconsistent structured exit result.')
  }
  return {
    outcome: result.outcome,
    exitCode: result.exitCode,
    pid: result.pid,
    creationTime: String(result.creationTime)
  }
}

export function isProcessIdentityMatch(
  expected: { pid: number; creationTime: string | number },
  actual: { pid: number; creationTime: string | number }
): boolean {
  return (
    expected.pid === actual.pid && String(expected.creationTime) === String(actual.creationTime)
  )
}

async function assertWorkspace(path: string, workspaceRoot: string): Promise<void> {
  const root = await realpath(workspaceRoot)
  const workspace = await realpath(path)
  if (!isInsidePath(root, workspace))
    throw new Error('Task workspace is outside the Orbit workspace root.')
  const metadata = await lstat(workspace)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('Task workspace must be a regular directory.')
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function buildRequestEnvironment(request: CodeAgentTaskRequest): {
  allowlist: readonly string[]
  values: Record<string, string>
} {
  if (request.detectedCli.networkMode !== 'offline-capable') {
    throw new Error('Only offline-capable coding CLIs may run in the restricted launcher.')
  }
  return { allowlist: [], values: {} }
}

function createLauncherEnvironment(workspacePath: string): NodeJS.ProcessEnv {
  const systemRoot = process.env['SystemRoot']
  if (!systemRoot) throw new Error('Windows system root is unavailable.')
  return {
    SystemRoot: systemRoot,
    windir: systemRoot,
    PATH: `${process.env['SystemRoot']}\\System32`,
    TEMP: workspacePath,
    TMP: workspacePath
  }
}

function validateTaskId(taskId: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)) {
    throw new Error('Task identifier must be a UUID.')
  }
}

function isStartedEvent(value: unknown): value is LauncherStartedEvent {
  return (
    isRecord(value) &&
    value['type'] === 'started' &&
    typeof value['pid'] === 'number' &&
    Number.isSafeInteger(value['pid']) &&
    value['pid'] > 0 &&
    typeof value['creationTime'] === 'string' &&
    /^\d+$/.test(value['creationTime'])
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isInsidePath(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}
