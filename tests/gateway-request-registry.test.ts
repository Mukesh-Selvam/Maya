import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { GatewayRequestRegistry } from '../src/main/gateway/request-registry'

describe('GatewayRequestRegistry', () => {
  it('binds cancellation to the owner, treats duplicate stops as harmless, and lets finish win', () => {
    const registry = new GatewayRequestRegistry()
    const requestId = randomUUID()
    const active = registry.register({
      requestId,
      taskId: randomUUID(),
      ownerId: 7,
      conversationId: randomUUID()
    })

    expect(registry.cancel(requestId, 8)).toEqual({ cancelled: false })
    expect(active.controller.signal.aborted).toBe(false)
    expect(registry.cancel(requestId, 7)).toEqual({
      cancelled: true,
      taskId: active.taskId
    })
    expect(active.controller.signal.aborted).toBe(true)
    expect(registry.cancel(requestId, 7)).toEqual({ cancelled: false })
    expect(registry.finish(requestId, 7)).toBe('cancelled')

    const finishedId = randomUUID()
    registry.register({
      requestId: finishedId,
      taskId: randomUUID(),
      ownerId: 7,
      conversationId: null
    })
    expect(registry.finish(finishedId, 7)).toBe('completed')
    expect(registry.cancel(finishedId, 7)).toEqual({ cancelled: false })
  })

  it('cancels every active stream when the kill switch is engaged', () => {
    const registry = new GatewayRequestRegistry()
    const first = registry.register({
      requestId: randomUUID(),
      taskId: randomUUID(),
      ownerId: 1,
      conversationId: randomUUID()
    })
    const second = registry.register({
      requestId: randomUUID(),
      taskId: randomUUID(),
      ownerId: 2,
      conversationId: null
    })

    expect(registry.cancelAll()).toHaveLength(2)
    expect(first.controller.signal.aborted).toBe(true)
    expect(second.controller.signal.aborted).toBe(true)
    expect(registry.cancelAll()).toHaveLength(0)
  })

  it('waits for active requests to finish and rejects when the idle deadline expires', async () => {
    const registry = new GatewayRequestRegistry()
    const requestId = randomUUID()
    registry.register({
      requestId,
      taskId: randomUUID(),
      ownerId: 1,
      conversationId: null
    })
    const idle = registry.waitForIdle(100)
    registry.finish(requestId, 1)
    await expect(idle).resolves.toBeUndefined()

    registry.register({
      requestId: randomUUID(),
      taskId: randomUUID(),
      ownerId: 1,
      conversationId: null
    })
    await expect(registry.waitForIdle(5)).rejects.toThrow('did not stop in time')
  })
})
