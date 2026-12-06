import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rename as renameAsync,
  renameSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { drainTestOperations, removeDirectoryWithRetry, trackAsyncMethods } from './test-cleanup'
import {
  createCodeAgentCopyOutPlan,
  createCodeAgentDiffReview,
  type CodeAgentDiffSnapshot
} from '../../src/main/tools/code-agent/diff-review'
import {
  CodeAgentCopyOutTransactions,
  SimulatedCodeAgentCrash,
  type CodeAgentCopyOutTransactionOptions
} from '../../src/main/tools/code-agent/copy-out-transaction'
import { CodeAgentWorkspaceManager } from '../../src/main/tools/code-agent/workspace-manager'
import type { AuditPayload } from '../../src/main/store/database'

const isWindows = process.platform === 'win32'
const fakeCliPath = join(process.cwd(), 'tests', 'fakes', 'code-agent-cli.mjs')
const temporaryRoots: string[] = []

afterEach(async () => {
  let drainError: unknown
  try {
    await drainTestOperations()
  } catch (error) {
    drainError = error
  }
  const cleanupErrors: unknown[] = []
  for (const root of temporaryRoots.splice(0)) {
    try {
      await removeDirectoryWithRetry(root)
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (drainError || cleanupErrors.length > 0) {
    throw new AggregateError(
      [drainError, ...cleanupErrors].filter((error) => error !== undefined),
      'Copy-out integration test cleanup failed.'
    )
  }
})

describe.skipIf(!isWindows)('Code Agent copy-out transaction journal', { timeout: 60_000 }, () => {
  it('flushes the applying journal and preimage before the first target mutation', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const observed: string[] = []
    const transactionPath = join(fixture.root, 'managed', 'transactions', transactionId)
    const manager = createManager(fixture.root, {
      faultInjector: (point) => {
        if (point === 'after-applying-journal-flushed') {
          observed.push('applying-journal')
          expect(readJournalState(fixture.root, transactionId)).toBe('applying')
          expect(existsSync(join(transactionPath, 'preimage-0000.bin'))).toBe(true)
          expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
        }
        if (point === 'after-target-validated') {
          observed.push('first-target')
          expect(readJournalState(fixture.root, transactionId)).toBe('applying')
          expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
        }
      }
    })

    await apply(manager, fixture, plan, transactionId)

    expect(observed).toEqual(['applying-journal', 'first-target'])
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('approved update')
  })

  it('fails closed when cleanup finds a junction to an outside canary', async () => {
    const fixture = await createFixture()
    const transactionId = randomUUID()
    const transactionPath = join(fixture.root, 'managed', 'transactions', transactionId)
    const outsidePath = join(fixture.root, 'outside')
    const canaryPath = join(outsidePath, 'do-not-delete.txt')
    mkdirSync(transactionPath, { recursive: true })
    mkdirSync(outsidePath)
    writeFileSync(canaryPath, 'still here')
    symlinkSync(outsidePath, join(transactionPath, 'outside-junction'), 'junction')

    await expect(createManager(fixture.root).initialize()).rejects.toThrow(/reparse point/i)
    expect(readFileSync(canaryPath, 'utf8')).toBe('still here')
    expect(existsSync(join(transactionPath, 'outside-junction'))).toBe(true)
  })

  it.each(['EPERM', 'EBUSY'] as const)(
    'rolls back and reports actionable guidance when a target rename fails with %s',
    async (code) => {
      const fixture = await createFixture()
      writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
      const plan = await preparePlan(fixture)
      const transactionId = randomUUID()
      let failNextRename = true
      const manager = createManager(fixture.root, {
        renamePath: async (source, destination) => {
          if (failNextRename) {
            failNextRename = false
            throw Object.assign(new Error('locked'), { code })
          }
          await renameAsync(source, destination)
        }
      })

      await expect(apply(manager, fixture, plan, transactionId)).rejects.toThrow(
        /open in an editor or locked by antivirus/i
      )
      expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
      expect(readJournalState(fixture.root, transactionId)).toBe('rolled_back')
    }
  )

  it('recovers the preimage after a simulated crash during apply on startup', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const crashedManager = createManager(fixture.root, {
      faultInjector: (point, fileIndex) => {
        if (point === 'after-file-applied' && fileIndex === 1) {
          throw new SimulatedCodeAgentCrash()
        }
      }
    })

    await expect(apply(crashedManager, fixture, plan, transactionId)).rejects.toBeInstanceOf(
      SimulatedCodeAgentCrash
    )
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('approved update')

    await createManager(fixture.root).initialize()
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
    expect(readJournalState(fixture.root, transactionId)).toBe('rolled_back')
  })

  it('moves an applied deletion to Recycle Bin and restores it from backup after the bin is emptied', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'delete', 'readme.txt')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const manager = createManager(fixture.root)

    await apply(manager, fixture, plan, transactionId)

    expect(existsSync(join(fixture.sourcePath, 'readme.txt'))).toBe(false)
    const recycleBin = join(fixture.root, 'fake-recycle-bin')
    const recycledFiles = readdirSync(recycleBin)
    expect(recycledFiles).toHaveLength(1)
    expect(readFileSync(join(recycleBin, recycledFiles[0]!), 'utf8')).toBe('original\n')
    expect(
      readFileSync(
        join(fixture.root, 'managed', 'transactions', transactionId, 'preimage-0000.bin'),
        'utf8'
      )
    ).toBe('original\n')

    for (const recycledFile of recycledFiles) {
      await removeDirectoryWithRetry(join(recycleBin, recycledFile))
    }
    const status = await manager.getRevertStatus(transactionId)
    expect(status.state).toBe('available')
    await manager.revert({
      transactionId,
      currentHashSetHash: status.currentHashSetHash!,
      isCancelled: () => false
    })
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
  })

  it('rolls back a deletion if Recycle Bin handling fails', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'delete', 'readme.txt')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const manager = createManager(fixture.root, {
      recycleFile: async (path) => {
        await fakeRecycle(fixture.root, path)
        throw new Error('injected Recycle Bin failure')
      }
    })

    await expect(apply(manager, fixture, plan, transactionId)).rejects.toThrow(
      /could not move the approved deletion to the Recycle Bin/i
    )
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
    expect(readJournalState(fixture.root, transactionId)).toBe('rolled_back')
    expect(readdirSync(join(fixture.root, 'fake-recycle-bin'))).toHaveLength(1)
  })

  it('recovers a deleted preimage after a crash between recycling and journal recording', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'delete', 'readme.txt')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const crashedManager = createManager(fixture.root, {
      faultInjector: (point) => {
        if (point === 'after-delete-recycled') throw new SimulatedCodeAgentCrash()
      }
    })

    await expect(apply(crashedManager, fixture, plan, transactionId)).rejects.toBeInstanceOf(
      SimulatedCodeAgentCrash
    )
    expect(existsSync(join(fixture.sourcePath, 'readme.txt'))).toBe(false)
    expect(readdirSync(join(fixture.root, 'fake-recycle-bin'))).toHaveLength(1)

    await createManager(fixture.root).initialize()

    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
    expect(readdirSync(join(fixture.root, 'fake-recycle-bin'))).toHaveLength(1)
    expect(readJournalState(fixture.root, transactionId)).toBe('rolled_back')
  })

  it('rolls back all preimages when file 7 of 12 fails', async () => {
    const fixture = await createFixture(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [`file-${index}.txt`, `before-${index}\n`])
      )
    )
    for (let index = 0; index < 12; index += 1) {
      writeFixtureChange(fixture, 'write', `file-${index}.txt`, `after-${index}\n`)
    }
    const plan = await preparePlan(fixture)
    const manager = createManager(fixture.root, {
      faultInjector: (point, fileIndex) => {
        if (point === 'after-file-applied' && fileIndex === 7)
          throw new Error('injected file 7 failure')
      }
    })

    await expect(apply(manager, fixture, plan)).rejects.toThrow('injected file 7 failure')
    for (let index = 0; index < 12; index += 1) {
      expect(readFileSync(join(fixture.sourcePath, `file-${index}.txt`), 'utf8')).toBe(
        `before-${index}\n`
      )
    }
  })

  it('rolls back on cancellation between file writes', async () => {
    const fixture = await createFixture({
      'first.txt': 'before-first\n',
      'second.txt': 'before-second\n'
    })
    writeFixtureChange(fixture, 'write', 'first.txt', 'after-first\n')
    writeFixtureChange(fixture, 'write', 'second.txt', 'after-second\n')
    const plan = await preparePlan(fixture)
    let cancelled = false
    const manager = createManager(fixture.root, {
      faultInjector: (point) => {
        if (point === 'after-file-applied') cancelled = true
      }
    })

    await expect(
      manager.apply({
        transactionId: randomUUID(),
        taskId: fixture.snapshot.taskId,
        sourceRoot: fixture.snapshot.sourceRoot,
        diffHash: plan.diffHash,
        preimageSetHash: plan.preimageSetHash,
        files: plan.files,
        isCancelled: () => cancelled
      })
    ).rejects.toThrow(/cancelled/i)
    expect(readFileSync(join(fixture.sourcePath, 'first.txt'), 'utf8')).toBe('before-first\n')
    expect(readFileSync(join(fixture.sourcePath, 'second.txt'), 'utf8')).toBe('before-second\n')
  })

  it('rejects a stale source edited after approval before writing any file', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved readme')
    writeFixtureChange(fixture, 'write', 'new.txt', 'new payload')
    const plan = await preparePlan(fixture)
    writeFileSync(join(fixture.sourcePath, 'readme.txt'), 'edited after approval')

    await expect(apply(createManager(fixture.root), fixture, plan)).rejects.toThrow(
      /preimage changed/i
    )
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe(
      'edited after approval'
    )
    expect(() => readFileSync(join(fixture.sourcePath, 'new.txt'))).toThrow()
  })

  it('revalidates the destination after a junction is swapped in following validation', async () => {
    const fixture = await createFixture({ 'nested/readme.txt': 'original\n' })
    writeFixtureChange(fixture, 'write', 'nested/readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    const outside = join(fixture.root, 'outside')
    mkdirSync(outside)
    const sourceNested = join(fixture.sourcePath, 'nested')
    const heldDirectory = join(fixture.sourcePath, 'nested-held')
    const manager = createManager(fixture.root, {
      faultInjector: (point, fileIndex) => {
        if (point !== 'after-target-validated' || fileIndex !== 1) return
        renameSync(sourceNested, heldDirectory)
        symlinkSync(outside, sourceNested, 'junction')
      }
    })

    try {
      await expect(apply(manager, fixture, plan)).rejects.toThrow()
      expect(() => readFileSync(join(outside, 'readme.txt'))).toThrow()
    } finally {
      await removeDirectoryWithRetry(sourceNested)
      renameSync(heldDirectory, sourceNested)
    }
    expect(readFileSync(join(sourceNested, 'readme.txt'), 'utf8')).toBe('original\n')
  })

  it('reverts a clean transaction and moves newly added files to the Recycle Bin', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update\n')
    writeFixtureChange(fixture, 'write', 'new.txt', 'new content\n')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const audit = vi.fn<(action: string, payload: AuditPayload) => void>()
    const manager = createManager(fixture.root, { audit })
    await apply(manager, fixture, plan, transactionId)
    const status = await manager.getRevertStatus(transactionId)
    expect(status.state).toBe('available')

    await manager.revert({
      transactionId,
      currentHashSetHash: status.currentHashSetHash!,
      isCancelled: () => false
    })

    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
    expect(existsSync(join(fixture.sourcePath, 'new.txt'))).toBe(false)
    const recycledFiles = readdirSync(join(fixture.root, 'fake-recycle-bin'))
    expect(recycledFiles).toHaveLength(1)
    expect(readFileSync(join(fixture.root, 'fake-recycle-bin', recycledFiles[0]!), 'utf8')).toBe(
      'new content\n'
    )
    expect((await manager.getRevertStatus(transactionId)).state).toBe('reverted')
    for (const [, payload] of audit.mock.calls) {
      expect(Object.keys(payload).sort()).toEqual([
        'diffHash',
        'preimageSetHash',
        'transactionHash'
      ])
    }
  })

  it('reports all source conflicts and changes nothing before revert', async () => {
    const fixture = await createFixture({
      'first.txt': 'before-first\n',
      'second.txt': 'before-second\n'
    })
    writeFixtureChange(fixture, 'write', 'first.txt', 'after-first\n')
    writeFixtureChange(fixture, 'write', 'second.txt', 'after-second\n')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const manager = createManager(fixture.root)
    await apply(manager, fixture, plan, transactionId)
    writeFileSync(join(fixture.sourcePath, 'second.txt'), 'user edit\n')

    const status = await manager.getRevertStatus(transactionId)
    expect(status.state).toBe('conflict')
    expect(
      status.files.filter((file) => file.state === 'conflict').map((file) => file.path)
    ).toEqual(['second.txt'])
    await expect(
      manager.revert({
        transactionId,
        currentHashSetHash: status.currentHashSetHash!,
        isCancelled: () => false
      })
    ).rejects.toThrow(/not currently available/i)
    expect(readFileSync(join(fixture.sourcePath, 'first.txt'), 'utf8')).toBe('after-first\n')
    expect(readFileSync(join(fixture.sourcePath, 'second.txt'), 'utf8')).toBe('user edit\n')
  })

  it('rejects a stale hash-bound revert before changing any source file', async () => {
    const fixture = await createFixture({
      'first.txt': 'before-first\n',
      'second.txt': 'before-second\n'
    })
    writeFixtureChange(fixture, 'write', 'first.txt', 'after-first\n')
    writeFixtureChange(fixture, 'write', 'second.txt', 'after-second\n')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const manager = createManager(fixture.root)
    await apply(manager, fixture, plan, transactionId)
    const status = await manager.getRevertStatus(transactionId)
    writeFileSync(join(fixture.sourcePath, 'first.txt'), 'edited after approval request\n')

    await expect(
      manager.revert({
        transactionId,
        currentHashSetHash: status.currentHashSetHash!,
        isCancelled: () => false
      })
    ).rejects.toThrow(/not currently available/i)
    expect(readFileSync(join(fixture.sourcePath, 'first.txt'), 'utf8')).toBe(
      'edited after approval request\n'
    )
    expect(readFileSync(join(fixture.sourcePath, 'second.txt'), 'utf8')).toBe('after-second\n')
  })

  it('refuses revert after the preimage backup retention period expires', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    let now = new Date('2026-01-01T00:00:00.000Z')
    const transactionId = randomUUID()
    const manager = createManager(fixture.root, { now: () => now, retentionMs: 1_000 })
    await apply(manager, fixture, plan, transactionId)
    now = new Date('2026-01-01T00:00:02.000Z')

    const status = await manager.getRevertStatus(transactionId)
    expect(status.state).toBe('expired')
    await expect(
      manager.revert({
        transactionId,
        currentHashSetHash: 'a'.repeat(64),
        isCancelled: () => false
      })
    ).rejects.toThrow(/not currently available/i)
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('approved update')
  })

  it('rejects a second revert after the transaction was reverted', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()
    const manager = createManager(fixture.root)
    await apply(manager, fixture, plan, transactionId)
    const status = await manager.getRevertStatus(transactionId)
    await manager.revert({
      transactionId,
      currentHashSetHash: status.currentHashSetHash!,
      isCancelled: () => false
    })

    await expect(
      manager.revert({
        transactionId,
        currentHashSetHash: status.currentHashSetHash!,
        isCancelled: () => false
      })
    ).rejects.toThrow(/not currently available/i)
    expect(readFileSync(join(fixture.sourcePath, 'readme.txt'), 'utf8')).toBe('original\n')
  })

  it('rolls forward to the applied state when Alt+M cancels during revert', async () => {
    const fixture = await createFixture({
      'first.txt': 'before-first\n',
      'second.txt': 'before-second\n'
    })
    writeFixtureChange(fixture, 'write', 'first.txt', 'after-first\n')
    writeFixtureChange(fixture, 'write', 'second.txt', 'after-second\n')
    const plan = await preparePlan(fixture)
    let cancelled = false
    const manager = createManager(fixture.root, {
      faultInjector: (point, fileIndex) => {
        if (point === 'after-revert-file-applied' && fileIndex === 1) cancelled = true
      }
    })
    const transactionId = randomUUID()
    await apply(manager, fixture, plan, transactionId)
    const status = await manager.getRevertStatus(transactionId)

    await expect(
      manager.revert({
        transactionId,
        currentHashSetHash: status.currentHashSetHash!,
        isCancelled: () => cancelled
      })
    ).rejects.toThrow(/cancelled/i)
    expect(readFileSync(join(fixture.sourcePath, 'first.txt'), 'utf8')).toBe('after-first\n')
    expect(readFileSync(join(fixture.sourcePath, 'second.txt'), 'utf8')).toBe('after-second\n')
    expect((await manager.getRevertStatus(transactionId)).state).toBe('available')
  })

  it('rolls forward an interrupted revert during startup recovery', async () => {
    const fixture = await createFixture({
      'first.txt': 'before-first\n',
      'second.txt': 'before-second\n'
    })
    writeFixtureChange(fixture, 'write', 'first.txt', 'after-first\n')
    writeFixtureChange(fixture, 'write', 'second.txt', 'after-second\n')
    const plan = await preparePlan(fixture)
    const crashedManager = createManager(fixture.root, {
      faultInjector: (point, fileIndex) => {
        if (point === 'after-revert-file-applied' && fileIndex === 1) {
          throw new SimulatedCodeAgentCrash()
        }
      }
    })
    const transactionId = randomUUID()
    await apply(crashedManager, fixture, plan, transactionId)
    const status = await crashedManager.getRevertStatus(transactionId)
    await expect(
      crashedManager.revert({
        transactionId,
        currentHashSetHash: status.currentHashSetHash!,
        isCancelled: () => false
      })
    ).rejects.toBeInstanceOf(SimulatedCodeAgentCrash)
    expect(readJournalState(fixture.root, transactionId)).toBe('reverting')

    const recoveredManager = createManager(fixture.root)
    await recoveredManager.initialize()
    expect(readJournalState(fixture.root, transactionId)).toBe('applied')
    expect(readFileSync(join(fixture.sourcePath, 'first.txt'), 'utf8')).toBe('after-first\n')
    expect(readFileSync(join(fixture.sourcePath, 'second.txt'), 'utf8')).toBe('after-second\n')
  })

  it('retains transaction metadata after expiring its preimage backups', async () => {
    const fixture = await createFixture()
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    let now = new Date('2026-01-01T00:00:00.000Z')
    const transactionId = randomUUID()
    const manager = createManager(fixture.root, { now: () => now })
    await apply(manager, fixture, plan, transactionId)
    expect(readJournalState(fixture.root, transactionId)).toBe('applied')
    now = new Date('2026-02-02T00:00:00.000Z')
    expect(await manager.pruneExpiredBackups()).toBe(1)
    expect(readJournalState(fixture.root, transactionId)).toBe('expired')
  })

  it('applies the current-user ACL to the transaction root and each transaction folder', async () => {
    const fixture = await createFixture()
    const rootPath = join(fixture.root, 'managed', 'acl-transactions')
    const audit = vi.fn<(action: string, payload: AuditPayload) => void>()
    const manager = new CodeAgentCopyOutTransactions({
      rootPath,
      audit,
      recycleFile: async (path) => fakeRecycle(fixture.root, path)
    })
    writeFixtureChange(fixture, 'write', 'readme.txt', 'approved update')
    const plan = await preparePlan(fixture)
    const transactionId = randomUUID()

    await manager.initialize()
    await manager.apply({
      transactionId,
      taskId: fixture.snapshot.taskId,
      sourceRoot: fixture.snapshot.sourceRoot,
      diffHash: plan.diffHash,
      preimageSetHash: plan.preimageSetHash,
      files: plan.files,
      isCancelled: () => false
    })
    expect(readFileSync(join(rootPath, transactionId, 'journal.json'), 'utf8')).toContain(
      '"state":"applied"'
    )
    expect(audit).toHaveBeenCalled()
    for (const [, payload] of audit.mock.calls) {
      expect(Object.keys(payload).sort()).toEqual([
        'diffHash',
        'preimageSetHash',
        'transactionHash'
      ])
    }
  })
})

interface Fixture {
  root: string
  sourcePath: string
  snapshot: CodeAgentDiffSnapshot
}

async function createFixture(
  files: Record<string, string> = { 'readme.txt': 'original\n' }
): Promise<Fixture> {
  const root = mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', 'orbit-copy-out-test-'))
  temporaryRoots.push(root)
  const sourcePath = join(root, 'source')
  mkdirSync(sourcePath)
  for (const [path, content] of Object.entries(files)) {
    const filePath = join(sourcePath, path)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content)
  }
  const workspaceManager = trackAsyncMethods(
    new CodeAgentWorkspaceManager({
      rootPath: join(root, 'managed', 'tasks'),
      applicationRoot: join(root, 'app'),
      protectedRoots: [join(root, 'app')]
    }),
    ['createWorkspace', 'releaseTask', 'initialize']
  )
  const workspace = await workspaceManager.createWorkspace(sourcePath, randomUUID())
  return {
    root,
    sourcePath,
    snapshot: {
      taskId: workspace.taskId,
      sourceRoot: workspace.sourcePath,
      workspacePath: workspace.path,
      files: workspace.snapshot
    }
  }
}

function writeFixtureChange(fixture: Fixture, ...arguments_: string[]): void {
  execFileSync(process.execPath, [fakeCliPath, 'diff-fixture', ...arguments_], {
    cwd: fixture.snapshot.workspacePath,
    encoding: 'utf8',
    shell: false
  })
}

async function preparePlan(
  fixture: Fixture
): Promise<Awaited<ReturnType<typeof createCodeAgentCopyOutPlan>>> {
  const review = await createCodeAgentDiffReview(fixture.snapshot)
  return createCodeAgentCopyOutPlan(fixture.snapshot, review.diffHash, review.snapshotHash)
}

function createManager(
  root: string,
  options: {
    faultInjector?: ConstructorParameters<typeof CodeAgentCopyOutTransactions>[0]['faultInjector']
    renamePath?: CodeAgentCopyOutTransactionOptions['renamePath']
    recycleFile?: CodeAgentCopyOutTransactionOptions['recycleFile']
    now?: () => Date
    retentionMs?: number
    audit?: CodeAgentCopyOutTransactionOptions['audit']
  } = {}
): CodeAgentCopyOutTransactions {
  return trackAsyncMethods(
    new CodeAgentCopyOutTransactions({
      rootPath: join(root, 'managed', 'transactions'),
      audit: options.audit ?? vi.fn(),
      recycleFile: async (path) => fakeRecycle(root, path),
      secureDirectory: async () => undefined,
      ...options
    }),
    ['initialize', 'apply', 'revert', 'listRevertStatuses', 'getRevertStatus']
  )
}

async function fakeRecycle(root: string, path: string): Promise<void> {
  const recycleRoot = join(root, 'fake-recycle-bin')
  mkdirSync(recycleRoot, { recursive: true })
  renameSync(path, join(recycleRoot, randomUUID()))
}

async function apply(
  manager: CodeAgentCopyOutTransactions,
  fixture: Fixture,
  plan: Awaited<ReturnType<typeof createCodeAgentCopyOutPlan>>,
  transactionId = randomUUID()
): Promise<void> {
  await manager.apply({
    transactionId,
    taskId: fixture.snapshot.taskId,
    sourceRoot: fixture.snapshot.sourceRoot,
    diffHash: plan.diffHash,
    preimageSetHash: plan.preimageSetHash,
    files: plan.files,
    isCancelled: () => false
  })
}

function readJournalState(root: string, transactionId: string): string {
  const path = join(root, 'managed', 'transactions', transactionId, 'journal.json')
  const journal = JSON.parse(readFileSync(path, 'utf8')) as { state: string }
  return journal.state
}
