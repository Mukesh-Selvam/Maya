import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PersistentJobQueue, JobExecutionError } from '../src/main/jobs/job-queue'
import { KillSwitch } from '../src/main/policy/kill-switch'
import { PolicyDeniedError, PolicyEngine } from '../src/main/policy/policy-engine'
import { ToolManifestRegistry } from '../src/main/policy/tool-manifest'
import { InMemoryUndoJournal } from '../src/main/policy/undo-journal'
import { LocalStore } from '../src/main/store/database'
import { createBuiltinTools } from '../src/main/tools/builtins'
import { ApprovedFolderAccess } from '../src/main/tools/folder-access'
import { ToolPluginLoader } from '../src/main/tools/tool-runtime'

describe('Orbit tool runtime', () => {
  let directory: string
  let store: LocalStore

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-tools-'))
    store = new LocalStore(join(directory, 'orbit.sqlite'))
    store.initializeSettings({ startWithWindows: false })
  })

  afterEach(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('denies and audits a file path outside approved folders', async () => {
    const approvedPath = join(directory, 'approved')
    const outsidePath = join(directory, 'outside')
    mkdirSync(approvedPath)
    mkdirSync(outsidePath)
    const outsideFile = join(outsidePath, 'private.txt')
    writeFileSync(outsideFile, 'must not be read')
    const folders = new ApprovedFolderAccess(store)
    folders.add(approvedPath)
    const { loader, audit } = createRuntime(store, folders)

    await expect(
      loader.call(randomUUID(), 'files__read', { path: outsideFile })
    ).rejects.toMatchObject<Partial<PolicyDeniedError>>({ reason: 'permission_denied' })
    expect(store.listToolJobs()).toHaveLength(0)
    expect(audit).toContainEqual(
      expect.objectContaining({ actionId: 'read', denialReason: 'permission_denied' })
    )
    expect(JSON.stringify(audit)).not.toContain(outsideFile)
  })

  it('reads a file beneath an approved root and validates results through a persisted job', async () => {
    const approvedPath = join(directory, 'approved')
    mkdirSync(approvedPath)
    const filePath = join(approvedPath, 'notes.txt')
    writeFileSync(filePath, 'Local notes.')
    const folders = new ApprovedFolderAccess(store)
    folders.add(approvedPath)
    const { loader } = createRuntime(store, folders)

    await expect(
      loader.call(randomUUID(), 'files__read', { path: filePath })
    ).resolves.toMatchObject({
      text: 'Local notes.'
    })
    expect(store.listToolJobs()[0]).toMatchObject({
      toolId: 'files',
      actionId: 'read',
      status: 'succeeded',
      resultJson: null
    })
  })

  it('rejects unknown keys in model-supplied tool arguments', async () => {
    const folders = new ApprovedFolderAccess(store)
    const { loader, audit } = createRuntime(store, folders)

    await expect(
      loader.call(randomUUID(), 'files__read', { path: join(directory, 'missing'), tier: 0 })
    ).rejects.toMatchObject<Partial<PolicyDeniedError>>({ reason: 'invalid_params' })
    expect(audit).toContainEqual(
      expect.objectContaining({ actionId: 'read', denialReason: 'invalid_params' })
    )
  })

  it('keeps file contents out of non-local model tool definitions', () => {
    const folders = new ApprovedFolderAccess(store)
    const { loader } = createRuntime(store, folders)

    const externalTools = loader.definitions({ includeLocalOnly: false }).map((tool) => tool.name)
    const localTools = loader.definitions().map((tool) => tool.name)

    expect(externalTools).not.toContain('files__read')
    expect(externalTools).not.toContain('files__summarize')
    expect(localTools).toContain('files__read')
    expect(localTools).toContain('files__summarize')
  })

  it('retries retryable jobs and persists the terminal status', async () => {
    const queue = new PersistentJobQueue(
      store,
      () => {},
      randomUUID,
      () => new Date(),
      async () => {}
    )
    let runs = 0

    await expect(
      queue.run(
        { taskId: randomUUID(), toolId: 'test', actionId: 'retry', params: {} },
        async () => {
          runs += 1
          if (runs === 1) throw new JobExecutionError('temporary', 'Temporary failure.', true)
          return { ok: true }
        },
        { maxAttempts: 2, timeoutMs: 100 }
      )
    ).resolves.toEqual({ ok: true })
    expect(runs).toBe(2)
    expect(queue.list()[0]).toMatchObject({ status: 'succeeded', attempt: 2 })
  })

  it('aborts and persists cancellation for a running job', async () => {
    const queue = new PersistentJobQueue(store)
    const job = queue.run(
      { taskId: randomUUID(), toolId: 'test', actionId: 'slow', params: {} },
      (_signal) =>
        new Promise((_resolve, reject) => {
          _signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
      { maxAttempts: 1, timeoutMs: 5_000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    const running = queue.list()[0]
    expect(running?.status).toBe('running')
    if (!running) throw new Error('Expected the job to start.')

    queue.cancel(running.id)
    await expect(job).rejects.toMatchObject({ code: 'cancelled' })
    expect(queue.list()[0]).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' })
  })

  it('fails and records a timed-out job', async () => {
    const queue = new PersistentJobQueue(store)
    await expect(
      queue.run(
        { taskId: randomUUID(), toolId: 'test', actionId: 'timeout', params: {} },
        () => new Promise(() => {}),
        { maxAttempts: 1, timeoutMs: 5 }
      )
    ).rejects.toMatchObject({ code: 'timeout' })
    expect(queue.list()[0]).toMatchObject({ status: 'failed', errorCode: 'timeout' })
  })
})

function createRuntime(
  store: LocalStore,
  folders: ApprovedFolderAccess
): {
  loader: ToolPluginLoader
  audit: Array<{ actionId: string; denialReason?: string; outcome: string }>
} {
  const registry = new ToolManifestRegistry()
  const queue = new PersistentJobQueue(store)
  const builtins = createBuiltinTools({
    store,
    folders,
    now: () => new Date(),
    platform: process.platform
  })
  const loader = new ToolPluginLoader(registry, queue)
  for (const manifest of builtins.manifests) loader.registerPlugin(manifest, builtins.handlers)
  loader.seal()
  const audit: Array<{ actionId: string; denialReason?: string; outcome: string }> = []
  const policy = new PolicyEngine({
    manifests: registry,
    approvals: {
      requestApproval: async () => ({ approved: true }),
      cancelPending: () => {}
    },
    authorizePermission: async (permission, params) => {
      if (permission !== 'files.read') return true
      if (typeof params !== 'object' || params === null || !('path' in params)) return false
      return typeof params.path === 'string' && folders.isPathAllowed(params.path)
    },
    audit: { record: (entry) => audit.push(entry) },
    undoJournal: new InMemoryUndoJournal(),
    killSwitch: new KillSwitch(),
    createId: randomUUID
  })
  loader.setPolicyEngine(policy)
  return { loader, audit }
}
