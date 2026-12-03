import { createHash } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { basename, join } from 'node:path'
import { AudioFrameDecoder } from './audio-protocol'
import {
  VoiceDeviceListSchema,
  VoiceStateSchema,
  type VoiceDevice,
  type VoiceState
} from '../../shared/voice'

export const PINNED_VOICE_HELPER_SHA256 =
  'd06eb858a272b9c28c453a73cc4bf381503b7eb90573cee57da0876ae90490a0'

const WATCHDOG_INTERVAL_MS = 500
const FRAME_TIMEOUT_MS = 1_500
const RESTART_WINDOW_MS = 60_000
const MAX_RESTARTS_PER_WINDOW = 5

interface StagedHelper {
  path: string
  directory: string
  dispose(): Promise<void>
}

interface LaunchedHelper {
  child: ChildProcessWithoutNullStreams
  dispose(): Promise<void>
}

export interface VoiceCaptureOptions {
  helperPath: string
  stagingRoot: string
  selectedDeviceId?: string | null
  expectedSha256?: string
  spawnProcess?: typeof spawn
  launchHelper?: () => Promise<LaunchedHelper>
  onState?: (state: VoiceState) => void
  onFrame?: (frame: Buffer) => void
  now?: () => number
  watchdogIntervalMs?: number
  frameTimeoutMs?: number
  restartWindowMs?: number
  maxRestartsPerWindow?: number
}

interface RunningHelper extends LaunchedHelper {
  decoder: AudioFrameDecoder
  lastFrameAt: number
  closed: Promise<void>
  resolveClosed: () => void
  cleanup: Promise<void>
}

export class VoiceCaptureManager {
  private muted = true
  private generation = 0
  private state: VoiceState = { muted: true, status: 'muted', message: null }
  private running: RunningHelper | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private watchdog: NodeJS.Timeout | null = null
  private fatalFailure = false
  private readonly restartTimes: number[] = []
  private selectedDeviceId: string | null
  private readonly now: () => number
  private readonly launchHelper: () => Promise<LaunchedHelper>

  constructor(private readonly options: VoiceCaptureOptions) {
    this.now = options.now ?? Date.now
    this.selectedDeviceId = options.selectedDeviceId ?? null
    this.launchHelper = options.launchHelper ?? (() => this.launchVerifiedHelper())
  }

  getState(): VoiceState {
    return VoiceStateSchema.parse(this.state)
  }

  async listDevices(): Promise<VoiceDevice[]> {
    const staged = await stageVerifiedVoiceHelper(
      this.options.helperPath,
      this.options.stagingRoot,
      this.options.expectedSha256 ?? PINNED_VOICE_HELPER_SHA256
    )
    try {
      return await listDevicesFromHelper(staged, this.options.spawnProcess ?? spawn)
    } finally {
      await staged.dispose()
    }
  }

  async setDevice(deviceId: string | null): Promise<void> {
    if (deviceId !== null && (deviceId.trim().length === 0 || deviceId.length > 2_048)) {
      throw new Error('Microphone device identifier is invalid.')
    }
    if (this.selectedDeviceId === deviceId) return
    this.selectedDeviceId = deviceId
    if (this.muted) return

    this.generation += 1
    this.fatalFailure = false
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.setState({ muted: false, status: 'starting', message: null })
    await this.stopRunningHelper()
    await this.startHelper(this.generation)
  }

  async setMuted(muted: boolean): Promise<VoiceState> {
    if (this.muted === muted && (muted || this.running !== null || this.restartTimer !== null)) {
      return this.getState()
    }

    this.muted = muted
    this.generation += 1
    this.fatalFailure = false
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null

    if (muted) {
      this.setState({ muted: true, status: 'muted', message: null })
      await this.stopRunningHelper()
      return this.getState()
    }

    await this.startHelper(this.generation)
    return this.getState()
  }

  async dispose(): Promise<void> {
    await this.setMuted(true)
  }

  private async startHelper(generation: number): Promise<void> {
    if (this.muted || generation !== this.generation) return
    this.setState({ muted: false, status: 'starting', message: null })

    let launched: LaunchedHelper
    try {
      launched = await this.launchHelper()
    } catch (error) {
      if (!this.muted && generation === this.generation) {
        this.fatalFailure = true
        this.setState({
          muted: false,
          status: 'failed',
          message: safeErrorMessage(error)
        })
      }
      throw error
    }

    if (this.muted || generation !== this.generation) {
      await launched.dispose()
      return
    }

    const decoder = new AudioFrameDecoder(this.now)
    let resolveClosed = (): void => {}
    const running: RunningHelper = {
      ...launched,
      decoder,
      lastFrameAt: this.now(),
      closed: new Promise<void>((resolve) => {
        resolveClosed = resolve
      }),
      resolveClosed,
      cleanup: Promise.resolve()
    }
    this.running = running
    launched.child.stdout.on('data', (chunk: Buffer | string) => {
      if (this.running !== running || this.muted) return
      try {
        if (!Buffer.isBuffer(chunk)) throw new Error('Audio helper output must be binary.')
        const frames = decoder.push(chunk)
        for (const frame of frames) {
          running.lastFrameAt = this.now()
          this.options.onFrame?.(frame)
        }
        if (frames.length > 0) {
          this.setState({ muted: false, status: 'listening', message: null })
        }
      } catch (error) {
        this.failRunningHelper(running, safeErrorMessage(error))
      }
    })
    launched.child.stderr.on('data', (chunk: Buffer | string) => {
      if (Buffer.byteLength(chunk) > 1_024) {
        this.failRunningHelper(running, 'Audio helper diagnostic output exceeded its limit.')
      }
    })
    launched.child.stdin.end()
    launched.child.once('error', () => {
      this.failRunningHelper(running, 'Audio helper could not be started.')
    })
    launched.child.once('close', (code) => {
      if (this.running !== running) return
      try {
        decoder.finish()
      } catch (error) {
        this.failRunningHelper(running, safeErrorMessage(error))
      }
      this.running = null
      running.resolveClosed()
      running.cleanup = running.dispose().then(
        () => this.handleHelperExit(code, generation),
        () => {
          this.fatalFailure = true
          this.setState({
            muted: this.muted,
            status: 'failed',
            message: 'Audio helper staging cleanup failed.'
          })
        }
      )
    })

    this.watchdog = setInterval(() => {
      if (
        this.running === running &&
        !this.muted &&
        this.now() - running.lastFrameAt > (this.options.frameTimeoutMs ?? FRAME_TIMEOUT_MS)
      ) {
        this.setState({ muted: false, status: 'restarting', message: 'Audio helper timed out.' })
        launched.child.kill()
      }
    }, this.options.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS)
  }

  private failRunningHelper(running: RunningHelper, message: string): void {
    if (this.running !== running) return
    this.fatalFailure = true
    this.setState({ muted: this.muted, status: 'failed', message })
    running.child.kill()
  }

  private async stopRunningHelper(): Promise<void> {
    const running = this.running
    if (!running) return
    running.child.kill()
    await running.closed
    await running.cleanup
  }

  private async handleHelperExit(code: number | null, generation: number): Promise<void> {
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = null
    if (this.muted || generation !== this.generation || this.fatalFailure) return
    this.restartTimes.push(this.now())
    const windowMs = this.options.restartWindowMs ?? RESTART_WINDOW_MS
    while (this.restartTimes.length > 0 && this.now() - (this.restartTimes[0] ?? 0) > windowMs) {
      this.restartTimes.shift()
    }
    if (this.restartTimes.length > (this.options.maxRestartsPerWindow ?? MAX_RESTARTS_PER_WINDOW)) {
      this.fatalFailure = true
      this.setState({
        muted: false,
        status: 'failed',
        message: 'Audio helper repeatedly exited. Listening is stopped.'
      })
      return
    }
    this.setState({
      muted: false,
      status: 'restarting',
      message: code === 0 ? null : 'Audio helper stopped unexpectedly.'
    })
    const delay = Math.min(250 * 2 ** (this.restartTimes.length - 1), 4_000)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      void this.startHelper(generation).catch(() => {})
    }, delay)
  }

  private setState(state: VoiceState): void {
    this.state = VoiceStateSchema.parse(state)
    this.options.onState?.(this.getState())
  }

  private async launchVerifiedHelper(): Promise<LaunchedHelper> {
    if (process.platform !== 'win32') {
      throw new Error('Voice capture is supported only on Windows.')
    }
    const staged = await stageVerifiedVoiceHelper(
      this.options.helperPath,
      this.options.stagingRoot,
      this.options.expectedSha256 ?? PINNED_VOICE_HELPER_SHA256
    )
    try {
      const child = (this.options.spawnProcess ?? spawn)(
        staged.path,
        this.selectedDeviceId ? ['--device-id', this.selectedDeviceId] : [],
        {
          cwd: staged.directory,
          env: helperEnvironment(staged.directory),
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        }
      )
      return { child, dispose: staged.dispose }
    } catch (error) {
      await staged.dispose()
      throw error
    }
  }
}

async function listDevicesFromHelper(
  staged: StagedHelper,
  spawnProcess: typeof spawn
): Promise<VoiceDevice[]> {
  const child = spawnProcess(staged.path, ['--list-devices'], {
    cwd: staged.directory,
    env: helperEnvironment(staged.directory),
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const chunks: Buffer[] = []
  let outputBytes = 0
  let outputFailure: Error | null = null
  child.stdout.on('data', (chunk: Buffer | string) => {
    if (outputFailure) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    outputBytes += bytes.byteLength
    if (outputBytes > 64 * 1024) {
      outputFailure = new Error('Voice helper device list exceeded its output limit.')
      child.kill()
      return
    }
    chunks.push(bytes)
  })
  child.stderr.on('data', (chunk: Buffer | string) => {
    if (Buffer.byteLength(chunk) > 1_024) {
      outputFailure = new Error('Voice helper diagnostic output exceeded its limit.')
      child.kill()
    }
  })

  let timeout: NodeJS.Timeout | undefined
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? -1))
    timeout = setTimeout(() => {
      outputFailure = new Error('Voice helper device listing timed out.')
      child.kill()
    }, 3_000)
  }).finally(() => {
    if (timeout) clearTimeout(timeout)
  })
  if (outputFailure) throw outputFailure
  if (exitCode !== 0) throw new Error('Voice helper could not list microphone devices.')
  const json = Buffer.concat(chunks).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error('Voice helper returned malformed microphone device data.')
  }
  return VoiceDeviceListSchema.parse(parsed)
}

function helperEnvironment(stagingDirectory: string): NodeJS.ProcessEnv {
  return {
    SystemRoot: process.env['SystemRoot'] ?? '',
    WINDIR: process.env['WINDIR'] ?? '',
    TEMP: stagingDirectory,
    TMP: stagingDirectory
  }
}

export async function stageVerifiedVoiceHelper(
  helperPath: string,
  stagingRoot: string,
  expectedSha256: string
): Promise<StagedHelper> {
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error('Voice helper integrity pin is malformed.')
  }
  if (process.platform !== 'win32') {
    throw new Error('Voice helper staging is supported only on Windows.')
  }
  const originalMetadata = await lstat(helperPath)
  if (
    !originalMetadata.isFile() ||
    originalMetadata.isSymbolicLink() ||
    originalMetadata.nlink !== 1
  ) {
    throw new Error('Voice helper is missing or is not a regular file.')
  }
  const sourcePath = await realpath(helperPath)
  const metadata = await lstat(sourcePath)
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error('Voice helper is missing or is not a regular file.')
  }
  await mkdir(stagingRoot, { recursive: true })
  const directory = await mkdtemp(join(stagingRoot, 'verified-'))
  const stagedPath = join(directory, basename(sourcePath))
  let complete = false
  try {
    await copyFile(sourcePath, stagedPath, fsConstants.COPYFILE_EXCL)
    await chmod(stagedPath, 0o444)
    restrictDirectoryToReadExecute(directory)
    restrictFileToReadExecute(stagedPath)
    if ((await hashFile(stagedPath)) !== expectedSha256.toLowerCase()) {
      throw new Error('Voice helper integrity check failed.')
    }
    complete = true
    return {
      path: stagedPath,
      directory,
      dispose: () => removeVoiceHelperStage(directory, stagedPath)
    }
  } finally {
    if (!complete) await removeVoiceHelperStage(directory, stagedPath)
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    stream.once('error', reject)
    stream.once('end', resolve)
  })
  return hash.digest('hex')
}

async function removeVoiceHelperStage(directory: string, executable: string): Promise<void> {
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
    throw new AggregateError(errors, 'Could not remove the voice helper staging directory.')
  }
}

function restrictDirectoryToReadExecute(path: string): void {
  execFileSync(
    getSystemToolPath('icacls.exe'),
    [path, '/inheritance:r', '/grant:r', `*${getCurrentUserSid()}:(OI)(CI)RX`],
    { stdio: 'ignore', windowsHide: true }
  )
}

function restrictFileToReadExecute(path: string): void {
  execFileSync(
    getSystemToolPath('icacls.exe'),
    [path, '/inheritance:r', '/grant:r', `*${getCurrentUserSid()}:RX`],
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

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 256) : 'Audio helper failed.'
}
