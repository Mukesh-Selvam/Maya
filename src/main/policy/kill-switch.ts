export class KillSwitch {
  private enabled = false
  private readonly listeners = new Set<(enabled: boolean) => void>()

  get isEnabled(): boolean {
    return this.enabled
  }

  engage(): void {
    if (this.enabled) return
    this.enabled = true
    this.notify()
  }

  release(): void {
    if (!this.enabled) return
    this.enabled = false
    this.notify()
  }

  subscribe(listener: (enabled: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.enabled)
  }
}

export function engageKillSwitch(
  killSwitch: KillSwitch,
  cancelBrainWork: () => void,
  cancelActiveJobs: () => void
): void {
  if (killSwitch.isEnabled) return
  killSwitch.engage()
  cancelBrainWork()
  cancelActiveJobs()
}
