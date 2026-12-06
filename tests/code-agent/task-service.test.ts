import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  renameSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContentQuarantine } from '../../src/main/brain/content-quarantine'
import { ApprovalCoordinator } from '../../src/main/policy/approval-coordinator'
import { InMemoryUndoJournal } from '../../src/main/policy/undo-journal'
import { KillSwitch } from '../../src/main/policy/kill-switch'
import { PolicyEngine } from '../../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../../src/main/policy/tool-manifest'
import { LocalStore } from '../../src/main/store/database'
import type { CodeCliAdapter, DetectedCodeCli } from '../../src/main/tools/code-agent/cli-adapter'
import {
  CodeAgentApprovalParamsSchema,
  CodeAgentTaskService
} from '../../src/main/tools/code-agent/task-service'
import {
  CodeAgentDiffApprovalParamsSchema,
  CodeAgentRevertApprovalParamsSchema
} from '../../src/shared/code-agent-diff'
import type { ApprovalRequest } from '../../src/shared/policy'
import { CodeAgentWorkspaceManager } from '../../src/main/tools/code-agent/workspace-manager'
import { CodeAgentCopyOutTransactions } from '../../src/main/tools/code-agent/copy-out-transaction'
import { CODE_AGENT_NETWORK_STATUS } from '../../src/shared/code-agent'
import { removeDirectoryWithRetry } from './test-cleanup'
import { createBeforeQuitShutdownHandler } from '../../src/main/before-quit-shutdown'
import type { CodeAgentProcessResult } from '../../src/main/tools/code-agent/process-runner'

const isWindows = process.platform === 'win32'
const fakeCliPath = join(process.cwd(), 'tests', 'fakes', 'code-agent-cli.mjs')
const createdRoots: string[] = []
const services = new Set<CodeAgentTaskService>()

afterEach(async () => {
  const cleanupErrors: unknown[] = []
  for (const service of services) {
    try {
      await service.dispose()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  services.clear()
  for (const root of createdRoots.splice(0)) {
    try {
      await removeDirectoryWithRetry(root)
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'Task service integration test cleanup failed.')
  }
})

describe.skipIf(!isWindows)('Code Agent task service', { timeout: 60_000 }, () => {
  it('requires Tier 3 approval and forwards only redacted output to the renderer', async () => {
    const root = createTaskTestRoot('orbit-code-agent-service-')
    createdRoots.push(root)
    const sourcePath = join(root, 'source-project')
    const managedRoot = join(root, 'managed')
    mkdirSync(sourcePath)
    writeFileSync(join(sourcePath, 'readme.txt'), 'safe project text')
    const store = new LocalStore(join(root, 'orbit.sqlite'))
    const approvals = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'code-agent',
      actions: [
        {
          id: 'run-task',
          name: 'Run Code Agent task',
          description: 'Run in a restricted offline workspace.',
          tier: 3,
          inputSchema: CodeAgentApprovalParamsSchema
        },
        {
          id: 'copy-out',
          name: 'Apply Code Agent changes to source',
          description: 'Apply the reviewed changes transactionally.',
          tier: 3,
          inputSchema: CodeAgentDiffApprovalParamsSchema
        },
        {
          id: 'revert',
          name: 'Revert Code Agent changes',
          description: 'Restore approved preimages.',
          tier: 3,
          inputSchema: CodeAgentRevertApprovalParamsSchema
        }
      ]
    })
    manifests.seal()
    const policyEngine = new PolicyEngine({
      approvals,
      audit: { record: () => undefined },
      undoJournal: new InMemoryUndoJournal(),
      killSwitch,
      manifests,
      createId: randomUUID
    })
    const adapter: CodeCliAdapter = {
      id: 'offline-fake',
      displayName: 'Offline fake CLI',
      commandNames: ['offline-fake'],
      networkMode: 'offline-capable',
      buildArguments: (message) => ['--task', message]
    }
    const detectedCli: DetectedCodeCli = {
      adapterId: adapter.id,
      displayName: adapter.displayName,
      commandPath: 'C:\\Orbit\\offline-fake.exe',
      executablePath: 'C:\\Orbit\\offline-fake.exe',
      prefixArguments: [],
      version: 'test',
      versionSource: 'unavailable-without-execution',
      networkMode: 'offline-capable',
      launchable: true
    }
    const tasks: Array<{ id: string; status: string }> = []
    const taskStatusWaiters = new Set<TaskStatusWaiter>()
    const outputBatches: Array<{ taskId: string; text: string }> = []
    const outputWaiters = new Set<OutputWaiter>()
    const serviceRef: { current: CodeAgentTaskService | undefined } = { current: undefined }
    const rawOutput = 'completed api_key=raw_secret_value_1234567890\n'
    let runnerInvocation = 0
    const runner = {
      run: vi.fn(async (request: { taskId: string; workspacePath: string }) => {
        runnerInvocation += 1
        serviceRef.current?.markIsolationVerified(request.taskId)
        const fixtureArguments =
          runnerInvocation === 1
            ? ['large', 'result.txt', String(40 * 1024)]
            : ['write', 'result.txt', `result-${runnerInvocation}`]
        execFileSync(process.execPath, [fakeCliPath, 'diff-fixture', ...fixtureArguments], {
          cwd: request.workspacePath,
          encoding: 'utf8',
          shell: false
        })
        serviceRef.current?.handleOutput(request.taskId, {
          stream: 'stdout',
          data: Buffer.from(rawOutput)
        })
        return {
          taskId: request.taskId,
          outcome: 'exited' as const,
          exitCode: 0,
          pid: 100,
          creationTime: '1000',
          stdout: Buffer.from(rawOutput),
          stderr: Buffer.alloc(0)
        }
      }),
      cancel: vi.fn(async () => undefined)
    }
    const route = vi.fn()
    const planner = vi.fn()
    const chat = vi.fn()
    const quarantine = new ContentQuarantine({
      structuredChat: async () => JSON.stringify({ summaries: [{ summary: 'Safe summary.' }] })
    })
    const service = new CodeAgentTaskService({
      runner,
      workspaceManager: new CodeAgentWorkspaceManager({
        rootPath: join(managedRoot, 'tasks'),
        applicationRoot: join(root, 'orbit-app'),
        protectedRoots: [join(root, 'orbit-app')]
      }),
      copyOutTransactions: new CodeAgentCopyOutTransactions({
        rootPath: join(root, 'managed', 'transactions'),
        audit: (action, payload) => store.appendAuditEntry(action, payload),
        recycleFile: async (path) => fakeRecycle(root, path),
        secureDirectory: async () => undefined
      }),
      store,
      policyEngine,
      approvals,
      killSwitch,
      adapters: [adapter],
      detectClis: async () => [detectedCli],
      onTaskChanged: (task) => {
        const state = { id: task.id, status: task.status }
        tasks.push(state)
        for (const waiter of taskStatusWaiters) {
          if (waiter.id === state.id && waiter.status === state.status) {
            taskStatusWaiters.delete(waiter)
            waiter.resolve()
          }
        }
      },
      onOutput: (batch) => {
        const output = { taskId: batch.taskId, text: batch.text }
        outputBatches.push(output)
        for (const waiter of outputWaiters) {
          if (waiter.taskId === output.taskId) {
            outputWaiters.delete(waiter)
            waiter.resolve()
          }
        }
      },
      getQuarantine: () => quarantine
    })
    serviceRef.current = service
    services.add(service)

    try {
      await service.initialize()
      const task = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Fix the test suite',
        saveRedactedOutput: false
      })
      expect(task.status).toBe('queued')
      expect(existsSync(task.workspacePath)).toBe(false)
      expect(runner.run).not.toHaveBeenCalled()

      const taskFinished = waitForTaskStatus(taskStatusWaiters, tasks, task.id, 'finished')
      const taskOutputReceived = waitForTaskOutput(outputWaiters, outputBatches, task.id)
      const approval = await waitForApproval(approvals, (request) => request.taskId === task.id)
      expect(approval?.tier).toBe(3)
      const details = JSON.parse(approval?.details ?? '{}') as {
        exactArgumentList: string[]
        network: string
        workspace: string
      }
      expect(details.exactArgumentList).toEqual(['--task', 'Fix the test suite'])
      expect(details.workspace).toBe(task.workspacePath)
      expect(details.network).toBe(CODE_AGENT_NETWORK_STATUS)

      approvals.respond(approval!.id, approval!.actionHash, true)
      await taskFinished
      await taskOutputReceived
      const visibleOutput = outputBatches.find((batch) => batch.taskId === task.id)?.text ?? ''
      expect(visibleOutput).toContain('[REDACTED]')
      expect(visibleOutput).not.toContain('raw_secret_value_1234567890')
      expect(store.listCodeAgentTasks()[0]?.saveRedactedOutput).toBe(false)
      expect(store.listCodeAgentTasks()[0]?.status).toBe('finished')
      expect(route).not.toHaveBeenCalled()
      expect(planner).not.toHaveBeenCalled()
      expect(chat).not.toHaveBeenCalled()

      const diffReview = await service.prepareDiffReview(task.id)
      expect(diffReview.fileCount).toBe(1)
      expect(diffReview.pages).toHaveLength(2)
      expect(diffReview.pages.join('')).toContain('result.txt')
      await expect(
        service.approveDiffReview(diffReview.reviewId, diffReview.diffHash)
      ).rejects.toThrow(/every diff review page/i)
      expect(() => service.markDiffReviewPageViewed(diffReview.reviewId, 1)).toThrow(
        /displayed in order/i
      )
      await service.markDiffReviewPageViewed(diffReview.reviewId, 0)
      await expect(
        service.approveDiffReview(diffReview.reviewId, diffReview.diffHash)
      ).rejects.toThrow(/every diff review page/i)
      await service.markDiffReviewPageViewed(diffReview.reviewId, 1)
      const approvalPromise = service.approveDiffReview(diffReview.reviewId, diffReview.diffHash)
      const diffApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.copy-out'
      )
      expect(diffApproval?.tier).toBe(3)
      expect(diffApproval?.details).toBe('APPLY: result.txt')
      await expect(
        service.approveDiffReview(diffReview.reviewId, diffReview.diffHash)
      ).rejects.toThrow(/single approval attempt/i)
      approvals.respond(diffApproval!.id, diffApproval!.actionHash, true)
      await approvalPromise
      expect(existsSync(join(sourcePath, 'result.txt'))).toBe(true)
      expect(readFileSync(join(sourcePath, 'result.txt'))).toEqual(
        readFileSync(join(task.workspacePath, 'result.txt'))
      )
      const appliedTransaction = (await service.getRevertStatuses()).find(
        (status) => status.taskId === task.id
      )
      expect(appliedTransaction?.state).toBe('available')
      const revertPromise = service.revertTransaction(
        appliedTransaction!.transactionId,
        appliedTransaction!.currentHashSetHash!
      )
      const revertApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.revert'
      )
      expect(revertApproval?.tier).toBe(3)
      expect(revertApproval?.details).toBe('MOVE TO RECYCLE BIN: result.txt')
      await expect(
        service.revertTransaction(
          appliedTransaction!.transactionId,
          appliedTransaction!.currentHashSetHash!
        )
      ).rejects.toThrow(/already pending/i)
      approvals.respond(revertApproval!.id, revertApproval!.actionHash, true)
      await revertPromise
      expect(existsSync(join(sourcePath, 'result.txt'))).toBe(false)
      expect(
        (await service.getRevertStatuses()).find(
          (status) => status.transactionId === appliedTransaction!.transactionId
        )?.state
      ).toBe('reverted')
      writeFileSync(
        join(sourcePath, 'result.txt'),
        readFileSync(join(task.workspacePath, 'result.txt'))
      )
      const summary = await service.summarize(task.id)
      expect(summary.label).toBe('AI summary of untrusted output')

      const startAndFinishTask = async (message: string): Promise<CodeAgentTask> => {
        const nextTask = await service.start({
          adapterId: adapter.id,
          sourcePath,
          message,
          saveRedactedOutput: false
        })
        const taskFinished = waitForTaskStatus(taskStatusWaiters, tasks, nextTask.id, 'finished')
        const runApproval = await waitForApproval(
          approvals,
          (request) => request.actionId === 'code-agent.run-task'
        )
        approvals.respond(runApproval!.id, runApproval!.actionHash, true)
        await taskFinished
        return nextTask
      }

      const cancelledTask = await startAndFinishTask('Create a review to cancel')
      const cancelledReview = await service.prepareDiffReview(cancelledTask.id)
      for (let pageIndex = 0; pageIndex < cancelledReview.pages.length; pageIndex += 1) {
        await service.markDiffReviewPageViewed(cancelledReview.reviewId, pageIndex)
      }
      const cancelledApprovalPromise = service.approveDiffReview(
        cancelledReview.reviewId,
        cancelledReview.diffHash
      )
      const cancelledApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.copy-out'
      )
      service.cancelDiffReview(cancelledReview.reviewId)
      expect(approvals.respond(cancelledApproval!.id, cancelledApproval!.actionHash, true)).toEqual(
        { accepted: false, reason: 'cancelled' }
      )
      await expect(cancelledApprovalPromise).rejects.toThrow()
      expect(readFileSync(join(sourcePath, 'result.txt'), 'utf8')).toBe('a'.repeat(40 * 1024))

      const staleTask = await startAndFinishTask('Create a review with a stale preimage')
      const staleReview = await service.prepareDiffReview(staleTask.id)
      for (let pageIndex = 0; pageIndex < staleReview.pages.length; pageIndex += 1) {
        await service.markDiffReviewPageViewed(staleReview.reviewId, pageIndex)
      }
      const staleApprovalPromise = service.approveDiffReview(
        staleReview.reviewId,
        staleReview.diffHash
      )
      const staleApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.copy-out'
      )
      writeFileSync(join(sourcePath, 'result.txt'), 'external edit after approval request')
      approvals.respond(staleApproval!.id, staleApproval!.actionHash, true)
      await expect(staleApprovalPromise).rejects.toThrow(/changed|stale|preimage/i)
      expect(readFileSync(join(sourcePath, 'result.txt'), 'utf8')).toBe(
        'external edit after approval request'
      )

      const killSwitchRevertTask = await startAndFinishTask('Create a transaction for kill switch')
      const killSwitchRevertReview = await service.prepareDiffReview(killSwitchRevertTask.id)
      for (let pageIndex = 0; pageIndex < killSwitchRevertReview.pages.length; pageIndex += 1) {
        await service.markDiffReviewPageViewed(killSwitchRevertReview.reviewId, pageIndex)
      }
      const killSwitchCopyPromise = service.approveDiffReview(
        killSwitchRevertReview.reviewId,
        killSwitchRevertReview.diffHash
      )
      const killSwitchCopyApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.copy-out'
      )
      approvals.respond(killSwitchCopyApproval!.id, killSwitchCopyApproval!.actionHash, true)
      await killSwitchCopyPromise
      const killSwitchTransaction = (await service.getRevertStatuses()).find(
        (status) => status.taskId === killSwitchRevertTask.id
      )!
      const killSwitchRevertPromise = service.revertTransaction(
        killSwitchTransaction.transactionId,
        killSwitchTransaction.currentHashSetHash!
      )
      await waitForApproval(approvals, (request) => request.actionId === 'code-agent.revert')
      killSwitch.engage()
      await expect(killSwitchRevertPromise).rejects.toThrow()
      expect(readFileSync(join(sourcePath, 'result.txt'), 'utf8')).toBe('result-4')
      writeFileSync(join(sourcePath, 'result.txt'), 'external edit after approval request')
      killSwitch.release()

      const racedTask = await startAndFinishTask('Create a review for the kill switch race')
      const racedReview = await service.prepareDiffReview(racedTask.id)
      for (let pageIndex = 0; pageIndex < racedReview.pages.length; pageIndex += 1) {
        await service.markDiffReviewPageViewed(racedReview.reviewId, pageIndex)
      }
      const racedApprovalPromise = service.approveDiffReview(
        racedReview.reviewId,
        racedReview.diffHash
      )
      const racedApproval = await waitForApproval(
        approvals,
        (request) => request.actionId === 'code-agent.copy-out'
      )
      approvals.respond(racedApproval!.id, racedApproval!.actionHash, true)
      killSwitch.engage()
      await expect(racedApprovalPromise).rejects.toThrow()
      expect(readFileSync(join(sourcePath, 'result.txt'), 'utf8')).toBe(
        'external edit after approval request'
      )
    } finally {
      try {
        await service.dispose()
      } finally {
        store.close()
      }
    }
  })

  it('cancels queued Code Agent approvals without creating workspaces or starting the CLI', async () => {
    const root = createTaskTestRoot('orbit-code-agent-cancel-')
    createdRoots.push(root)
    const sourcePath = join(root, 'source-project')
    mkdirSync(sourcePath)
    writeFileSync(join(sourcePath, 'readme.txt'), 'safe project text')
    const store = new LocalStore(join(root, 'orbit.sqlite'))
    const approvals = new ApprovalCoordinator()
    const killSwitch = new KillSwitch()
    const adapter: CodeCliAdapter = {
      id: 'offline-fake',
      displayName: 'Offline fake CLI',
      commandNames: ['offline-fake'],
      networkMode: 'offline-capable',
      buildArguments: (message) => ['--task', message]
    }
    const detectedCli: DetectedCodeCli = {
      adapterId: adapter.id,
      displayName: adapter.displayName,
      commandPath: 'C:\\Orbit\\offline-fake.exe',
      executablePath: 'C:\\Orbit\\offline-fake.exe',
      prefixArguments: [],
      version: 'test',
      versionSource: 'unavailable-without-execution',
      networkMode: 'offline-capable',
      launchable: true
    }
    const manifests = new ToolManifestRegistry()
    manifests.register({
      id: 'code-agent',
      actions: [
        {
          id: 'run-task',
          name: 'Run Code Agent task',
          description: 'Run in a restricted offline workspace.',
          tier: 3,
          inputSchema: CodeAgentApprovalParamsSchema
        },
        {
          id: 'revert',
          name: 'Revert Code Agent changes',
          description: 'Restore approved preimages.',
          tier: 3,
          inputSchema: CodeAgentRevertApprovalParamsSchema
        }
      ]
    })
    manifests.seal()
    const runnerResults = new Map<string, (result: CodeAgentProcessResult) => void>()
    const serviceRef: { current: CodeAgentTaskService | undefined } = { current: undefined }
    const runner = {
      run: vi.fn(async (request: { taskId: string }): Promise<CodeAgentProcessResult> => {
        serviceRef.current?.markIsolationVerified(request.taskId)
        return await new Promise((resolve) => runnerResults.set(request.taskId, resolve))
      }),
      cancel: vi.fn(async (taskId: string) => {
        runnerResults.get(taskId)?.({
          taskId,
          outcome: 'cancelled',
          exitCode: -1,
          pid: 100,
          creationTime: '1000',
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0)
        })
      })
    }
    const tasks: Array<{ id: string; status: string }> = []
    const taskStatusWaiters = new Set<TaskStatusWaiter>()
    const service = new CodeAgentTaskService({
      runner,
      workspaceManager: new CodeAgentWorkspaceManager({
        rootPath: join(root, 'managed', 'tasks'),
        applicationRoot: join(root, 'orbit-app'),
        protectedRoots: [join(root, 'orbit-app')]
      }),
      copyOutTransactions: new CodeAgentCopyOutTransactions({
        rootPath: join(root, 'managed', 'transactions'),
        audit: (action, payload) => store.appendAuditEntry(action, payload),
        recycleFile: async (path) => fakeRecycle(root, path),
        secureDirectory: async () => undefined
      }),
      store,
      policyEngine: new PolicyEngine({
        approvals,
        audit: { record: () => undefined },
        undoJournal: new InMemoryUndoJournal(),
        killSwitch,
        manifests,
        createId: randomUUID
      }),
      approvals,
      killSwitch,
      adapters: [adapter],
      detectClis: async () => [detectedCli],
      onTaskChanged: (task) => {
        const state = { id: task.id, status: task.status }
        tasks.push(state)
        for (const waiter of taskStatusWaiters) {
          if (waiter.id === state.id && waiter.status === state.status) {
            taskStatusWaiters.delete(waiter)
            waiter.resolve()
          }
        }
      },
      onOutput: () => undefined,
      getQuarantine: () =>
        new ContentQuarantine({
          structuredChat: async () => JSON.stringify({ summaries: [{ summary: 'unused' }] })
        })
    })
    services.add(service)
    serviceRef.current = service
    try {
      await service.initialize()
      const task = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Stop before execution',
        saveRedactedOutput: false
      })
      await waitForApproval(approvals, (request) => request.taskId === task.id)
      expect(approvals.listPending()).toHaveLength(1)

      const taskKilled = waitForTaskStatus(taskStatusWaiters, tasks, task.id, 'killed')
      await service.cancel(task.id)
      await taskKilled
      expect(approvals.listPending()).toHaveLength(0)
      expect(runner.run).not.toHaveBeenCalled()
      expect(runner.cancel).toHaveBeenCalledWith(task.id, 'user')
      expect(existsSync(task.workspacePath)).toBe(false)

      const killSwitchTask = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Stop with kill switch',
        saveRedactedOutput: false
      })
      await waitForApproval(approvals, (request) => request.taskId === killSwitchTask.id)
      const killSwitchTaskKilled = waitForTaskStatus(
        taskStatusWaiters,
        tasks,
        killSwitchTask.id,
        'killed'
      )
      killSwitch.engage()
      await killSwitchTaskKilled
      expect(approvals.listPending()).toHaveLength(0)
      expect(runner.run).not.toHaveBeenCalled()
      expect(runner.cancel).toHaveBeenCalledWith(killSwitchTask.id, 'kill-switch')
      expect(existsSync(killSwitchTask.workspacePath)).toBe(false)

      killSwitch.release()
      const activeTask = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Keep a fake task running until app quit',
        saveRedactedOutput: false
      })
      const activeApproval = await waitForApproval(
        approvals,
        (request) => request.taskId === activeTask.id
      )
      const activeStatus = waitForTaskStatus(taskStatusWaiters, tasks, activeTask.id, 'running')
      approvals.respond(activeApproval.id, activeApproval.actionHash, true)
      await activeStatus
      expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ taskId: activeTask.id }))

      const pendingTask = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Leave an approval open until app quit',
        saveRedactedOutput: false
      })
      const pendingApproval = await waitForApproval(
        approvals,
        (request) => request.taskId === pendingTask.id
      )
      expect(approvals.listPending()).toContainEqual(pendingApproval)

      let markQuitCalled!: () => void
      const quitCalled = new Promise<void>((resolve) => {
        markQuitCalled = resolve
      })
      const appQuit = vi.fn(markQuitCalled)
      const beforeQuit = createBeforeQuitShutdownHandler({
        getDisposers: () => {
          approvals.cancelPending()
          return [() => service.dispose()]
        },
        onComplete: ({ timedOut, errors }) => {
          expect(timedOut).toBe(false)
          expect(errors).toEqual([])
          appQuit()
        },
        timeoutMs: 5_000
      })
      const preventDefault = vi.fn()
      expect(beforeQuit({ preventDefault })).toBe(true)
      expect(preventDefault).toHaveBeenCalledOnce()
      await quitCalled

      expect(appQuit).toHaveBeenCalledOnce()
      expect(approvals.listPending()).toEqual([])
      expect(approvals.respond(pendingApproval.id, pendingApproval.actionHash, true)).toEqual({
        accepted: false,
        reason: 'cancelled'
      })
      expect(runner.cancel).toHaveBeenCalledWith(activeTask.id, 'user')
      expect(tasks.filter(({ id }) => id === activeTask.id).at(-1)?.status).toBe('killed')
      expect(tasks.filter(({ id }) => id === pendingTask.id).at(-1)?.status).toBe('killed')
    } finally {
      try {
        await service.dispose()
      } finally {
        store.close()
      }
    }
  })
})

interface TaskStatusWaiter {
  id: string
  status: string
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface OutputWaiter {
  taskId: string
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function waitForTaskStatus(
  waiters: Set<TaskStatusWaiter>,
  tasks: readonly { id: string; status: string }[],
  id: string,
  status: string
): Promise<void> {
  if (tasks.some((task) => task.id === id && task.status === status)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const waiter: TaskStatusWaiter = {
      id,
      status,
      resolve: () => {
        clearTimeout(waiter.timer)
        resolve()
      },
      reject,
      timer: setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error(`Timed out waiting for task ${id} to reach ${status}.`))
      }, 50_000)
    }
    waiters.add(waiter)
  })
}

function waitForApproval(
  approvals: ApprovalCoordinator,
  predicate: (request: ApprovalRequest) => boolean
): Promise<ApprovalRequest> {
  const findRequest = (): ApprovalRequest | undefined => approvals.listPending().find(predicate)
  const existing = findRequest()
  if (existing) return Promise.resolve(existing)
  return new Promise((resolve, reject) => {
    const unsubscribe = approvals.subscribe(() => {
      const request = findRequest()
      if (request) {
        clearTimeout(timer)
        unsubscribe()
        resolve(request)
      }
    })
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error('Timed out waiting for the expected approval request.'))
    }, 50_000)
  })
}

function waitForTaskOutput(
  waiters: Set<OutputWaiter>,
  batches: readonly { taskId: string; text: string }[],
  taskId: string
): Promise<void> {
  if (batches.some((batch) => batch.taskId === taskId)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const waiter: OutputWaiter = {
      taskId,
      resolve: () => {
        clearTimeout(waiter.timer)
        resolve()
      },
      reject,
      timer: setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error(`Timed out waiting for task ${taskId} output.`))
      }, 50_000)
    }
    waiters.add(waiter)
  })
}

function createTaskTestRoot(prefix: string): string {
  return mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', prefix))
}

async function fakeRecycle(root: string, path: string): Promise<void> {
  const recycleRoot = join(root, 'fake-recycle-bin')
  mkdirSync(recycleRoot, { recursive: true })
  renameSync(path, join(recycleRoot, randomUUID()))
}
