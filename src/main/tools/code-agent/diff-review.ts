import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Dirent, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { extname, win32 } from 'node:path'
import {
  CODE_AGENT_APPROVAL_MAX_FILES,
  CodeAgentDiffReviewSchema,
  escapeCodeAgentDiffText,
  escapeCodeAgentFilename,
  type CodeAgentDiffRiskFlag,
  type CodeAgentDiffReview
} from '../../../shared/code-agent-diff'
import { redactCodeAgentSecrets } from '../../../shared/code-agent-output'
import type { CodeAgentWorkspaceSnapshotEntry } from './workspace-manager'
import {
  assertNoReparsePointComponents,
  CodeAgentPathError,
  isWindowsPathInside,
  normalizeWindowsPath
} from './path-policy'

export const CODE_AGENT_DIFF_VERSION = 'orbit-code-agent-diff-v1'
export const CODE_AGENT_DIFF_LIMITS = Object.freeze({
  maxFiles: CODE_AGENT_APPROVAL_MAX_FILES,
  maxTextBytes: 2 * 1024 * 1024,
  maxFileBytes: 5 * 1024 * 1024,
  pageBytes: 32 * 1024
})
const MAX_SCANNED_WORKSPACE_FILES = 10_000
const MAX_SCANNED_WORKSPACE_ENTRIES = 20_000
const MAX_SCANNED_WORKSPACE_BYTES = 512 * 1024 * 1024

export class CodeAgentDiffError extends Error {
  constructor(
    readonly reason:
      | 'snapshot_unavailable'
      | 'stale_snapshot'
      | 'unsafe_path'
      | 'case_collision'
      | 'file_limit'
      | 'text_limit'
      | 'file_size_limit'
      | 'invalid_diff',
    message: string
  ) {
    super(message)
    this.name = 'CodeAgentDiffError'
  }
}

export interface CodeAgentDiffSnapshot {
  taskId: string
  sourceRoot: string
  workspacePath: string
  files: CodeAgentWorkspaceSnapshotEntry[]
}

export interface CodeAgentCopyOutPlanEntry {
  path: string
  expectedPreimageHash: string | null
  expectedPreimageMode: number | null
  content: Buffer | null
  contentHash: string | null
  mode: number | null
}

export interface CodeAgentCopyOutPlan {
  diffHash: string
  snapshotHash: string
  preimageSetHash: string
  files: CodeAgentCopyOutPlanEntry[]
}

interface InspectedFile {
  bytes?: Buffer
  sha256: string
  normalizedTextHash?: string
  normalizedTextBytes?: number
  size: number
  mode: number
  isText: boolean
}

interface DiffEntry {
  status: 'added' | 'deleted' | 'modified' | 'renamed'
  oldPath?: string
  newPath?: string
  oldFile?: InspectedFile
  newFile?: InspectedFile
  oldCanonicalHash?: string
  newCanonicalHash?: string
  oldMode?: number
  newMode?: number
  oldSize?: number
  newSize?: number
  oldCanonicalSize?: number
  newCanonicalSize?: number
  binary: boolean
  riskFlags: CodeAgentDiffRiskFlag[]
  displayText: string
}

export async function createCodeAgentDiffReview(
  snapshot: CodeAgentDiffSnapshot,
  reviewId: string = randomUUID()
): Promise<CodeAgentDiffReview> {
  const sourceRoot = await resolveAndValidateRoot(snapshot.sourceRoot)
  const workspaceRoot = await resolveAndValidateRoot(snapshot.workspacePath)
  if (
    sourceRoot.toLowerCase() !== snapshot.sourceRoot.toLowerCase() ||
    workspaceRoot.toLowerCase() !== snapshot.workspacePath.toLowerCase()
  ) {
    throw new CodeAgentDiffError(
      'stale_snapshot',
      'The source or task workspace path changed after the task snapshot.'
    )
  }

  const baseline = new Map<string, CodeAgentWorkspaceSnapshotEntry>()
  assertNoCaseCollisions(snapshot.files.map((file) => file.path))
  for (const entry of snapshot.files) {
    validateRelativePath(sourceRoot, entry.path)
    if (baseline.has(entry.path)) {
      throw new CodeAgentDiffError('case_collision', 'The snapshot contains duplicate file paths.')
    }
    baseline.set(entry.path, entry)
  }
  const snapshotHash = fingerprintSnapshot(snapshot.files)
  const workspaceFiles = await collectWorkspaceFiles(workspaceRoot)
  assertNoCaseCollisions(workspaceFiles.map((file) => file.path))
  const workspaceByPath = new Map(workspaceFiles.map((file) => [file.path, file]))
  const entries: DiffEntry[] = []

  for (const baselineEntry of snapshot.files) {
    const sourceFile = await inspectFile(sourceRoot, baselineEntry.path)
    if (
      !sourceFile ||
      sourceFile.sha256 !== baselineEntry.sha256 ||
      sourceFile.size !== baselineEntry.size ||
      sourceFile.mode !== baselineEntry.sourceMode
    ) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        `Source file changed after the task snapshot: ${escapeCodeAgentFilename(baselineEntry.path)}`
      )
    }

    const workspaceFile = workspaceByPath.get(baselineEntry.path)
    if (!workspaceFile) {
      if (sourceFile.size > CODE_AGENT_DIFF_LIMITS.maxFileBytes) {
        throw new CodeAgentDiffError(
          'file_size_limit',
          `Changed files may not exceed ${CODE_AGENT_DIFF_LIMITS.maxFileBytes} bytes.`
        )
      }
      entries.push(makeDiffEntry('deleted', baselineEntry.path, undefined, sourceFile, undefined))
      continue
    }
    const currentFile = await inspectFile(workspaceRoot, baselineEntry.path)
    if (!currentFile) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        'A task workspace file disappeared during review.'
      )
    }
    const contentChanged = comparableHash(sourceFile) !== comparableHash(currentFile)
    const modeChanged = currentFile.mode !== baselineEntry.workspaceMode
    if (contentChanged || modeChanged) {
      if (
        sourceFile.size > CODE_AGENT_DIFF_LIMITS.maxFileBytes ||
        currentFile.size > CODE_AGENT_DIFF_LIMITS.maxFileBytes
      ) {
        throw new CodeAgentDiffError(
          'file_size_limit',
          `Changed files may not exceed ${CODE_AGENT_DIFF_LIMITS.maxFileBytes} bytes.`
        )
      }
      const sourceModeAfterWorkspaceEdit =
        baselineEntry.sourceMode ^ baselineEntry.workspaceMode ^ currentFile.mode
      entries.push(
        makeDiffEntry('modified', baselineEntry.path, baselineEntry.path, sourceFile, {
          ...currentFile,
          mode: sourceModeAfterWorkspaceEdit
        })
      )
    }
  }

  for (const workspaceFile of workspaceFiles) {
    if (baseline.has(workspaceFile.path)) continue
    if (await pathExistsWithoutReparse(sourceRoot, workspaceFile.path)) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        `A new workspace path already exists in the source: ${escapeCodeAgentFilename(workspaceFile.path)}`
      )
    }
    const newFile = await inspectFile(workspaceRoot, workspaceFile.path)
    if (!newFile) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        'A new task workspace file disappeared during review.'
      )
    }
    if (newFile.size > CODE_AGENT_DIFF_LIMITS.maxFileBytes) {
      throw new CodeAgentDiffError(
        'file_size_limit',
        `Changed files may not exceed ${CODE_AGENT_DIFF_LIMITS.maxFileBytes} bytes.`
      )
    }
    entries.push(makeDiffEntry('added', undefined, workspaceFile.path, undefined, newFile))
  }

  const renamedEntries = identifyRenames(entries)
  const changedPathCount = new Set(
    renamedEntries.flatMap((entry) =>
      [entry.oldPath, entry.newPath].filter((path): path is string => path !== undefined)
    )
  ).size
  if (changedPathCount > CODE_AGENT_DIFF_LIMITS.maxFiles) {
    throw new CodeAgentDiffError(
      'file_limit',
      `A reviewed diff may change at most ${CODE_AGENT_DIFF_LIMITS.maxFiles} file paths.`
    )
  }

  const riskFlags = uniqueRiskFlags(renamedEntries.flatMap((entry) => entry.riskFlags))
  const displayText =
    renamedEntries.length === 0
      ? 'No allowlisted changes were produced. Git metadata is excluded from review.'
      : renamedEntries
          .sort((left, right) =>
            comparePaths(left.newPath ?? left.oldPath ?? '', right.newPath ?? right.oldPath ?? '')
          )
          .map((entry) => entry.displayText)
          .join('\n')
  const textBytes = Buffer.byteLength(displayText, 'utf8')
  if (textBytes > CODE_AGENT_DIFF_LIMITS.maxTextBytes) {
    throw new CodeAgentDiffError(
      'text_limit',
      `The text diff exceeds ${CODE_AGENT_DIFF_LIMITS.maxTextBytes} bytes and is rejected.`
    )
  }

  const canonicalEntries = [...renamedEntries]
    .sort((left, right) =>
      comparePaths(left.newPath ?? left.oldPath ?? '', right.newPath ?? right.oldPath ?? '')
    )
    .map(toCanonicalEntry)
  const diffHash = sha256(
    JSON.stringify({
      version: CODE_AGENT_DIFF_VERSION,
      entries: canonicalEntries
    })
  )
  const pages = splitIntoPages(displayText)
  return CodeAgentDiffReviewSchema.parse({
    version: CODE_AGENT_DIFF_VERSION,
    reviewId,
    taskId: snapshot.taskId,
    diffHash,
    snapshotHash,
    targetRootDisplay: escapeCodeAgentFilename(sourceRoot),
    fileCount: renamedEntries.length,
    textBytes,
    riskFlags,
    pages
  })
}

export async function createCodeAgentCopyOutPlan(
  snapshot: CodeAgentDiffSnapshot,
  expectedDiffHash: string,
  expectedSnapshotHash: string
): Promise<CodeAgentCopyOutPlan> {
  const review = await createCodeAgentDiffReview(snapshot)
  if (review.diffHash !== expectedDiffHash || review.snapshotHash !== expectedSnapshotHash) {
    throw new CodeAgentDiffError(
      'stale_snapshot',
      'The reviewed diff or task snapshot changed before copy-out.'
    )
  }

  const sourceRoot = await resolveAndValidateRoot(snapshot.sourceRoot)
  const workspaceRoot = await resolveAndValidateRoot(snapshot.workspacePath)
  const baseline = new Map(snapshot.files.map((file) => [file.path, file]))
  const workspaceFiles = await collectWorkspaceFiles(workspaceRoot)
  const workspacePaths = new Set(workspaceFiles.map((file) => file.path))
  const files: CodeAgentCopyOutPlanEntry[] = []

  for (const baselineEntry of snapshot.files) {
    const sourceFile = await inspectFile(sourceRoot, baselineEntry.path)
    if (!sourceFile || sourceFile.sha256 !== baselineEntry.sha256) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        `Source file changed after review: ${escapeCodeAgentFilename(baselineEntry.path)}`
      )
    }

    if (!workspacePaths.has(baselineEntry.path)) {
      files.push({
        path: baselineEntry.path,
        expectedPreimageHash: sourceFile.sha256,
        expectedPreimageMode: sourceFile.mode,
        content: null,
        contentHash: null,
        mode: null
      })
      continue
    }

    const workspaceFile = await inspectFile(workspaceRoot, baselineEntry.path)
    if (!workspaceFile) {
      throw new CodeAgentDiffError('stale_snapshot', 'A task workspace file disappeared.')
    }
    const sourceChanged = comparableHash(sourceFile) !== comparableHash(workspaceFile)
    const modeChanged = workspaceFile.mode !== baselineEntry.workspaceMode
    if (!sourceChanged && !modeChanged) continue
    if (!workspaceFile.bytes) {
      throw new CodeAgentDiffError('invalid_diff', 'A reviewed file payload is unavailable.')
    }
    files.push({
      path: baselineEntry.path,
      expectedPreimageHash: sourceFile.sha256,
      expectedPreimageMode: sourceFile.mode,
      content: workspaceFile.bytes,
      contentHash: workspaceFile.sha256,
      mode: baselineEntry.sourceMode ^ baselineEntry.workspaceMode ^ workspaceFile.mode
    })
  }

  for (const workspaceFile of workspaceFiles) {
    if (baseline.has(workspaceFile.path)) continue
    if (await pathExistsWithoutReparse(sourceRoot, workspaceFile.path)) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        `A new workspace path already exists in the source: ${escapeCodeAgentFilename(workspaceFile.path)}`
      )
    }
    const content = await inspectFile(workspaceRoot, workspaceFile.path)
    if (!content?.bytes) {
      throw new CodeAgentDiffError('invalid_diff', 'A reviewed file payload is unavailable.')
    }
    files.push({
      path: workspaceFile.path,
      expectedPreimageHash: null,
      expectedPreimageMode: null,
      content: content.bytes,
      contentHash: content.sha256,
      mode: content.mode
    })
  }

  files.sort((left, right) => comparePaths(left.path, right.path))
  const preimageSetHash = sha256(
    JSON.stringify(
      files.map(({ path, expectedPreimageHash, expectedPreimageMode }) => ({
        path,
        expectedPreimageHash,
        expectedPreimageMode
      }))
    )
  )
  return {
    diffHash: review.diffHash,
    snapshotHash: review.snapshotHash,
    preimageSetHash,
    files
  }
}

export function assertNoCaseCollisions(paths: readonly string[]): void {
  const caseFolded = new Map<string, string>()
  for (const path of paths) {
    const key = path.toLowerCase()
    const previous = caseFolded.get(key)
    if (previous !== undefined && previous !== path) {
      throw new CodeAgentDiffError(
        'case_collision',
        `Case-only path collision: ${escapeCodeAgentFilename(previous)} and ${escapeCodeAgentFilename(path)}`
      )
    }
    caseFolded.set(key, path)
  }
}

export function validateCodeAgentDiffPath(root: string, relativePath: string): string {
  return validateRelativePath(root, relativePath)
}

function makeDiffEntry(
  status: DiffEntry['status'],
  oldPath: string | undefined,
  newPath: string | undefined,
  oldFile: InspectedFile | undefined,
  newFile: InspectedFile | undefined
): DiffEntry {
  const oldText = oldFile ? (oldFile.isText ? decodeText(oldFile.bytes) : undefined) : ''
  const newText = newFile ? (newFile.isText ? decodeText(newFile.bytes) : undefined) : ''
  const patch =
    (!oldFile || oldFile.isText) &&
    (!newFile || newFile.isText) &&
    oldText !== undefined &&
    newText !== undefined
      ? formatTextChanges(oldText, newText)
      : { text: '' as string, addedText: '' }
  const modeChanged =
    oldFile !== undefined && newFile !== undefined && oldFile.mode !== newFile.mode
  const riskFlags = classifyRiskFlags(
    oldPath,
    newPath,
    oldText,
    newText,
    patch.addedText,
    modeChanged,
    oldFile?.mode,
    newFile?.mode
  )
  const binary =
    (oldFile !== undefined && !oldFile.isText) || (newFile !== undefined && !newFile.isText)
  const oldDisplayPath = oldPath ? escapeCodeAgentFilename(oldPath) : undefined
  const newDisplayPath = newPath ? escapeCodeAgentFilename(newPath) : undefined
  const pathDescription =
    status === 'renamed'
      ? `--- ${JSON.stringify(oldDisplayPath)}\n+++ ${JSON.stringify(newDisplayPath)}`
      : status === 'added'
        ? `+++ ${JSON.stringify(newDisplayPath)}`
        : status === 'deleted'
          ? `--- ${JSON.stringify(oldDisplayPath)}`
          : `--- ${JSON.stringify(oldDisplayPath)}\n+++ ${JSON.stringify(newDisplayPath)}`
  const modeLine =
    oldFile && newFile && oldFile.mode !== newFile.mode
      ? `mode ${formatMode(oldFile.mode)} -> ${formatMode(newFile.mode)}\n`
      : ''
  const content = binary
    ? `binary sha256 ${oldPath ? oldFile?.sha256 : '-'} -> ${newPath ? newFile?.sha256 : '-'}; size ${oldFile?.size ?? 0} -> ${newFile?.size ?? 0}`
    : patch.text || (modeLine ? 'No text content changes.' : 'No content changes.')
  const riskLine = riskFlags.length > 0 ? `risk flags: ${riskFlags.join(', ')}\n` : ''
  const displayText = `diff --orbit-v1 ${status}\n${pathDescription}\n${modeLine}${riskLine}${content}\n`

  return {
    status,
    ...(oldPath ? { oldPath } : {}),
    ...(newPath ? { newPath } : {}),
    ...(oldFile ? { oldFile } : {}),
    ...(newFile ? { newFile } : {}),
    ...(oldFile ? { oldCanonicalHash: comparableHash(oldFile) } : {}),
    ...(newFile ? { newCanonicalHash: comparableHash(newFile) } : {}),
    ...(oldFile ? { oldMode: oldFile.mode, oldSize: oldFile.size } : {}),
    ...(newFile ? { newMode: newFile.mode, newSize: newFile.size } : {}),
    ...(oldFile
      ? { oldCanonicalSize: oldFile.isText ? oldFile.normalizedTextBytes : oldFile.size }
      : {}),
    ...(newFile
      ? { newCanonicalSize: newFile.isText ? newFile.normalizedTextBytes : newFile.size }
      : {}),
    binary,
    riskFlags,
    displayText
  }
}

function identifyRenames(entries: DiffEntry[]): DiffEntry[] {
  const deleted = entries
    .filter((entry) => entry.status === 'deleted')
    .sort((left, right) => comparePaths(left.oldPath ?? '', right.oldPath ?? ''))
  const added = entries
    .filter((entry) => entry.status === 'added')
    .sort((left, right) => comparePaths(left.newPath ?? '', right.newPath ?? ''))
  const consumed = new Set<DiffEntry>()
  const renamed: DiffEntry[] = []

  for (const oldEntry of deleted) {
    const match = added.find(
      (newEntry) =>
        !consumed.has(newEntry) && oldEntry.oldCanonicalHash === newEntry.newCanonicalHash
    )
    if (!match) continue
    consumed.add(match)
    const rename = makeDiffEntry(
      'renamed',
      oldEntry.oldPath,
      match.newPath,
      oldEntry.oldFile,
      match.newFile
    )
    renamed.push(rename)
  }
  return [
    ...entries.filter((entry) => entry.status !== 'deleted' && entry.status !== 'added'),
    ...deleted.filter((entry) => !renamed.some((rename) => rename.oldPath === entry.oldPath)),
    ...added.filter((entry) => !consumed.has(entry)),
    ...renamed
  ]
}

function toCanonicalEntry(entry: DiffEntry): Record<string, unknown> {
  return {
    status: entry.status,
    oldPath: entry.oldPath ?? null,
    newPath: entry.newPath ?? null,
    binary: entry.binary,
    oldHash: entry.oldCanonicalHash ?? null,
    newHash: entry.newCanonicalHash ?? null,
    oldMode: entry.oldMode ?? null,
    newMode: entry.newMode ?? null,
    oldSize: entry.oldCanonicalSize ?? null,
    newSize: entry.newCanonicalSize ?? null
  }
}

function classifyRiskFlags(
  oldPath: string | undefined,
  newPath: string | undefined,
  oldText: string | undefined,
  newText: string | undefined,
  addedText: string,
  modeChanged: boolean,
  oldMode: number | undefined,
  newMode: number | undefined
): CodeAgentDiffRiskFlag[] {
  const paths = [oldPath, newPath].filter((path): path is string => path !== undefined)
  const normalized = paths.map((path) => path.replaceAll('\\', '/').toLowerCase())
  const names = normalized.map((path) => path.slice(path.lastIndexOf('/') + 1))
  const flags = new Set<CodeAgentDiffRiskFlag>()
  if (normalized.some((path) => path === 'package.json' || path.endsWith('/package.json'))) {
    const oldScripts = getPackageScripts(oldText)
    const newScripts = getPackageScripts(newText)
    if (oldScripts === undefined || newScripts === undefined) {
      if (oldText !== newText) flags.add('package-json-unreadable')
    } else if (JSON.stringify(oldScripts) !== JSON.stringify(newScripts)) {
      flags.add('package-scripts')
    }
  }
  if (
    names.some(
      (name) =>
        name.endsWith('.lock') ||
        name === 'package-lock.json' ||
        name === 'npm-shrinkwrap.json' ||
        name === 'yarn.lock' ||
        name === 'pnpm-lock.yaml' ||
        name === 'cargo.lock' ||
        name === 'poetry.lock'
    )
  )
    flags.add('lockfile')
  if (
    normalized.some(
      (path) => path.startsWith('.github/workflows/') || path.includes('/.github/workflows/')
    )
  )
    flags.add('ci-workflow')
  if (normalized.some((path) => path === '.husky' || path.startsWith('.husky/'))) flags.add('husky')
  if (
    normalized.some(
      (path) =>
        path === '.vscode/tasks.json' ||
        path === '.vscode/launch.json' ||
        path.endsWith('/.vscode/tasks.json') ||
        path.endsWith('/.vscode/launch.json')
    )
  )
    flags.add('vscode-task-or-launch')
  if (normalized.some((path) => path === '.npmrc' || path.endsWith('/.npmrc'))) flags.add('npmrc')
  if (names.includes('.gitattributes')) flags.add('gitattributes')
  if (names.includes('.gitmodules')) flags.add('gitmodules')
  if (names.some((name) => name === 'dockerfile' || name.startsWith('dockerfile.'))) {
    flags.add('dockerfile')
  }
  if (names.some((name) => name === 'makefile')) flags.add('makefile')
  if (names.some((name) => ['.ps1', '.bat', '.cmd', '.sh'].includes(extname(name)))) {
    flags.add('script')
  }
  if (
    names.some((name) =>
      ['.exe', '.dll', '.com', '.scr', '.msi', '.sys', '.ocx'].includes(extname(name))
    ) ||
    [oldMode, newMode].some((mode) => mode !== undefined && (mode & 0o111) !== 0)
  ) {
    flags.add('executable')
  }
  if (modeChanged) flags.add('mode-change')
  if (redactCodeAgentSecrets(addedText) !== addedText) flags.add('key-shaped-string')
  return [...flags].sort(comparePaths)
}

function getPackageScripts(text: string | undefined): unknown | undefined {
  if (text === undefined) return undefined
  if (text.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const scripts = Reflect.get(parsed, 'scripts')
    if (scripts === undefined) return null
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return undefined
    return Object.fromEntries(
      Object.entries(scripts).sort(([left], [right]) => comparePaths(left, right))
    )
  } catch {
    return undefined
  }
}

function formatTextChanges(oldText: string, newText: string): { text: string; addedText: string } {
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }
  const removed = oldLines.slice(prefix, oldEnd)
  const added = newLines.slice(prefix, newEnd)
  if (removed.length === 0 && added.length === 0) return { text: '', addedText: '' }
  const redactedRemoved = redactCodeAgentSecrets(removed.join('\n'))
  const redactedAdded = redactCodeAgentSecrets(added.join('\n'))
  const lines = [
    '@@ changed region @@',
    ...redactedRemoved.split('\n').map((line) => `-${escapeCodeAgentDiffText(line)}`),
    ...redactedAdded.split('\n').map((line) => `+${escapeCodeAgentDiffText(line)}`)
  ]
  return { text: lines.join('\n'), addedText: added.join('\n') }
}

function decodeText(bytes: Buffer | undefined): string | undefined {
  if (!bytes) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n')
  } catch {
    return undefined
  }
}

function comparableHash(file: InspectedFile): string {
  return file.isText ? (file.normalizedTextHash ?? file.sha256) : file.sha256
}

async function collectWorkspaceFiles(
  workspaceRoot: string
): Promise<Array<{ path: string; mode: number }>> {
  const files: Array<{ path: string; mode: number }> = []
  const allPaths: string[] = []
  let totalBytes = 0

  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    const directoryHandle = await opendir(directory)
    const children: Dirent[] = []
    for await (const child of directoryHandle) {
      if (children.length >= MAX_SCANNED_WORKSPACE_ENTRIES) {
        throw new CodeAgentDiffError('file_limit', 'A task folder exceeds the review entry limit.')
      }
      children.push(child)
    }
    children.sort((left, right) => comparePaths(left.name, right.name))
    for (const child of children) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name
      if (
        child.name.toLowerCase() === '.git' ||
        (relativeDirectory === '' && child.name === '.orbit-code-agent-task.json')
      ) {
        continue
      }
      const candidate = validateRelativePath(workspaceRoot, relativePath)
      const metadata = await lstat(candidate)
      if (metadata.isSymbolicLink()) {
        throw new CodeAgentDiffError(
          'unsafe_path',
          `A symlink or junction is not reviewable: ${escapeCodeAgentFilename(relativePath)}`
        )
      }
      if (child.isDirectory() && metadata.isDirectory()) {
        allPaths.push(relativePath)
        if (allPaths.length > MAX_SCANNED_WORKSPACE_ENTRIES) {
          throw new CodeAgentDiffError(
            'file_limit',
            'The task workspace exceeds the review entry limit.'
          )
        }
        await visit(candidate, relativePath)
        continue
      }
      if (!child.isFile() || !metadata.isFile() || metadata.nlink > 1) {
        throw new CodeAgentDiffError(
          'unsafe_path',
          `A non-regular or hard-linked workspace entry is not reviewable: ${escapeCodeAgentFilename(relativePath)}`
        )
      }
      allPaths.push(relativePath)
      if (allPaths.length > MAX_SCANNED_WORKSPACE_ENTRIES) {
        throw new CodeAgentDiffError(
          'file_limit',
          'The task workspace exceeds the review entry limit.'
        )
      }
      totalBytes += metadata.size
      if (files.length >= MAX_SCANNED_WORKSPACE_FILES) {
        throw new CodeAgentDiffError(
          'file_limit',
          'The task workspace exceeds the review scan limit.'
        )
      }
      if (totalBytes > MAX_SCANNED_WORKSPACE_BYTES) {
        throw new CodeAgentDiffError(
          'file_limit',
          'The task workspace exceeds the review byte limit.'
        )
      }
      files.push({ path: relativePath, mode: metadata.mode & 0o777 })
    }
  }
  await visit(workspaceRoot, '')
  assertNoCaseCollisions(allPaths)
  return files
}

async function inspectFile(root: string, relativePath: string): Promise<InspectedFile | null> {
  const filePath = validateRelativePath(root, relativePath)
  const components = relativePath.split('/')
  let current = root
  for (let index = 0; index < components.length; index += 1) {
    current = win32.join(current, components[index]!)
    let metadata: Stats
    try {
      metadata = await lstat(current)
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
    if (metadata.isSymbolicLink()) {
      throw new CodeAgentDiffError(
        'unsafe_path',
        `A symlink or junction is not reviewable: ${escapeCodeAgentFilename(relativePath)}`
      )
    }
    if (index < components.length - 1 && !metadata.isDirectory()) return null
    if (index === components.length - 1 && !metadata.isFile()) {
      throw new CodeAgentDiffError(
        'unsafe_path',
        `A non-regular workspace entry is not reviewable: ${escapeCodeAgentFilename(relativePath)}`
      )
    }
  }

  const expectedStat = await lstat(filePath)
  if (expectedStat.nlink > 1) {
    throw new CodeAgentDiffError(
      'unsafe_path',
      `A hard-linked file is not reviewable: ${escapeCodeAgentFilename(relativePath)}`
    )
  }
  const noFollow = Reflect.get(fsConstants, 'O_NOFOLLOW')
  const flags = fsConstants.O_RDONLY | (typeof noFollow === 'number' ? noFollow : 0)
  const fileHandle = await open(filePath, flags)
  try {
    const openedStat = await fileHandle.stat()
    const currentStat = await lstat(filePath)
    const canonicalFilePath = await realpath(filePath)
    if (
      !openedStat.isFile() ||
      currentStat.isSymbolicLink() ||
      currentStat.nlink > 1 ||
      !sameFileIdentity(expectedStat, openedStat) ||
      !sameFileIdentity(expectedStat, currentStat) ||
      !isWindowsPathInside(root, canonicalFilePath)
    ) {
      throw new CodeAgentDiffError(
        'unsafe_path',
        `File validation failed during review: ${escapeCodeAgentFilename(relativePath)}`
      )
    }
    const rawHash = createHash('sha256')
    const normalizedHash = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const chunks: Buffer[] = []
    let size = 0
    let normalizedTextBytes = 0
    let isText = true
    let pendingCarriageReturn = false
    const buffer = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.byteLength, null)
      if (bytesRead === 0) break
      const chunk = buffer.subarray(0, bytesRead)
      rawHash.update(chunk)
      size += bytesRead
      if (size <= CODE_AGENT_DIFF_LIMITS.maxFileBytes) chunks.push(Buffer.from(chunk))
      else chunks.length = 0
      if (isText) {
        if (chunk.includes(0)) {
          isText = false
          chunks.length = 0
        } else {
          try {
            const decoded = decoder.decode(chunk, { stream: true })
            const normalized = normalizeEolChunk(decoded, pendingCarriageReturn)
            pendingCarriageReturn = normalized.pendingCarriageReturn
            normalizedHash.update(normalized.text, 'utf8')
            normalizedTextBytes += Buffer.byteLength(normalized.text, 'utf8')
          } catch {
            isText = false
            chunks.length = 0
          }
        }
      }
    }
    if (isText) {
      try {
        const tail = decoder.decode()
        const normalized = normalizeEolChunk(tail, pendingCarriageReturn, true)
        normalizedHash.update(normalized.text, 'utf8')
        normalizedTextBytes += Buffer.byteLength(normalized.text, 'utf8')
      } catch {
        isText = false
        chunks.length = 0
      }
    }
    const completedStat = await fileHandle.stat()
    if (
      !sameFileIdentity(openedStat, completedStat) ||
      size !== completedStat.size ||
      !sameFileIdentity(expectedStat, completedStat)
    ) {
      throw new CodeAgentDiffError(
        'stale_snapshot',
        `File changed while it was being reviewed: ${escapeCodeAgentFilename(relativePath)}`
      )
    }
    return {
      ...(chunks.length > 0 || size === 0 ? { bytes: Buffer.concat(chunks) } : {}),
      sha256: rawHash.digest('hex'),
      ...(isText ? { normalizedTextHash: normalizedHash.digest('hex') } : {}),
      ...(isText ? { normalizedTextBytes } : {}),
      size,
      mode: expectedStat.mode & 0o777,
      isText
    }
  } finally {
    await fileHandle.close()
  }
}

function normalizeEolChunk(
  value: string,
  previousCarriageReturn: boolean,
  finalChunk = false
): { text: string; pendingCarriageReturn: boolean } {
  let text = value
  if (previousCarriageReturn) {
    if (text.startsWith('\n')) text = text.slice(1)
    text = `\n${text}`
  }
  const pendingCarriageReturn = !finalChunk && text.endsWith('\r')
  if (pendingCarriageReturn) text = text.slice(0, -1)
  return {
    text: text.replace(/\r\n?/g, '\n'),
    pendingCarriageReturn
  }
}

async function pathExistsWithoutReparse(root: string, relativePath: string): Promise<boolean> {
  const candidate = validateRelativePath(root, relativePath)
  const components = relativePath.split('/')
  let current = root
  for (let index = 0; index < components.length; index += 1) {
    current = win32.join(current, components[index]!)
    let metadata: Stats
    try {
      metadata = await lstat(current)
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
    if (metadata.isSymbolicLink()) {
      throw new CodeAgentDiffError(
        'unsafe_path',
        'A source path component is a symlink or junction.'
      )
    }
    if (index < components.length - 1 && !metadata.isDirectory()) {
      throw new CodeAgentDiffError('unsafe_path', 'A source path component is not a directory.')
    }
  }
  return candidate.length > 0
}

function validateRelativePath(root: string, relativePath: string): string {
  if (
    !relativePath ||
    relativePath.startsWith('/') ||
    relativePath.includes('\\') ||
    relativePath
      .split('/')
      .some((component) => component === '' || component === '.' || component === '..')
  ) {
    throw new CodeAgentDiffError('unsafe_path', 'The diff contains an invalid relative path.')
  }
  try {
    const candidate = normalizeWindowsPath(win32.join(root, ...relativePath.split('/')))
    if (!isWindowsPathInside(root, candidate)) {
      throw new CodeAgentDiffError('unsafe_path', 'The diff path escaped its selected root.')
    }
    return candidate
  } catch (error) {
    if (error instanceof CodeAgentDiffError) throw error
    if (error instanceof CodeAgentPathError) {
      throw new CodeAgentDiffError('unsafe_path', 'The diff contains an unsafe Windows path.')
    }
    throw error
  }
}

async function resolveAndValidateRoot(root: string): Promise<string> {
  try {
    const normalized = await assertNoReparsePointComponents(root)
    return normalizeWindowsPath(await realpath(normalized))
  } catch (error) {
    if (error instanceof CodeAgentPathError) {
      throw new CodeAgentDiffError(
        'unsafe_path',
        'The selected source or workspace path is unsafe.'
      )
    }
    throw error
  }
}

function fingerprintSnapshot(files: readonly CodeAgentWorkspaceSnapshotEntry[]): string {
  const entries = [...files]
    .sort((left, right) => comparePaths(left.path, right.path))
    .map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
      size: entry.size,
      sourceMode: entry.sourceMode,
      workspaceMode: entry.workspaceMode
    }))
  return sha256(JSON.stringify({ version: CODE_AGENT_DIFF_VERSION, files: entries }))
}

function splitIntoPages(text: string): string[] {
  const pages: string[] = []
  let page = ''
  let pageBytes = 0
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (page && pageBytes + characterBytes > CODE_AGENT_DIFF_LIMITS.pageBytes) {
      pages.push(page)
      page = ''
      pageBytes = 0
    }
    page += character
    pageBytes += characterBytes
  }
  if (page || pages.length === 0) pages.push(page)
  return pages
}

function uniqueRiskFlags(flags: CodeAgentDiffRiskFlag[]): CodeAgentDiffRiskFlag[] {
  return [...new Set(flags)].sort(comparePaths)
}

function formatMode(mode: number): string {
  return `100${(mode & 0o777).toString(8).padStart(3, '0')}`
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT'
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}
