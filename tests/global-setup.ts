import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const binaryPins = [
  {
    binary: join(projectRoot, 'build', 'native', 'OrbitLauncher.exe'),
    pinFile: join(projectRoot, 'src', 'native', 'launcher', 'pinned.sha256'),
    pinSource: join(projectRoot, 'src', 'main', 'tools', 'code-agent', 'process-runner.ts'),
    constant: 'PINNED_LAUNCHER_SHA256'
  },
  {
    binary: join(projectRoot, 'build', 'native', 'OrbitVoiceCapture.exe'),
    pinFile: join(projectRoot, 'src', 'native', 'voice', 'pinned.sha256'),
    pinSource: join(projectRoot, 'src', 'main', 'voice', 'voice-capture.ts'),
    constant: 'PINNED_VOICE_HELPER_SHA256'
  }
] as const

interface RunningSetup {
  process: ReturnType<typeof spawn>
  releaseFile: string
  temporaryDirectory: string
  output: string
  exitCode: number | null
  exitError: Error | null
}

export default async function setup(): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    throw new Error('Native helper integrity setup requires Windows.')
  }

  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'orbit-vitest-native-'))
  const readyFile = join(temporaryDirectory, 'ready')
  const releaseFile = join(temporaryDirectory, 'release')
  const lockScript = join(projectRoot, 'tests', 'native-helper-test-lock.ps1')
  const powershell = join(
    process.env['WINDIR'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const child = spawn(
    powershell,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      lockScript,
      '-ReadyFile',
      readyFile,
      '-ReleaseFile',
      releaseFile
    ],
    { cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  )

  const running: RunningSetup = {
    process: child,
    releaseFile,
    temporaryDirectory,
    output: '',
    exitCode: null,
    exitError: null
  }
  child.stdout?.on('data', (chunk: Buffer) => appendOutput(running, chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer) => appendOutput(running, chunk.toString()))
  child.once('error', (error) => {
    running.exitError = error
  })
  child.once('exit', (code) => {
    running.exitCode = code
  })

  try {
    const deadline = Date.now() + 180_000
    while (!existsSync(readyFile)) {
      if (running.exitError) throw running.exitError
      if (running.exitCode !== null) {
        throw new Error(`Helper build process exited with code ${running.exitCode}.`)
      }
      if (Date.now() >= deadline) throw new Error('Helper build did not finish within 180 seconds.')
      await delay(50)
    }

    verifyPinnedBinaryHashes()
  } catch (error) {
    writeFileSync(releaseFile, '')
    await waitForExit(running)
    removeTemporaryDirectory(temporaryDirectory)
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Native helper integrity setup failed before tests started: ${reason}\n${running.output.trim()}`,
      { cause: error }
    )
  }

  return async () => {
    writeFileSync(releaseFile, '')
    await waitForExit(running)
    removeTemporaryDirectory(temporaryDirectory)
    if (running.exitError || running.exitCode !== 0) {
      throw new Error(
        `Native helper build lock failed after tests: ${running.exitError?.message ?? running.exitCode}\n${running.output.trim()}`
      )
    }
  }
}

function verifyPinnedBinaryHashes(): void {
  for (const entry of binaryPins) {
    if (!existsSync(entry.binary)) {
      throw new Error(`Built helper is missing: ${entry.binary}`)
    }
    const binaryHash = createHash('sha256').update(readFileSync(entry.binary)).digest('hex')
    const filePin = readFileSync(entry.pinFile, 'utf8').trim().toLowerCase()
    const pinSource = readFileSync(entry.pinSource, 'utf8')
    const sourcePin = new RegExp(`${entry.constant}\\s*=\\s*'([0-9a-f]{64})'`, 'i')
      .exec(pinSource)?.[1]
      ?.toLowerCase()

    if (binaryHash !== filePin || binaryHash !== sourcePin) {
      throw new Error(
        `${entry.binary.split(/[\\/]/).at(-1)} SHA-256 ${binaryHash} does not match both pins (file: ${filePin}; source: ${sourcePin ?? 'missing'}).`
      )
    }
  }
}

function appendOutput(running: RunningSetup, text: string): void {
  running.output = `${running.output}${text}`.slice(-16_384)
}

async function waitForExit(running: RunningSetup): Promise<void> {
  if (running.exitCode !== null || running.exitError) return
  await new Promise<void>((resolveExit) => {
    running.process.once('exit', () => resolveExit())
    running.process.once('error', () => resolveExit())
  })
}

function removeTemporaryDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}
