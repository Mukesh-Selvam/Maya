import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { mkdir, lstat, open, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, posix, win32 } from 'node:path'
import ignore, { type Ignore } from 'ignore'
import {
  assertNoReparsePointComponents,
  CodeAgentPathError,
  isWindowsPathInside,
  normalizeWindowsPath
} from './path-policy'

const WORKSPACE_MARKER = '.orbit-code-agent-task.json'
const SECRET_NAME_PATTERNS = [
  /(^|[\\/])\.env[^\\/]*$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])(?:\.aws|\.azure|\.gcloud|\.ssh|\.gnupg|\.kube|\.docker)(?:[\\/]|$)/i,
  /(^|[\\/])\.config[\\/]gcloud(?:[\\/]|$)/i,
  /(^|[\\/])(?:credentials?|secrets?)(?:[._-].*)?$/i,
  /(^|[\\/])application[_-]default[_-]credentials(?:\.json)?$/i,
  /(^|[\\/])id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /(^|[\\/])service[-_]?account(?:[._-].*)?\.json$/i,
  /\.(?:key|pem|crt|cer|p12|pfx|p7b|p7c|p8|der|jks|keystore)$/i,
  /\.tfstate(?:\.backup)?$/i
]

const TEXT_EXTENSION_ALLOWLIST = new Set([
  '.astro',
  '.bash',
  '.bat',
  '.c',
  '.cc',
  '.cjs',
  '.conf',
  '.cpp',
  '.cs',
  '.css',
  '.cfg',
  '.cmd',
  '.csproj',
  '.cxx',
  '.editorconfig',
  '.fs',
  '.go',
  '.h',
  '.handlebars',
  '.hpp',
  '.htm',
  '.html',
  '.ini',
  '.java',
  '.js',
  '.jsx',
  '.json',
  '.jsonc',
  '.kt',
  '.kts',
  '.less',
  '.lock',
  '.lua',
  '.m',
  '.md',
  '.mdx',
  '.mjs',
  '.ps1',
  '.psm1',
  '.php',
  '.properties',
  '.py',
  '.pyi',
  '.r',
  '.rb',
  '.rs',
  '.sass',
  '.scala',
  '.scss',
  '.sh',
  '.sql',
  '.svelte',
  '.svg',
  '.swift',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.vue',
  '.xml',
  '.yaml',
  '.yml'
])

const ALLOWED_EXTENSIONLESS_NAMES = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  'dockerfile',
  'license',
  'makefile',
  'notice',
  'procfile',
  'readme'
])

const SECRET_CONTENT_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|password)["']?\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{16,}/i,
  /\b(?:sk|rk)-[A-Za-z0-9_-]{20,}\b/
]

export interface CodeAgentWorkspaceLimits {
  maxConcurrentTasks: number
  maxWorkspaceBytes: number
  maxWorkspaceFiles: number
  maxSingleFileBytes: number
  retentionMs: number
}

export const DEFAULT_CODE_AGENT_WORKSPACE_LIMITS: Readonly<CodeAgentWorkspaceLimits> =
  Object.freeze({
    maxConcurrentTasks: 3,
    maxWorkspaceBytes: 512 * 1024 * 1024,
    maxWorkspaceFiles: 10_000,
    maxSingleFileBytes: 16 * 1024 * 1024,
    retentionMs: 14 * 24 * 60 * 60 * 1000
  })

export type ExcludedWorkspaceReason =
  | 'git-metadata'
  | 'gitignored'
  | 'reparse-point'
  | 'hard-link'
  | 'protected-location'
  | 'secret-looking-name'
  | 'secret-pattern'
  | 'not-allowlisted'
  | 'path-too-long'
  | 'file-too-large'

export interface ExcludedWorkspaceEntry {
  path: string
  reason: ExcludedWorkspaceReason
}

export interface CodeAgentWorkspace {
  taskId: string
  path: string
  sourcePath: string
  copiedFiles: number
  copiedBytes: number
  excluded: ExcludedWorkspaceEntry[]
  snapshot: CodeAgentWorkspaceSnapshotEntry[]
}

export interface CodeAgentWorkspaceSnapshotEntry {
  path: string
  sha256: string
  size: number
  sourceMode: number
  workspaceMode: number
}

export interface CodeAgentWorkspaceManagerOptions {
  rootPath: string
  applicationRoot: string
  protectedRoots?: readonly string[]
  limits?: Partial<CodeAgentWorkspaceLimits>
  instanceId?: string
  now?: () => Date
}

export class CodeAgentWorkspaceError extends Error {
  constructor(
    readonly reason:
      | 'invalid_task'
      | 'task_limit'
      | 'file_limit'
      | 'disk_limit'
      | 'source_protected'
      | 'workspace_exists'
      | 'workspace_invalid',
    message: string
  ) {
    super(message)
    this.name = 'CodeAgentWorkspaceError'
  }
}

interface WorkspaceMarker {
  taskId: string
  ownerInstanceId: string
  createdAt: string
  status: 'active' | 'finished'
}

interface IgnoreLevel {
  basePath: string
  matcher: Ignore
}

interface CopyState {
  destinationPath: string
  sourceRoot: string
  taskId: string
  copiedFiles: number
  copiedBytes: number
  excluded: ExcludedWorkspaceEntry[]
  snapshot: CodeAgentWorkspaceSnapshotEntry[]
}

export class CodeAgentWorkspaceManager {
  private readonly rootPath: string
  private readonly applicationRoot: string
  private readonly protectedRoots: string[]
  private readonly limits: CodeAgentWorkspaceLimits
  private readonly instanceId: string
  private readonly now: () => Date
  private readonly activeTaskIds = new Set<string>()
  private initialized = false

  constructor(options: CodeAgentWorkspaceManagerOptions) {
    this.rootPath = normalizeWindowsPath(options.rootPath)
    this.applicationRoot = normalizeWindowsPath(options.applicationRoot)
    this.protectedRoots = [
      this.applicationRoot,
      ...(options.protectedRoots ?? getDefaultCredentialRoots())
    ].map(normalizeWindowsPath)
    this.limits = { ...DEFAULT_CODE_AGENT_WORKSPACE_LIMITS, ...options.limits }
    this.instanceId = options.instanceId ?? randomUUID()
    this.now = options.now ?? (() => new Date())
    validateLimits(this.limits)
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    await ensureSafeDirectory(this.rootPath)
    await this.cleanupOrphanedWorkspaces()
    await this.cleanupExpiredWorkspaces()
    this.initialized = true
  }

  workspacePathFor(taskId: string): string {
    if (!isUuid(taskId)) {
      throw new CodeAgentWorkspaceError('invalid_task', 'Task identifiers must be UUIDs.')
    }
    const taskPath = normalizeWindowsPath(join(this.rootPath, taskId))
    if (!isWindowsPathInside(this.rootPath, taskPath)) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The task path escaped the Orbit root.'
      )
    }
    return taskPath
  }

  async createWorkspace(
    sourceRoot: string,
    taskId: string = randomUUID()
  ): Promise<CodeAgentWorkspace> {
    await this.initialize()
    if (!isUuid(taskId)) {
      throw new CodeAgentWorkspaceError('invalid_task', 'Task identifiers must be UUIDs.')
    }
    if (this.activeTaskIds.size >= this.limits.maxConcurrentTasks) {
      throw new CodeAgentWorkspaceError(
        'task_limit',
        `At most ${this.limits.maxConcurrentTasks} Code Agent tasks may be active.`
      )
    }
    if (this.activeTaskIds.has(taskId)) {
      throw new CodeAgentWorkspaceError(
        'workspace_exists',
        'This task already has an active workspace.'
      )
    }

    this.activeTaskIds.add(taskId)
    let taskPath: string | undefined
    try {
      const sourcePath = await assertNoReparsePointComponents(sourceRoot)
      const canonicalSource = await realpath(sourcePath)
      if (this.protectedRoots.some((root) => isWindowsPathInside(root, canonicalSource))) {
        throw new CodeAgentWorkspaceError(
          'source_protected',
          'Code Agent cannot copy from a protected Orbit or credential location.'
        )
      }
      if (
        isWindowsPathInside(canonicalSource, this.rootPath) ||
        isWindowsPathInside(this.rootPath, canonicalSource)
      ) {
        throw new CodeAgentWorkspaceError(
          'source_protected',
          'The source and Orbit workspace roots cannot overlap.'
        )
      }
      const sourceStat = await stat(canonicalSource)
      if (!sourceStat.isDirectory()) {
        throw new CodeAgentWorkspaceError('workspace_invalid', 'The source must be a directory.')
      }

      taskPath = this.workspacePathFor(taskId)
      try {
        await mkdir(taskPath)
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        if (code === 'EEXIST') {
          throw new CodeAgentWorkspaceError(
            'workspace_exists',
            'A workspace already exists for this task identifier.'
          )
        }
        throw error
      }
      await assertNoReparsePointComponents(taskPath)
      await this.writeMarker(taskPath, taskId, 'active')

      const state: CopyState = {
        destinationPath: taskPath,
        sourceRoot: canonicalSource,
        taskId,
        copiedFiles: 0,
        copiedBytes: 0,
        excluded: [],
        snapshot: []
      }
      await this.copyDirectory(canonicalSource, '', state)
      await this.assertWorkspaceWithinLimits(taskId)
      return {
        taskId,
        path: taskPath,
        sourcePath: canonicalSource,
        copiedFiles: state.copiedFiles,
        copiedBytes: state.copiedBytes,
        excluded: state.excluded.sort((left, right) => left.path.localeCompare(right.path)),
        snapshot: state.snapshot.sort((left, right) => left.path.localeCompare(right.path))
      }
    } catch (error) {
      this.activeTaskIds.delete(taskId)
      if (taskPath) await this.removeOwnedWorkspace(taskPath, taskId)
      throw error
    }
  }

  async releaseTask(taskId: string): Promise<void> {
    if (!this.activeTaskIds.delete(taskId)) return
    const taskPath = normalizeWindowsPath(join(this.rootPath, taskId))
    await this.writeMarker(taskPath, taskId, 'finished')
  }

  async assertWorkspaceWithinLimits(taskId: string): Promise<{ files: number; bytes: number }> {
    const taskPath = await this.getTaskPath(taskId)
    const usage = await inspectWorkspaceTree(taskPath)
    if (usage.files > this.limits.maxWorkspaceFiles) {
      throw new CodeAgentWorkspaceError('file_limit', 'The task workspace exceeded its file limit.')
    }
    if (usage.bytes > this.limits.maxWorkspaceBytes) {
      throw new CodeAgentWorkspaceError('disk_limit', 'The task workspace exceeded its disk limit.')
    }
    return usage
  }

  async cleanupOrphanedWorkspaces(): Promise<string[]> {
    await ensureSafeDirectory(this.rootPath)
    const removed: string[] = []
    for (const entry of await readdir(this.rootPath, { withFileTypes: true })) {
      if (!isUuid(entry.name)) continue
      const taskPath = normalizeWindowsPath(join(this.rootPath, entry.name))
      const metadata = await lstat(taskPath)
      if (metadata.isSymbolicLink()) {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'Orphan cleanup refused a reparse point at a task path.'
        )
      }
      if (!metadata.isDirectory()) continue
      await assertTaskRootContained(this.rootPath, taskPath)
      const marker = await this.readMarker(taskPath)
      if (!marker || marker.ownerInstanceId === this.instanceId) continue
      await assertWorkspaceRemovalContained(this.rootPath, taskPath)
      await rm(taskPath, { recursive: true, force: false })
      removed.push(entry.name)
    }
    return removed
  }

  async cleanupExpiredWorkspaces(): Promise<string[]> {
    await ensureSafeDirectory(this.rootPath)
    const removed: string[] = []
    const now = this.now().getTime()
    for (const entry of await readdir(this.rootPath, { withFileTypes: true })) {
      if (!isUuid(entry.name) || this.activeTaskIds.has(entry.name)) continue
      const taskPath = normalizeWindowsPath(join(this.rootPath, entry.name))
      const metadata = await lstat(taskPath)
      if (metadata.isSymbolicLink()) {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'Retention cleanup refused a reparse point at a task path.'
        )
      }
      if (!metadata.isDirectory()) continue
      await assertTaskRootContained(this.rootPath, taskPath)
      const marker = await this.readMarker(taskPath)
      if (!marker) continue
      const age = now - new Date(marker.createdAt).getTime()
      if (!Number.isFinite(age) || age < this.limits.retentionMs) continue
      await assertWorkspaceRemovalContained(this.rootPath, taskPath)
      await rm(taskPath, { recursive: true, force: false })
      removed.push(entry.name)
    }
    return removed
  }

  private async copyDirectory(
    sourceDirectory: string,
    relativeDirectory: string,
    state: CopyState,
    inheritedIgnoreLevels: IgnoreLevel[] = []
  ): Promise<void> {
    const localDirectory = relativeDirectory
      ? join(sourceDirectory, ...relativeDirectory.split('/'))
      : sourceDirectory
    const directoryStat = await lstat(localDirectory)
    if (directoryStat.isSymbolicLink()) {
      state.excluded.push({ path: relativeDirectory || '.', reason: 'reparse-point' })
      return
    }

    const matcher = await this.loadGitignore(localDirectory, relativeDirectory, state.sourceRoot)
    const ignoreLevels =
      matcher === undefined
        ? inheritedIgnoreLevels
        : [...inheritedIgnoreLevels, { basePath: relativeDirectory, matcher }]
    const entries = await readdir(localDirectory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      const normalizedRelativePath = relativePath.replaceAll('\\', '/')
      if (entry.name === WORKSPACE_MARKER) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'protected-location' })
        continue
      }
      if (entry.name.toLowerCase() === '.git') {
        state.excluded.push({ path: normalizedRelativePath, reason: 'git-metadata' })
        continue
      }

      const sourcePath = join(localDirectory, entry.name)
      let normalizedSourcePath: string
      let normalizedDestinationPath: string
      try {
        normalizedSourcePath = normalizeWindowsPath(sourcePath)
        normalizedDestinationPath = normalizeWindowsPath(
          join(state.destinationPath, ...normalizedRelativePath.split('/'))
        )
      } catch (error) {
        if (error instanceof CodeAgentPathError && error.reason === 'path_too_long') {
          state.excluded.push({ path: normalizedRelativePath, reason: 'path-too-long' })
          continue
        }
        throw error
      }
      const metadata = await lstat(sourcePath)
      if (metadata.isSymbolicLink()) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'reparse-point' })
        continue
      }
      if (this.protectedRoots.some((root) => isWindowsPathInside(root, normalizedSourcePath))) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'protected-location' })
        continue
      }
      if (isIgnored(normalizedRelativePath, entry.isDirectory(), ignoreLevels)) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'gitignored' })
        continue
      }

      if (entry.isDirectory()) {
        await mkdir(normalizedDestinationPath)
        await this.copyDirectory(sourceDirectory, normalizedRelativePath, state, ignoreLevels)
        continue
      }
      if (!entry.isFile()) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'reparse-point' })
        continue
      }
      if (metadata.nlink > 1) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'hard-link' })
        continue
      }
      if (isSecretLookingName(normalizedRelativePath)) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'secret-looking-name' })
        continue
      }
      if (!isAllowlistedTextPath(normalizedRelativePath)) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'not-allowlisted' })
        continue
      }
      if (metadata.size > this.limits.maxSingleFileBytes) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'file-too-large' })
        continue
      }

      const content = await readSourceFileSafely(sourcePath, state.sourceRoot)
      if (content.byteLength > this.limits.maxSingleFileBytes) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'file-too-large' })
        continue
      }
      if (!isUtf8Text(content)) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'not-allowlisted' })
        continue
      }
      if (containsSecretPattern(content.toString('utf8'))) {
        state.excluded.push({ path: normalizedRelativePath, reason: 'secret-pattern' })
        continue
      }
      const destination = normalizedDestinationPath
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, content, { flag: 'wx' })
      const workspaceMetadata = await lstat(destination)
      state.snapshot.push({
        path: normalizedRelativePath,
        sha256: createHash('sha256').update(content).digest('hex'),
        size: content.byteLength,
        sourceMode: metadata.mode & 0o777,
        workspaceMode: workspaceMetadata.mode & 0o777
      })
      state.copiedFiles += 1
      state.copiedBytes += content.byteLength
      this.assertUsageWithinLimits(state.copiedFiles, state.copiedBytes)
    }
  }

  private async loadGitignore(
    directory: string,
    relativeDirectory: string,
    sourceRoot: string
  ): Promise<Ignore | undefined> {
    const ignorePath = join(directory, '.gitignore')
    try {
      const metadata = await lstat(ignorePath)
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        return undefined
      }
      const matcher = ignore({ ignorecase: true })
      matcher.add((await readSourceFileSafely(ignorePath, sourceRoot)).toString('utf8'))
      return matcher
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code === 'ENOENT') return undefined
      throw new Error(
        `Could not safely read .gitignore${relativeDirectory ? ` in ${relativeDirectory}` : ''}.`,
        { cause: error }
      )
    }
  }

  private assertUsageWithinLimits(files: number, bytes: number): void {
    if (files > this.limits.maxWorkspaceFiles) {
      throw new CodeAgentWorkspaceError(
        'file_limit',
        'The source exceeds the workspace file limit.'
      )
    }
    if (bytes > this.limits.maxWorkspaceBytes) {
      throw new CodeAgentWorkspaceError(
        'disk_limit',
        'The source exceeds the workspace disk limit.'
      )
    }
  }

  private async getTaskPath(taskId: string): Promise<string> {
    if (!isUuid(taskId)) {
      throw new CodeAgentWorkspaceError('invalid_task', 'Task identifiers must be UUIDs.')
    }
    const taskPath = normalizeWindowsPath(join(this.rootPath, taskId))
    if (!isWindowsPathInside(this.rootPath, taskPath)) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The task path escaped the Orbit root.'
      )
    }
    await assertNoReparsePointComponents(taskPath)
    return taskPath
  }

  private async writeMarker(
    taskPath: string,
    taskId: string,
    status: WorkspaceMarker['status']
  ): Promise<void> {
    const marker: WorkspaceMarker = {
      taskId,
      ownerInstanceId: this.instanceId,
      createdAt: this.now().toISOString(),
      status
    }
    const markerPath = join(taskPath, WORKSPACE_MARKER)
    if (status === 'active') {
      const fileHandle = await open(markerPath, 'wx')
      try {
        await fileHandle.writeFile(JSON.stringify(marker), 'utf8')
      } finally {
        await fileHandle.close()
      }
      return
    }

    const previousMarker = await this.readMarker(taskPath)
    if (
      !previousMarker ||
      previousMarker.taskId !== taskId ||
      previousMarker.ownerInstanceId !== this.instanceId
    ) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The task marker changed before the workspace could be released.'
      )
    }
    const beforeOpen = await lstat(markerPath)
    if (beforeOpen.isSymbolicLink() || !beforeOpen.isFile() || beforeOpen.nlink > 1) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The task marker is not a regular file.'
      )
    }
    const canonicalPath = await realpath(markerPath)
    const canonicalTaskPath = await realpath(taskPath)
    if (!isWindowsPathInside(canonicalTaskPath, canonicalPath)) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The task marker resolves outside its task directory.'
      )
    }
    const fileHandle = await open(markerPath, 'r+')
    try {
      const openedStat = await fileHandle.stat()
      const currentStat = await lstat(markerPath)
      const currentPath = await realpath(markerPath)
      if (
        !sameFileIdentity(beforeOpen, openedStat) ||
        !sameFileIdentity(beforeOpen, currentStat) ||
        currentStat.isSymbolicLink() ||
        !isWindowsPathInside(canonicalTaskPath, currentPath)
      ) {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'The task marker changed while it was being opened.'
        )
      }
      await fileHandle.truncate(0)
      await fileHandle.writeFile(JSON.stringify(marker), 'utf8')
    } finally {
      await fileHandle.close()
    }
  }

  private async readMarker(taskPath: string): Promise<WorkspaceMarker | undefined> {
    try {
      const marker = JSON.parse(
        (await readSourceFileSafely(join(taskPath, WORKSPACE_MARKER), taskPath)).toString('utf8')
      ) as unknown
      if (!isWorkspaceMarker(marker)) return undefined
      return marker
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code === 'ENOENT') return undefined
      throw new Error('A Code Agent workspace marker could not be safely read.', { cause: error })
    }
  }

  private async removeOwnedWorkspace(taskPath: string, taskId: string): Promise<void> {
    const metadata = await lstat(taskPath).catch((error: unknown) => {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code === 'ENOENT') return undefined
      throw error
    })
    if (!metadata || !metadata.isDirectory() || metadata.isSymbolicLink()) return
    const marker = await this.readMarker(taskPath)
    if (marker?.taskId === taskId && marker.ownerInstanceId === this.instanceId) {
      await assertWorkspaceRemovalContained(this.rootPath, taskPath)
      await rm(taskPath, { recursive: true, force: false })
    }
  }
}

export async function readSourceFileSafely(
  sourcePath: string,
  sourceRoot: string,
  beforeOpen?: () => Promise<void>
): Promise<Buffer> {
  const expectedStat = await lstat(sourcePath)
  if (expectedStat.isSymbolicLink() || !expectedStat.isFile() || expectedStat.nlink > 1) {
    throw new CodeAgentWorkspaceError(
      'workspace_invalid',
      'Source file changed into a link or non-regular file before it was opened.'
    )
  }
  await beforeOpen?.()

  const noFollow = Reflect.get(fsConstants, 'O_NOFOLLOW')
  const flags = fsConstants.O_RDONLY | (typeof noFollow === 'number' ? noFollow : 0)
  const fileHandle = await open(sourcePath, flags)
  try {
    const openedStat = await fileHandle.stat()
    const currentStat = await lstat(sourcePath)
    const canonicalFilePath = await realpath(sourcePath)
    if (
      !openedStat.isFile() ||
      currentStat.isSymbolicLink() ||
      !currentStat.isFile() ||
      openedStat.nlink > 1 ||
      currentStat.nlink > 1 ||
      !sameFileIdentity(expectedStat, openedStat) ||
      !sameFileIdentity(expectedStat, currentStat) ||
      !isWindowsPathInside(sourceRoot, canonicalFilePath)
    ) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'Source file validation failed after opening; no file content was read.'
      )
    }

    const content = await fileHandle.readFile()
    const completedStat = await fileHandle.stat()
    if (!sameFileIdentity(openedStat, completedStat)) {
      throw new CodeAgentWorkspaceError(
        'workspace_invalid',
        'The source file changed while its contents were being read.'
      )
    }
    return content
  } finally {
    await fileHandle.close()
  }
}

async function inspectWorkspaceTree(taskPath: string): Promise<{ files: number; bytes: number }> {
  const rootMetadata = await lstat(taskPath)
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
    throw new CodeAgentWorkspaceError(
      'workspace_invalid',
      'The task workspace root is not a regular directory.'
    )
  }
  const canonicalRoot = await realpath(taskPath)
  let files = 0
  let bytes = 0

  const visit = async (directoryPath: string): Promise<void> => {
    for (const entry of await readdir(directoryPath, { withFileTypes: true })) {
      const fullPath = join(directoryPath, entry.name)
      const metadata = await lstat(fullPath)
      const canonicalPath = await realpath(fullPath)
      if (!isWindowsPathInside(canonicalRoot, canonicalPath)) {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'Workspace validation refused a path resolving outside the task root.'
        )
      }
      if (metadata.isSymbolicLink()) {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'A symlink, junction, or reparse point appeared inside the task workspace.'
        )
      }
      if (metadata.isDirectory()) {
        await visit(fullPath)
      } else if (metadata.isFile()) {
        if (metadata.nlink > 1) {
          throw new CodeAgentWorkspaceError(
            'workspace_invalid',
            'A hard-linked file appeared inside the task workspace.'
          )
        }
        if (entry.name !== WORKSPACE_MARKER) {
          files += 1
          bytes += metadata.size
        }
      } else {
        throw new CodeAgentWorkspaceError(
          'workspace_invalid',
          'A non-regular filesystem entry appeared inside the task workspace.'
        )
      }
    }
  }

  await visit(taskPath)
  return { files, bytes }
}

async function assertWorkspaceRemovalContained(
  managedRoot: string,
  taskPath: string
): Promise<void> {
  await assertTaskRootContained(managedRoot, taskPath)
  await inspectWorkspaceTree(taskPath)
}

async function assertTaskRootContained(managedRoot: string, taskPath: string): Promise<void> {
  const canonicalManagedRoot = await realpath(managedRoot)
  const canonicalTaskPath = await realpath(taskPath)
  if (!isWindowsPathInside(canonicalManagedRoot, canonicalTaskPath)) {
    throw new CodeAgentWorkspaceError(
      'workspace_invalid',
      'Workspace cleanup refused a task path resolving outside Orbit’s task root.'
    )
  }
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

export function getDefaultCredentialRoots(environment: NodeJS.ProcessEnv = process.env): string[] {
  const profile = environment['USERPROFILE'] ?? homedir()
  const appData = environment['APPDATA'] ?? join(profile, 'AppData', 'Roaming')
  const localAppData = environment['LOCALAPPDATA'] ?? join(profile, 'AppData', 'Local')
  return [
    join(profile, '.ssh'),
    join(profile, '.aws'),
    join(profile, '.azure'),
    join(profile, '.kube'),
    join(profile, '.docker'),
    join(profile, '.gnupg'),
    join(profile, '.config', 'gcloud'),
    join(appData, 'Microsoft', 'Credentials'),
    join(appData, 'Microsoft', 'Protect'),
    join(localAppData, 'Microsoft', 'Credentials')
  ]
}

export function isSecretLookingName(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/')
  return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(normalized))
}

export function containsSecretPattern(text: string): boolean {
  return SECRET_CONTENT_PATTERNS.some((pattern) => pattern.test(text))
}

function isAllowlistedTextPath(relativePath: string): boolean {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase()
  if (ALLOWED_EXTENSIONLESS_NAMES.has(name)) return true
  return TEXT_EXTENSION_ALLOWLIST.has(extname(name).toLowerCase())
}

function isUtf8Text(content: Buffer): boolean {
  if (content.includes(0)) return false
  const decoded = content.toString('utf8')
  return Buffer.from(decoded, 'utf8').equals(content)
}

function isIgnored(path: string, isDirectory: boolean, levels: readonly IgnoreLevel[]): boolean {
  return levels.some((level) => {
    const localPath = posix.relative(level.basePath, path)
    if (!localPath || localPath.startsWith('../')) return false
    return level.matcher.ignores(isDirectory ? `${localPath}/` : localPath)
  })
}

async function ensureSafeDirectory(directoryPath: string): Promise<void> {
  const normalized = normalizeWindowsPath(directoryPath)
  const parsed = win32.parse(normalized)
  const components = normalized.slice(parsed.root.length).split(win32.sep).filter(Boolean)
  let current = parsed.root
  for (const component of components) {
    current = win32.join(current, component)
    try {
      await mkdir(current)
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code !== 'EEXIST') throw error
    }
    const metadata = await lstat(current)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('The Orbit workspace root contains a symlink or non-directory component.')
    }
  }
}

function validateLimits(limits: CodeAgentWorkspaceLimits): void {
  if (
    !Number.isInteger(limits.maxConcurrentTasks) ||
    limits.maxConcurrentTasks < 1 ||
    !Number.isSafeInteger(limits.maxWorkspaceBytes) ||
    limits.maxWorkspaceBytes < 1 ||
    !Number.isSafeInteger(limits.maxWorkspaceFiles) ||
    limits.maxWorkspaceFiles < 1 ||
    !Number.isSafeInteger(limits.maxSingleFileBytes) ||
    limits.maxSingleFileBytes < 1 ||
    !Number.isSafeInteger(limits.retentionMs) ||
    limits.retentionMs < 1
  ) {
    throw new Error('Code Agent workspace limits must be positive safe integers.')
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function isWorkspaceMarker(value: unknown): value is WorkspaceMarker {
  if (!value || typeof value !== 'object') return false
  const marker = value as Record<string, unknown>
  return (
    typeof marker['taskId'] === 'string' &&
    isUuid(marker['taskId']) &&
    typeof marker['ownerInstanceId'] === 'string' &&
    typeof marker['createdAt'] === 'string' &&
    (marker['status'] === 'active' || marker['status'] === 'finished')
  )
}
