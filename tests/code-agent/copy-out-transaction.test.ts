import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createCodeAgentCopyOutPlan,
  createCodeAgentDiffReview,
  type CodeAgentDiffSnapshot
} from '../../src/main/tools/code-agent/diff-review'
import {
  CodeAgentCopyOutTransactions,
  SimulatedCodeAgentCrash
} from '../../src/main/tools/code-agent/copy-out-transaction'
import { CodeAgentWorkspaceManager } from '../../src/main/tools/code-agent/workspace-manager'
import type { AuditPayload } from '../../src/main/store/database'

const isWindows = process.platform === 'win32'
const fakeCliPath = join(process.cwd(), 'tests', 'fakes', 'code-agent-cli.mjs')
const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isWindows)('Code Agent copy-out transaction journal', () => {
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
    const manager = createManager(
      fixture.root,
      {
        faultInjector: (point, fileIndex) => {
          if (point === 'after-file-applied' && fileIndex === 7)
            throw new Error('injected file 7 failure')
        }
      },
      30_000
    )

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
      rmSync(sourceNested, { force: true })
      renameSync(heldDirectory, sourceNested)
    }
    expect(readFileSync(join(sourceNested, 'readme.txt'), 'utf8')).toBe('original\n')
  })

  it('retains applied preimages until expiry and then deletes the backup directory', async () => {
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
    expect(() => readJournalState(fixture.root, transactionId)).toThrow()
  })

  it('applies the current-user ACL to the transaction root and each transaction folder', async () => {
    const fixture = await createFixture()
    const rootPath = join(fixture.root, 'managed', 'acl-transactions')
    const audit = vi.fn<(action: string, payload: AuditPayload) => void>()
    const manager = new CodeAgentCopyOutTransactions({
      rootPath,
      audit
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
  const workspaceManager = new CodeAgentWorkspaceManager({
    rootPath: join(root, 'managed', 'tasks'),
    applicationRoot: join(root, 'app'),
    protectedRoots: [join(root, 'app')]
  })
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
    now?: () => Date
  } = {}
): CodeAgentCopyOutTransactions {
  return new CodeAgentCopyOutTransactions({
    rootPath: join(root, 'managed', 'transactions'),
    audit: vi.fn(),
    secureDirectory: async () => undefined,
    ...options
  })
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
