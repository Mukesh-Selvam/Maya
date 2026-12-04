import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { escapeCodeAgentDiffText, escapeCodeAgentFilename } from '../../src/shared/code-agent-diff'
import {
  assertNoCaseCollisions,
  CODE_AGENT_DIFF_LIMITS,
  createCodeAgentDiffReview,
  type CodeAgentDiffSnapshot,
  validateCodeAgentDiffPath
} from '../../src/main/tools/code-agent/diff-review'
import { CodeAgentWorkspaceManager } from '../../src/main/tools/code-agent/workspace-manager'

const isWindows = process.platform === 'win32'
const fakeCliPath = join(process.cwd(), 'tests', 'fakes', 'code-agent-cli.mjs')
const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!isWindows)('Code Agent canonical diff review', () => {
  it('canonicalizes path order and treats CRLF and LF as the same text change', async () => {
    const crlf = await createFixture('before\r\n')
    runFakeCli(crlf.workspace.path, 'write', 'readme.txt', 'after\r\n')
    runFakeCli(crlf.workspace.path, 'write', 'new.txt', 'new\r\n')
    const crlfReview = await createCodeAgentDiffReview(snapshotInput(crlf))

    const lf = await createFixture('before\n')
    runFakeCli(lf.workspace.path, 'write', 'new.txt', 'new\n')
    runFakeCli(lf.workspace.path, 'write', 'readme.txt', 'after\n')
    const lfReview = await createCodeAgentDiffReview(snapshotInput(lf))

    expect(crlfReview.version).toBe('orbit-code-agent-diff-v1')
    expect(crlfReview.diffHash).toBe(lfReview.diffHash)
    expect(crlfReview.snapshotHash).not.toBe(lfReview.snapshotHash)
    expect(crlfReview.pages.join('')).toContain('readme.txt')
    expect(crlfReview.fileCount).toBe(2)
  })

  it('detects mode changes and represents a fake-CLI rename as one entry', async () => {
    const modeFixture = await createFixture()
    runFakeCli(modeFixture.workspace.path, 'chmod', 'readme.txt', '444')
    const modeReview = await createCodeAgentDiffReview(snapshotInput(modeFixture))
    expect(modeReview.riskFlags).toContain('mode-change')
    expect(modeReview.pages.join('')).toContain('mode ')

    const renameFixture = await createFixture()
    runFakeCli(renameFixture.workspace.path, 'rename', 'readme.txt', 'renamed.txt')
    const renameReview = await createCodeAgentDiffReview(snapshotInput(renameFixture))
    expect(renameReview.fileCount).toBe(1)
    expect(renameReview.pages.join('')).toContain('diff --orbit-v1 renamed')
    expect(renameReview.pages.join('')).toContain('renamed.txt')
  })

  it('marks binary changes and redacts key-shaped additions while flagging them', async () => {
    const binaryFixture = await createFixture()
    runFakeCli(binaryFixture.workspace.path, 'binary', 'image.bin', 'AAECAw==')
    const binaryReview = await createCodeAgentDiffReview(snapshotInput(binaryFixture))
    expect(binaryReview.pages.join('')).toContain('binary sha256')

    const secretFixture = await createFixture()
    runFakeCli(
      secretFixture.workspace.path,
      'write',
      'settings.txt',
      'api_key=raw_secret_value_1234567890'
    )
    const secretReview = await createCodeAgentDiffReview(snapshotInput(secretFixture))
    expect(secretReview.riskFlags).toContain('key-shaped-string')
    expect(secretReview.pages.join('')).not.toContain('raw_secret_value_1234567890')
    expect(secretReview.pages.join('')).toContain('[REDACTED')
  })

  it('flags every configured lifecycle, configuration, CI, script, and executable risk', async () => {
    const fixture = await createFixture()
    const files: Array<[string, string]> = [
      ['package.json', JSON.stringify({ scripts: { preinstall: 'node install.js' } })],
      ['pnpm-lock.yaml', 'lockfileVersion: 9'],
      ['.github/workflows/release.yml', 'name: release'],
      ['.husky/pre-commit', 'npm test'],
      ['.vscode/tasks.json', '{"version":"2.0.0","tasks":[]}'],
      ['.npmrc', 'fund=false'],
      ['.gitattributes', '* text=auto'],
      ['.gitmodules', '[submodule "sample"]'],
      ['Dockerfile', 'FROM scratch'],
      ['Makefile', 'all:'],
      ['setup.ps1', 'Write-Output test']
    ]
    for (const [path, content] of files) {
      runFakeCli(fixture.workspace.path, 'write', path, content)
    }
    runFakeCli(fixture.workspace.path, 'binary', 'app.exe', 'AAECAw==')
    const review = await createCodeAgentDiffReview(snapshotInput(fixture))

    for (const flag of [
      'package-scripts',
      'lockfile',
      'ci-workflow',
      'husky',
      'vscode-task-or-launch',
      'npmrc',
      'gitattributes',
      'gitmodules',
      'dockerfile',
      'makefile',
      'script',
      'executable'
    ]) {
      expect(review.riskFlags).toContain(flag)
    }
  })

  it('rejects case-only and ambiguous Windows paths and visibly escapes hostile filename characters', async () => {
    const fixture = await createFixture()
    expect(() => assertNoCaseCollisions(['Source.ts', 'source.ts'])).toThrow(/case-only/i)
    for (const path of [
      'trailing.',
      'trailing ',
      'bad\u2024txt',
      'CON',
      'file:stream',
      'PROGRA~1'
    ]) {
      expect(() => validateCodeAgentDiffPath(fixture.sourcePath, path)).toThrow()
    }
    expect(escapeCodeAgentFilename('name\u202e\u0430.txt')).toBe('name\\u202e\\u0430.txt')
    expect(escapeCodeAgentDiffText('\u001b[31m\u202e')).toBe('\\u001b[31m\\u202e')
  })

  it('rejects a junction created by the fake CLI and excludes .git hooks', async () => {
    const junctionFixture = await createFixture()
    const outsidePath = join(junctionFixture.root, 'outside')
    mkdirSync(outsidePath)
    runFakeCli(junctionFixture.workspace.path, 'junction', 'linked', outsidePath)
    await expect(createCodeAgentDiffReview(snapshotInput(junctionFixture))).rejects.toMatchObject({
      reason: 'unsafe_path'
    })

    const hooksFixture = await createFixture()
    runFakeCli(hooksFixture.workspace.path, 'add-git-hook')
    const hooksReview = await createCodeAgentDiffReview(snapshotInput(hooksFixture))
    expect(hooksReview.fileCount).toBe(0)
    expect(hooksReview.pages.join('')).not.toContain('pre-commit')
  })

  it('rejects diffs over the text and per-file hard caps', async () => {
    const textFixture = await createFixture()
    runFakeCli(
      textFixture.workspace.path,
      'large',
      'large.txt',
      String(CODE_AGENT_DIFF_LIMITS.maxTextBytes + 1)
    )
    await expect(createCodeAgentDiffReview(snapshotInput(textFixture))).rejects.toMatchObject({
      reason: 'text_limit'
    })

    const fileFixture = await createFixture()
    runFakeCli(
      fileFixture.workspace.path,
      'large',
      'large.bin',
      String(CODE_AGENT_DIFF_LIMITS.maxFileBytes + 1)
    )
    await expect(createCodeAgentDiffReview(snapshotInput(fileFixture))).rejects.toMatchObject({
      reason: 'file_size_limit'
    })
  })

  it('rejects a source file changed after the workspace snapshot', async () => {
    const fixture = await createFixture()
    writeFileSync(join(fixture.sourcePath, 'readme.txt'), 'changed outside the snapshot')
    await expect(createCodeAgentDiffReview(snapshotInput(fixture))).rejects.toMatchObject({
      reason: 'stale_snapshot'
    })
  })
})

function runFakeCli(workspacePath: string, ...arguments_: string[]): void {
  execFileSync(process.execPath, [fakeCliPath, 'diff-fixture', ...arguments_], {
    cwd: workspacePath,
    encoding: 'utf8',
    shell: false
  })
}

async function createFixture(initialText = 'original content\n'): Promise<{
  root: string
  sourcePath: string
  workspace: Awaited<ReturnType<CodeAgentWorkspaceManager['createWorkspace']>>
}> {
  const root = mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', 'orbit-diff-review-'))
  temporaryRoots.push(root)
  const sourcePath = join(root, 'source')
  mkdirSync(sourcePath)
  writeFileSync(join(sourcePath, 'readme.txt'), initialText)
  const manager = new CodeAgentWorkspaceManager({
    rootPath: join(root, 'managed', 'tasks'),
    applicationRoot: join(root, 'application'),
    protectedRoots: [join(root, 'application')]
  })
  const workspace = await manager.createWorkspace(sourcePath, randomUUID())
  return { root, sourcePath, workspace }
}

function snapshotInput(fixture: Awaited<ReturnType<typeof createFixture>>): CodeAgentDiffSnapshot {
  return {
    taskId: fixture.workspace.taskId,
    sourceRoot: fixture.workspace.sourcePath,
    workspacePath: fixture.workspace.path,
    files: fixture.workspace.snapshot
  }
}
