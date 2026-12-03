import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VoiceCaptureManager } from '../../src/main/voice/voice-capture'

const fakeHelperPath = join(import.meta.dirname, 'fake-audio-helper.mjs')

describe('voice capture manager', () => {
  let directory: string
  let manager: VoiceCaptureManager | undefined
  let launchCount: number

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-voice-'))
    launchCount = 0
  })

  afterEach(async () => {
    await manager?.dispose()
    manager = undefined
    rmSync(directory, { recursive: true, force: true })
  })

  function createManager(mode: string): VoiceCaptureManager {
    manager = new VoiceCaptureManager({
      helperPath: fakeHelperPath,
      stagingRoot: directory,
      watchdogIntervalMs: 100,
      frameTimeoutMs: 1_000,
      maxRestartsPerWindow: 3,
      launchHelper: async () => {
        launchCount += 1
        const child = spawn(process.execPath, [fakeHelperPath, mode], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        }) as ChildProcessWithoutNullStreams
        return { child, dispose: async () => {} }
      }
    })
    return manager
  }

  it.each(['malformed', 'oversized', 'flood'])(
    'fails closed when the fake helper emits %s data',
    async (mode) => {
      const capture = createManager(mode)
      await capture.setMuted(false)
      await waitFor(() => capture.getState().status === 'failed')
      expect(capture.getState().muted).toBe(false)
      expect(launchCount).toBe(1)
    }
  )

  it('restarts a hung helper while listening is unmuted', async () => {
    const capture = createManager('hang')
    await capture.setMuted(false)
    await waitFor(() => launchCount >= 2)
    expect(capture.getState().status).toBe('starting')
  })

  it('restarts after an unexpected helper crash', async () => {
    const capture = createManager('crash')
    await capture.setMuted(false)
    await waitFor(() => launchCount >= 2)
    expect(capture.getState().muted).toBe(false)
  })

  it('hard mute terminates capture and suppresses further restarts', async () => {
    const capture = createManager('frames')
    await capture.setMuted(false)
    await waitFor(() => capture.getState().status === 'listening')
    await capture.setMuted(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(capture.getState()).toEqual({ muted: true, status: 'muted', message: null })
    expect(launchCount).toBe(1)
  })

  it('does not restart a crashed helper if mute is applied during backoff', async () => {
    const capture = createManager('crash')
    await capture.setMuted(false)
    await waitFor(() => capture.getState().status === 'restarting')
    await capture.setMuted(true)
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(launchCount).toBe(1)
    expect(capture.getState().status).toBe('muted')
  })

  it('rejects a helper whose staged copy does not match the pinned hash', async () => {
    const source = join(directory, 'OrbitVoiceCapture.exe')
    writeFileSync(source, 'untrusted binary marker')
    const capture = new VoiceCaptureManager({
      helperPath: source,
      stagingRoot: join(directory, 'staging'),
      expectedSha256: 'a'.repeat(64)
    })
    manager = capture
    await expect(capture.setMuted(false)).rejects.toThrow('integrity check failed')
    expect(capture.getState().status).toBe('failed')
    expect(capture.getState().muted).toBe(false)
  }, 15_000)
})

async function waitFor(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('Timed out waiting for voice helper.')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
