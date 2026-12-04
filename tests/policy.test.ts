import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApprovalCoordinator,
  type ApprovalRequestInput,
  type ApprovalResult
} from '../src/main/policy/approval-coordinator'
import { createActionHash } from '../src/main/policy/action-hash'
import { KillSwitch } from '../src/main/policy/kill-switch'
import {
  PolicyEngine,
  type ApprovalRequester,
  type PolicyAuditEntry,
  type PolicyInvocation
} from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import type { ApprovalRequest, PolicyTier } from '../src/shared/policy'

afterEach(() => {
  vi.useRealTimers()
})

const emptyParams = z.object({}).strict()
const paramsWithValue = z.object({ value: z.string() }).strict()

function manifest(
  id: string,
  tier: PolicyTier,
  inputSchema: z.ZodType = emptyParams
): {
  id: string
  name: string
  description: string
  tier: PolicyTier
  inputSchema: z.ZodType
} {
  return {
    id,
    name: `Test ${id}`,
    description: 'Policy test action.',
    tier,
    inputSchema
  }
}

function createRegistry(
  actions: ReturnType<typeof manifest>[] = [manifest('action-1', 3)]
): ToolManifestRegistry {
  const registry = new ToolManifestRegistry()
  registry.register({ id: 'test-tool', actions })
  registry.seal()
  return registry
}

function createInvocation(
  overrides: Partial<PolicyInvocation<string>> = {}
): PolicyInvocation<string> {
  return {
    toolId: 'test-tool',
    actionId: 'action-1',
    taskId: 'task-1',
    params: {},
    execute: () => 'ran',
    ...overrides
  }
}

function createApprovalRequester(
  resolve: (input: ApprovalRequestInput) => Promise<ApprovalResult>
): ApprovalRequester {
  return { requestApproval: resolve, cancelPending: () => {} }
}

function createPolicyEngine(
  approvals: ApprovalRequester,
  manifests = createRegistry(),
  killSwitch = new KillSwitch()
): {
  engine: PolicyEngine
  killSwitch: KillSwitch
  auditEntries: PolicyAuditEntry[]
  undoJournal: InMemoryUndoJournal
} {
  const auditEntries: PolicyAuditEntry[] = []
  const undoJournal = new InMemoryUndoJournal()
  const engine = new PolicyEngine({
    approvals,
    audit: { record: (entry) => auditEntries.push(entry) },
    undoJournal,
    killSwitch,
    manifests,
    createId: randomUUID
  })

  return { engine, killSwitch, auditEntries, undoJournal }
}

const approvingRequester = createApprovalRequester(async () => ({ approved: true }))

describe('PolicyEngine', () => {
  it('never runs a Tier 3 action unless its approval request is approved', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (approved) => {
        let approvalRequests = 0
        let executions = 0
        const approvals = createApprovalRequester(async () => {
          approvalRequests += 1
          return approved ? { approved: true } : { approved: false, reason: 'approval_denied' }
        })
        const { engine } = createPolicyEngine(approvals)

        const execution = engine.execute(
          createInvocation({
            execute: () => {
              executions += 1
              return 'ran'
            }
          })
        )

        if (approved) {
          await expect(execution).resolves.toBe('ran')
        } else {
          await expect(execution).rejects.toMatchObject({ reason: 'approval_denied' })
        }

        expect(approvalRequests).toBe(1)
        expect(executions).toBe(approved ? 1 : 0)
      }),
      { numRuns: 100 }
    )
  })

  it('ignores no request-supplied tier and rejects it as an unknown field', async () => {
    let executions = 0
    let approvalRequests = 0
    const approvals = createApprovalRequester(async () => {
      approvalRequests += 1
      return { approved: true }
    })
    const { engine } = createPolicyEngine(approvals)
    const maliciousRequest = {
      ...createInvocation({
        execute: () => {
          executions += 1
          return 'must not run'
        }
      }),
      tier: 0
    }

    await expect(engine.execute(maliciousRequest)).rejects.toMatchObject({
      reason: 'invalid_request'
    })
    expect(approvalRequests).toBe(0)
    expect(executions).toBe(0)
  })

  it('uses the manifest tier and requires a separate Tier 2 approval for each action', async () => {
    let approvalRequests = 0
    const approvals = createApprovalRequester(async () => {
      approvalRequests += 1
      return { approved: true }
    })
    const { engine } = createPolicyEngine(
      approvals,
      createRegistry([manifest('action-1', 2), manifest('action-2', 2)])
    )

    await engine.execute(createInvocation())
    await engine.execute(createInvocation({ actionId: 'action-2' }))

    expect(approvalRequests).toBe(2)
  })

  it('rejects unknown params using strict manifest schemas', async () => {
    let executions = 0
    const { engine } = createPolicyEngine(
      approvingRequester,
      createRegistry([manifest('action-1', 3, paramsWithValue)])
    )

    await expect(
      engine.execute(
        createInvocation({
          params: { value: 'expected', extra: 'rejected' },
          execute: () => {
            executions += 1
            return 'ran'
          }
        })
      )
    ).rejects.toMatchObject({ reason: 'invalid_params' })
    expect(executions).toBe(0)
  })

  it('audits Tier 3 actions by name and hash without recording params', async () => {
    const params = { path: 'C:\\private\\secret.txt' }
    const { engine, auditEntries } = createPolicyEngine(
      approvingRequester,
      createRegistry([manifest('action-1', 3, z.object({ path: z.string() }).strict())])
    )

    await engine.execute(createInvocation({ params }))

    expect(JSON.stringify(auditEntries)).not.toContain('secret.txt')
    expect(auditEntries).toContainEqual(
      expect.objectContaining({
        actionName: 'Test action-1',
        actionHash: createActionHash({
          toolId: 'test-tool',
          actionId: 'action-1',
          taskId: 'task-1',
          params
        }),
        outcome: 'approval-requested'
      })
    )
  })

  it('passes approval details to the approval card but never includes them in audit entries', async () => {
    const approvalDetails = 'private approval-only detail'
    let receivedDetails: string | undefined
    const approvals = createApprovalRequester(async (input) => {
      receivedDetails = input.details
      return { approved: true }
    })
    const { engine, auditEntries } = createPolicyEngine(approvals)

    await engine.execute(createInvocation({ approvalDetails }))

    expect(receivedDetails).toBe(approvalDetails)
    expect(JSON.stringify(auditEntries)).not.toContain(approvalDetails)
  })

  it('audits cancellation before an approval card with a stable reason and no params', async () => {
    const coordinator = new ApprovalCoordinator()
    let cancellationChecks = 0
    const { engine, auditEntries } = createPolicyEngine(
      coordinator,
      createRegistry([manifest('action-1', 3, z.object({ token: z.string() }).strict())])
    )
    const execute = vi.fn(() => 'must not run')

    await expect(
      engine.execute(
        createInvocation({
          params: { token: 'private-value' },
          isCancelled: () => {
            cancellationChecks += 1
            return cancellationChecks === 2
          },
          execute
        })
      )
    ).rejects.toMatchObject({ reason: 'cancelled' })

    expect(coordinator.listPending()).toHaveLength(0)
    expect(execute).not.toHaveBeenCalled()
    expect(auditEntries).toHaveLength(2)
    expect(auditEntries[0]).toMatchObject({ outcome: 'approval-requested' })
    expect(auditEntries[1]).toMatchObject({
      toolId: 'test-tool',
      actionId: 'action-1',
      taskId: 'task-1',
      tier: 3,
      outcome: 'approval-denied',
      denialReason: 'cancelled'
    })
    expect(JSON.stringify(auditEntries)).not.toContain('private-value')
  })

  it('rechecks cancellation immediately before execution', async () => {
    let cancellationChecks = 0
    const { engine, auditEntries } = createPolicyEngine(approvingRequester)
    const execute = vi.fn(() => 'must not run')

    await expect(
      engine.execute(
        createInvocation({
          isCancelled: () => {
            cancellationChecks += 1
            return cancellationChecks === 4
          },
          execute
        })
      )
    ).rejects.toMatchObject({ reason: 'cancelled' })

    expect(cancellationChecks).toBe(4)
    expect(execute).not.toHaveBeenCalled()
    expect(auditEntries).toContainEqual(
      expect.objectContaining({ outcome: 'blocked', denialReason: 'cancelled' })
    )
  })

  it('denies a task cancelled while its approval card is open', async () => {
    const coordinator = new ApprovalCoordinator()
    const { engine, auditEntries } = createPolicyEngine(coordinator)
    const execute = vi.fn(() => 'must not run')
    const execution = engine.execute(
      createInvocation({
        isCancelled: () => false,
        execute
      })
    )

    await vi.waitFor(() => expect(coordinator.listPending()).toHaveLength(1))
    coordinator.cancelTask('task-1')

    await expect(execution).rejects.toMatchObject({ reason: 'cancelled' })
    expect(execute).not.toHaveBeenCalled()
    expect(auditEntries).toContainEqual(
      expect.objectContaining({
        outcome: 'approval-denied',
        denialReason: 'cancelled'
      })
    )
  })

  it('denies with policy_error when the cancellation check throws after approval', async () => {
    let cancellationChecks = 0
    const { engine, auditEntries } = createPolicyEngine(approvingRequester)
    const execute = vi.fn(() => 'must not run')

    await expect(
      engine.execute(
        createInvocation({
          isCancelled: () => {
            cancellationChecks += 1
            if (cancellationChecks === 3) throw new Error('cancellation state unavailable')
            return false
          },
          execute
        })
      )
    ).rejects.toMatchObject({ reason: 'policy_error' })

    expect(cancellationChecks).toBe(3)
    expect(execute).not.toHaveBeenCalled()
    expect(auditEntries).toContainEqual(
      expect.objectContaining({
        outcome: 'blocked',
        denialReason: 'policy_error'
      })
    )
  })

  it('denies actions missing a manifest', async () => {
    let executions = 0
    const { engine } = createPolicyEngine(approvingRequester)

    await expect(
      engine.execute(
        createInvocation({
          actionId: 'unregistered',
          execute: () => {
            executions += 1
            return 'ran'
          }
        })
      )
    ).rejects.toMatchObject({ reason: 'manifest_missing' })
    expect(executions).toBe(0)
  })

  it('denies invalid or missing manifest tiers', async () => {
    for (const malformed of [
      { ...manifest('action-1', 3), tier: 7 as PolicyTier },
      { ...manifest('action-1', 3), tier: undefined }
    ]) {
      const { engine } = createPolicyEngine(approvingRequester, {
        resolve: () => malformed as ReturnType<typeof manifest>
      })
      await expect(engine.execute(createInvocation())).rejects.toMatchObject({
        reason: 'tier_invalid'
      })
    }
  })

  it('denies if manifest lookup or parameter validation throws', async () => {
    const throwingLookup = createPolicyEngine(approvingRequester, {
      resolve: () => {
        throw new Error('manifest lookup failed')
      }
    })
    await expect(throwingLookup.engine.execute(createInvocation())).rejects.toMatchObject({
      reason: 'policy_error'
    })

    const throwingSchema = z
      .object({ value: z.string() })
      .strict()
      .superRefine(() => {
        throw new Error('schema validation failed')
      })
    const throwingValidation = createPolicyEngine(
      approvingRequester,
      createRegistry([manifest('action-1', 3, throwingSchema)])
    )
    await expect(
      throwingValidation.engine.execute(createInvocation({ params: { value: 'safe' } }))
    ).rejects.toMatchObject({ reason: 'policy_error' })
  })

  it('never executes Tier 4 actions even when approvals would succeed', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 40 }), async (actionId) => {
        let approvalRequests = 0
        let executions = 0
        const registeredActionId = `blocked-${actionId}`
        const approvals = createApprovalRequester(async () => {
          approvalRequests += 1
          return { approved: true }
        })
        const { engine } = createPolicyEngine(
          approvals,
          createRegistry([manifest(registeredActionId, 4)])
        )

        await expect(
          engine.execute(
            createInvocation({
              actionId: registeredActionId,
              execute: () => {
                executions += 1
                return 'must not run'
              }
            })
          )
        ).rejects.toMatchObject({ reason: 'tier_blocked' })
        expect(approvalRequests).toBe(0)
        expect(executions).toBe(0)
      }),
      { numRuns: 100 }
    )
  })

  it('denies new Tier 1-3 actions while the kill switch is engaged', async () => {
    for (const tier of [1, 2, 3] as const) {
      let executions = 0
      let approvalRequests = 0
      const approvals = createApprovalRequester(async () => {
        approvalRequests += 1
        return { approved: true }
      })
      const killSwitch = new KillSwitch()
      killSwitch.engage()
      const { engine } = createPolicyEngine(
        approvals,
        createRegistry([manifest('action-1', tier)]),
        killSwitch
      )

      await expect(
        engine.execute(
          createInvocation({
            execute: () => {
              executions += 1
              return 'must not run'
            },
            ...(tier === 1 ? { undo: () => {} } : {})
          })
        )
      ).rejects.toMatchObject({ reason: 'kill_switch' })
      expect(executions).toBe(0)
      expect(approvalRequests).toBe(0)
    }
  })

  it('records Tier 1 actions in the undo journal', async () => {
    let wasUndone = false
    const { engine, undoJournal } = createPolicyEngine(
      approvingRequester,
      createRegistry([manifest('action-1', 1)])
    )

    await engine.execute(
      createInvocation({
        execute: () => 'completed',
        undo: () => {
          wasUndone = true
        }
      })
    )

    const [entry] = undoJournal.list()
    expect(entry?.actionId).toBe('test-tool.action-1')
    await undoJournal.undo(entry.id)
    expect(wasUndone).toBe(true)
  })

  it('cancels a pending approval when the kill switch engages', async () => {
    const coordinator = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    const { engine } = createPolicyEngine(coordinator, createRegistry(), killSwitch)
    let executions = 0
    const execution = engine.execute(
      createInvocation({
        execute: () => {
          executions += 1
          return 'must not run'
        }
      })
    )

    await vi.waitFor(() => expect(coordinator.listPending()).toHaveLength(1))
    killSwitch.engage()

    await expect(execution).rejects.toMatchObject({ reason: 'kill_switch' })
    expect(coordinator.listPending()).toHaveLength(0)
    expect(executions).toBe(0)
  })

  it('lets Alt+M kill-switch engagement win when approval resolves at the same moment', async () => {
    const coordinator = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    const { engine, auditEntries } = createPolicyEngine(coordinator, createRegistry(), killSwitch)
    let executions = 0
    const execution = engine.execute(
      createInvocation({
        execute: () => {
          executions += 1
          return 'must not run'
        }
      })
    )

    await vi.waitFor(() => expect(coordinator.listPending()).toHaveLength(1))
    const [request] = coordinator.listPending()
    expect(request).toBeDefined()
    if (!request) throw new Error('Expected a pending approval.')

    expect(coordinator.respond(request.id, request.actionHash, true)).toEqual({ accepted: true })
    killSwitch.engage()

    await expect(execution).rejects.toMatchObject({ reason: 'kill_switch' })
    expect(executions).toBe(0)
    expect(auditEntries).toContainEqual(
      expect.objectContaining({ outcome: 'blocked', denialReason: 'kill_switch' })
    )
  })
})

function approvalInput(actionHash: string): ApprovalRequestInput {
  return {
    taskId: 'task-1',
    actionId: 'test-tool.action-1',
    actionName: 'Test action',
    description: 'Approval test.',
    tier: 3,
    actionHash
  }
}

function getOnlyPending(coordinator: ApprovalCoordinator): ApprovalRequest {
  const [request] = coordinator.listPending()
  if (!request) throw new Error('Expected a pending approval.')
  return request
}

const hashA = 'a'.repeat(64)

describe('ApprovalCoordinator', () => {
  it('uses UUID request IDs and consumes a valid response once', async () => {
    const coordinator = new ApprovalCoordinator()
    const result = coordinator.requestApproval(approvalInput(hashA))
    const request = getOnlyPending(coordinator)

    expect(request?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    expect(coordinator.respond(request.id, hashA, true)).toEqual({ accepted: true })
    await expect(result).resolves.toEqual({ approved: true })
    expect(coordinator.respond(request.id, hashA, true)).toEqual({
      accepted: false,
      reason: 'replayed'
    })
  })

  it('rejects a changed hash while preserving the original pending approval', async () => {
    const coordinator = new ApprovalCoordinator()
    const result = coordinator.requestApproval(approvalInput(hashA))
    const request = getOnlyPending(coordinator)

    expect(coordinator.respond(request.id, 'b'.repeat(64), true)).toEqual({
      accepted: false,
      reason: 'hash_mismatch'
    })
    expect(coordinator.listPending()).toHaveLength(1)
    expect(coordinator.respond(request.id, hashA, true)).toEqual({ accepted: true })
    await expect(result).resolves.toEqual({ approved: true })
  })

  it('does not let another action or task use an approval hash', async () => {
    const hashFor = (actionId: string, taskId: string): string =>
      createActionHash({ toolId: 'test-tool', actionId, taskId, params: { path: 'same' } })
    const hashForActionA = hashFor('action-a', 'task-a')
    const hashForActionB = hashFor('action-b', 'task-a')
    const hashForOtherTask = hashFor('action-a', 'task-b')

    for (const [hash, wrongHash] of [
      [hashForActionA, hashForActionB],
      [hashForActionB, hashForActionA],
      [hashForActionA, hashForOtherTask]
    ]) {
      const coordinator = new ApprovalCoordinator()
      const requestResult = coordinator.requestApproval(approvalInput(hash))
      const request = getOnlyPending(coordinator)

      expect(coordinator.respond(request.id, wrongHash, true)).toEqual({
        accepted: false,
        reason: 'hash_mismatch'
      })
      expect(coordinator.respond(request.id, hash, true)).toEqual({ accepted: true })
      await expect(requestResult).resolves.toEqual({ approved: true })
    }
  })

  it('expires approvals using the monotonic timeout and rejects late responses', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    const coordinator = new ApprovalCoordinator(randomUUID, () => monotonicNow, 60_000)
    const result = coordinator.requestApproval(approvalInput(hashA))
    const request = getOnlyPending(coordinator)

    monotonicNow = 60_000
    await vi.advanceTimersByTimeAsync(60_000)

    expect(coordinator.listPending()).toHaveLength(0)
    await expect(result).resolves.toEqual({ approved: false, reason: 'expired' })
    expect(coordinator.respond(request.id, hashA, true)).toEqual({
      accepted: false,
      reason: 'expired'
    })
  })

  it('cancels pending approvals and rejects later responses', async () => {
    const coordinator = new ApprovalCoordinator()
    const result = coordinator.requestApproval(approvalInput(hashA))
    const request = getOnlyPending(coordinator)

    coordinator.cancelPending()

    await expect(result).resolves.toEqual({ approved: false, reason: 'cancelled' })
    expect(coordinator.respond(request.id, hashA, true)).toEqual({
      accepted: false,
      reason: 'cancelled'
    })
  })
})

describe('ToolManifestRegistry', () => {
  it('does not allow registering manifests after startup registration is sealed', () => {
    const registry = createRegistry()

    expect(() => registry.register({ id: 'later', actions: [manifest('other', 3)] })).toThrow(
      'sealed after startup registration'
    )
  })
})
