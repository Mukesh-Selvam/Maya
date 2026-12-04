import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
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
import { CodeAgentDiffApprovalParamsSchema } from '../../src/shared/code-agent-diff'
import { CodeAgentWorkspaceManager } from '../../src/main/tools/code-agent/workspace-manager'
import { CODE_AGENT_NETWORK_STATUS } from '../../src/shared/code-agent'

const isWindows = process.platform === 'win32'
const createdRoots: string[] = []

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isWindows)('Code Agent task service', () => {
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
          id: 'review-diff',
          name: 'Approve Code Agent diff review',
          description: 'Review approval only.',
          tier: 3,
          inputSchema: CodeAgentDiffApprovalParamsSchema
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
    const outputBatches: Array<{ taskId: string; text: string }> = []
    const serviceRef: { current: CodeAgentTaskService | undefined } = { current: undefined }
    const rawOutput = 'completed api_key=raw_secret_value_1234567890\n'
    const runner = {
      run: vi.fn(async (request: { taskId: string; workspacePath: string }) => {
        serviceRef.current?.markIsolationVerified(request.taskId)
        writeFileSync(join(request.workspacePath, 'result.txt'), Buffer.alloc(40 * 1024, 0x61))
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
      store,
      policyEngine,
      approvals,
      killSwitch,
      adapters: [adapter],
      detectClis: async () => [detectedCli],
      onTaskChanged: (task) => tasks.push({ id: task.id, status: task.status }),
      onOutput: (batch) => outputBatches.push({ taskId: batch.taskId, text: batch.text }),
      getQuarantine: () => quarantine
    })
    serviceRef.current = service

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

      await waitFor(() => approvals.listPending().length === 1)
      const approval = approvals.listPending()[0]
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
      await waitFor(() =>
        tasks.some((entry) => entry.id === task.id && entry.status === 'finished')
      )
      await waitFor(() => outputBatches.some((batch) => batch.taskId === task.id))

      const visibleOutput = outputBatches
        .filter((batch) => batch.taskId === task.id)
        .map((batch) => batch.text)
        .join('')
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
      await waitFor(() =>
        approvals.listPending().some((request) => request.actionId === 'code-agent.review-diff')
      )
      const diffApproval = approvals
        .listPending()
        .find((request) => request.actionId === 'code-agent.review-diff')
      expect(diffApproval?.tier).toBe(3)
      approvals.respond(diffApproval!.id, diffApproval!.actionHash, true)
      await approvalPromise
      expect(existsSync(join(sourcePath, 'result.txt'))).toBe(false)

      const summary = await service.summarize(task.id)
      expect(summary.label).toBe('AI summary of untrusted output')
    } finally {
      service.dispose()
      store.close()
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
        }
      ]
    })
    manifests.seal()
    const runner = { run: vi.fn(), cancel: vi.fn(async () => undefined) }
    const service = new CodeAgentTaskService({
      runner,
      workspaceManager: new CodeAgentWorkspaceManager({
        rootPath: join(root, 'managed', 'tasks'),
        applicationRoot: join(root, 'orbit-app'),
        protectedRoots: [join(root, 'orbit-app')]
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
      onTaskChanged: () => undefined,
      onOutput: () => undefined,
      getQuarantine: () =>
        new ContentQuarantine({
          structuredChat: async () => JSON.stringify({ summaries: [{ summary: 'unused' }] })
        })
    })
    try {
      await service.initialize()
      const task = await service.start({
        adapterId: adapter.id,
        sourcePath,
        message: 'Stop before execution',
        saveRedactedOutput: false
      })
      await waitFor(() => approvals.listPending().length === 1)
      expect(approvals.listPending()).toHaveLength(1)

      await service.cancel(task.id)
      await waitFor(() =>
        service
          .getState()
          .then((state) =>
            state.tasks.some((entry) => entry.id === task.id && entry.status === 'killed')
          )
      )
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
      await waitFor(() => approvals.listPending().length === 1)
      killSwitch.engage()
      await waitFor(() =>
        service
          .getState()
          .then((state) =>
            state.tasks.some((entry) => entry.id === killSwitchTask.id && entry.status === 'killed')
          )
      )
      expect(approvals.listPending()).toHaveLength(0)
      expect(runner.run).not.toHaveBeenCalled()
      expect(runner.cancel).toHaveBeenCalledWith(killSwitchTask.id, 'kill-switch')
      expect(existsSync(killSwitchTask.workspacePath)).toBe(false)
    } finally {
      service.dispose()
      store.close()
    }
  })
})

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for the Code Agent task state.')
}

function createTaskTestRoot(prefix: string): string {
  return mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', prefix))
}
