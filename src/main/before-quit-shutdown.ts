export interface BeforeQuitEvent {
  preventDefault(): void
}

export interface ShutdownResult {
  timedOut: boolean
  errors: unknown[]
}

export interface BeforeQuitShutdownOptions {
  getDisposers(): Array<() => Promise<void> | void>
  onComplete(result: ShutdownResult): void
  timeoutMs?: number
}

export function createBeforeQuitShutdownHandler(
  options: BeforeQuitShutdownOptions
): (event: BeforeQuitEvent) => boolean {
  let pending = false
  let complete = false

  return (event) => {
    if (complete) return false
    const disposers = options.getDisposers()
    if (disposers.length === 0) return false

    event.preventDefault()
    if (pending) return true
    pending = true

    const shutdown = Promise.allSettled(disposers.map((dispose) => Promise.resolve().then(dispose)))
    let timeout: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<{ timedOut: true }>((resolveTimeout) => {
      timeout = setTimeout(() => resolveTimeout({ timedOut: true }), options.timeoutMs ?? 15_000)
    })

    void Promise.race([
      shutdown.then((results) => ({
        timedOut: false as const,
        errors: results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
      })),
      timedOut
    ]).then((result) => {
      if (timeout) clearTimeout(timeout)
      complete = true
      pending = false
      options.onComplete(
        result.timedOut
          ? { timedOut: true, errors: [] }
          : { timedOut: false, errors: result.errors }
      )
    })
    return true
  }
}
