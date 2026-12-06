import { z } from 'zod'

export interface GatewayRequestRegistration {
  requestId: string
  taskId: string
  ownerId: number
  conversationId: string | null
}

export interface ActiveGatewayRequest extends GatewayRequestRegistration {
  controller: AbortController
}

export type GatewayRequestFinishResult = 'completed' | 'cancelled' | 'missing' | 'not-owner'

interface RequestEntry extends ActiveGatewayRequest {
  state: 'running' | 'cancelled'
}

export class GatewayRequestRegistry {
  private readonly requests = new Map<string, RequestEntry>()
  private readonly idleWaiters = new Set<() => void>()

  register(input: GatewayRequestRegistration): ActiveGatewayRequest {
    const requestId = z.string().uuid().parse(input.requestId)
    const taskId = z.string().uuid().parse(input.taskId)
    if (!Number.isSafeInteger(input.ownerId) || input.ownerId < 1) {
      throw new Error('A trusted renderer owner ID is required.')
    }
    if (input.conversationId !== null) z.string().uuid().parse(input.conversationId)
    if (this.requests.has(requestId)) throw new Error('The chat request ID is already active.')
    const entry: RequestEntry = {
      ...input,
      requestId,
      taskId,
      controller: new AbortController(),
      state: 'running'
    }
    this.requests.set(requestId, entry)
    return entry
  }

  cancel(requestId: string, ownerId: number): { cancelled: boolean; taskId?: string } {
    const id = z.string().uuid().parse(requestId)
    const entry = this.requests.get(id)
    if (!entry || entry.ownerId !== ownerId || entry.state !== 'running') {
      return { cancelled: false }
    }
    entry.state = 'cancelled'
    entry.controller.abort(new Error('Chat generation was stopped by the user.'))
    return { cancelled: true, taskId: entry.taskId }
  }

  cancelConversation(conversationId: string): ActiveGatewayRequest[] {
    const id = z.string().uuid().parse(conversationId)
    return this.cancelMatching((entry) => entry.conversationId === id)
  }

  cancelAll(): ActiveGatewayRequest[] {
    return this.cancelMatching(() => true)
  }

  async waitForIdle(timeoutMs: number): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('Gateway request idle timeout must be a positive integer.')
    }
    if (this.requests.size === 0) return

    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timeout)
        this.idleWaiters.delete(finish)
        resolve()
      }
      const timeout = setTimeout(() => {
        this.idleWaiters.delete(finish)
        reject(new Error('Active gateway requests did not stop in time.'))
      }, timeoutMs)
      this.idleWaiters.add(finish)
    })
  }

  finish(requestId: string, ownerId: number): GatewayRequestFinishResult {
    const id = z.string().uuid().parse(requestId)
    const entry = this.requests.get(id)
    if (!entry) return 'missing'
    if (entry.ownerId !== ownerId) return 'not-owner'
    this.requests.delete(id)
    if (this.requests.size === 0) {
      for (const resolveIdle of this.idleWaiters) resolveIdle()
    }
    return entry.state === 'cancelled' ? 'cancelled' : 'completed'
  }

  private cancelMatching(predicate: (entry: RequestEntry) => boolean): ActiveGatewayRequest[] {
    const cancelled: ActiveGatewayRequest[] = []
    for (const entry of this.requests.values()) {
      if (entry.state !== 'running' || !predicate(entry)) continue
      entry.state = 'cancelled'
      entry.controller.abort(new Error('Chat generation was stopped by ORBIT.'))
      cancelled.push(entry)
    }
    return cancelled
  }
}
