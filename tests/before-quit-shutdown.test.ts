import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createBeforeQuitShutdownHandler } from '../src/main/before-quit-shutdown'

describe('application shutdown', () => {
  it('cancels a running fake task and pending approval before the process exits', () => {
    const moduleUrl = pathToFileURL(`${process.cwd()}\\src\\main\\before-quit-shutdown.ts`).href
    const script = `
      import { createBeforeQuitShutdownHandler } from ${JSON.stringify(moduleUrl)};
      let taskRunning = true;
      let approvalPending = true;
      let prevented = false;
      let watchdog;
      const handle = createBeforeQuitShutdownHandler({
        getDisposers: () => [
          async () => { taskRunning = false; },
          async () => { approvalPending = false; }
        ],
        onComplete: ({ timedOut, errors }) => {
          const ok = !timedOut && errors.length === 0 && !taskRunning &&
            !approvalPending && prevented;
          clearTimeout(watchdog);
          console.log(ok ? 'shutdown-complete' : 'shutdown-invalid');
          process.exitCode = ok ? 0 : 1;
        },
        timeoutMs: 1000
      });
      handle({ preventDefault: () => { prevented = true; } });
      watchdog = setTimeout(() => {
        console.error('shutdown did not complete');
        process.exit(2);
      }, 3000);
    `
    const child = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    )

    expect(child.error).toBeUndefined()
    expect(child.status).toBe(0)
    expect(child.stdout).toContain('shutdown-complete')
  })

  it('quits after the disposal deadline even if a disposer never settles', async () => {
    const onComplete = vi.fn()
    const handler = createBeforeQuitShutdownHandler({
      getDisposers: () => [() => new Promise<void>(() => {})],
      onComplete,
      timeoutMs: 10
    })
    const event = { preventDefault: vi.fn() }

    expect(handler(event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith({ timedOut: true, errors: [] }))
    expect(handler({ preventDefault: vi.fn() })).toBe(false)
  })
})
