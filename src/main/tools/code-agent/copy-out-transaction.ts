import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir
} from 'node:fs/promises'
import { dirname, join, relative, win32 } from 'node:path'
import { z } from 'zod'
import type { AuditPayload } from '../../store/database'
import { assertNoCaseCollisions, validateCodeAgentDiffPath } from './diff-review'
import {
  assertNoReparsePointComponents,
  isWindowsPathInside,
  normalizeWindowsPath
} from './path-policy'
import type { CodeAgentCopyOutPlanEntry } from './diff-review'

const HASH_PATTERN = /^[a-f0-9]{64}$/
const JOURNAL_VERSION = 1
const BACKUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const StateSchema = z.enum(['prepared', 'applying', 'applied', 'rolled_back'])
const JournalFileSchema = z
  .object({
    path: z.string().min(1).max(32_000),
    expectedPreimageHash: z.string().regex(HASH_PATTERN).nullable(),
    expectedPreimageMode: z.number().int().min(0).max(0o777).nullable(),
    backupName: z
      .string()
      .regex(/^preimage-[0-9]{4}\.bin$/)
      .nullable(),
    contentHash: z.string().regex(HASH_PATTERN).nullable(),
    mode: z.number().int().min(0).max(0o777).nullable(),
    tempName: z.string().regex(/^\.orbit-copyout-[a-f0-9-]{36}-[0-9]{4}\.tmp$/),
    applied: z.boolean()
  })
  .strict()
const JournalSchema = z
  .object({
    version: z.literal(JOURNAL_VERSION),
    transactionId: z.string().uuid(),
    taskId: z.string().uuid(),
    sourceRoot: z.string().min(1).max(32_000),
    diffHash: z.string().regex(HASH_PATTERN),
    preimageSetHash: z.string().regex(HASH_PATTERN),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    state: StateSchema,
    files: z.array(JournalFileSchema).min(1).max(500),
    createdDirectories: z.array(z.string().min(1).max(32_000)).max(2_000)
  })
  .strict()
type JournalFile = z.infer<typeof JournalFileSchema>
type TransactionJournal = z.infer<typeof JournalSchema>

export interface CodeAgentCopyOutInput {
  transactionId: string
  taskId: string
  sourceRoot: string
  diffHash: string
  preimageSetHash: string
  files: readonly CodeAgentCopyOutPlanEntry[]
  isCancelled: () => boolean
}

export interface CodeAgentCopyOutTransactionOptions {
  rootPath: string
  audit: (action: string, payload: AuditPayload) => void
  now?: () => Date
  retentionMs?: number
  secureDirectory?: (path: string) => Promise<void>
  faultInjector?: (
    point: 'after-target-validated' | 'after-file-applied',
    fileIndex: number
  ) => void
}

export class SimulatedCodeAgentCrash extends Error {
  constructor() {
    super('Simulated process interruption.')
    this.name = 'SimulatedCodeAgentCrash'
  }
}

export class CodeAgentCopyOutTransactions {
  private readonly rootPath: string
  private readonly now: () => Date
  private readonly retentionMs: number
  private readonly secureDirectory: (path: string) => Promise<void>
  private readonly faultInjector?: CodeAgentCopyOutTransactionOptions['faultInjector']
  private initialized = false
  private applying = false
  private recoveryRequired = false

  constructor(private readonly options: CodeAgentCopyOutTransactionOptions) {
    this.rootPath = normalizeWindowsPath(options.rootPath)
    this.now = options.now ?? (() => new Date())
    this.retentionMs = options.retentionMs ?? BACKUP_RETENTION_MS
    this.secureDirectory = options.secureDirectory ?? restrictDirectoryToCurrentUser
    this.faultInjector = options.faultInjector
    if (!Number.isFinite(this.retentionMs) || this.retentionMs < 0) {
      throw new Error('Backup retention must be a non-negative finite duration.')
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    if (process.platform !== 'win32') {
      throw new Error('Code Agent copy-out transactions require Windows ACL support.')
    }
    await mkdir(this.rootPath, { recursive: true })
    await assertNoReparsePointComponents(this.rootPath)
    await this.secureDirectory(this.rootPath)
    await this.recoverIncompleteTransactions()
    this.recoveryRequired = false
    await this.pruneExpiredBackups()
    this.initialized = true
  }

  async apply(input: CodeAgentCopyOutInput): Promise<void> {
    await this.initialize()
    if (this.recoveryRequired) {
      throw new Error('An incomplete copy-out requires recovery before another transaction.')
    }
    if (this.applying) throw new Error('Another Code Agent copy-out transaction is active.')
    if (input.isCancelled()) throw new Error('Copy-out was cancelled before it started.')
    const files = [...input.files].sort((left, right) => comparePaths(left.path, right.path))
    if (files.length === 0 || files.length > 500) {
      throw new Error('Copy-out must contain between 1 and 500 changed paths.')
    }
    assertNoCaseCollisions(files.map((file) => file.path))
    if (
      files.some(
        (file) =>
          (file.expectedPreimageHash !== null && !HASH_PATTERN.test(file.expectedPreimageHash)) ||
          (file.contentHash !== null && !HASH_PATTERN.test(file.contentHash)) ||
          (file.expectedPreimageHash === null) !== (file.expectedPreimageMode === null)
      )
    ) {
      throw new Error('The approved preimage set contains invalid metadata.')
    }
    const sourceRoot = await resolveRoot(input.sourceRoot)
    if (sourceRoot.toLowerCase() !== input.sourceRoot.toLowerCase()) {
      throw new Error('The selected source folder changed after approval.')
    }
    const directory = join(this.rootPath, input.transactionId)
    await mkdir(directory)
    try {
      await this.secureDirectory(directory)
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
    this.applying = true
    this.pendingFiles.set(input.transactionId, files)
    let journalPersisted = false
    try {
      const journal = await this.prepareJournal(directory, sourceRoot, input, files)
      await this.writeJournal(directory, journal)
      journalPersisted = true
      this.auditState('prepared', journal)
      const applying = this.withState(journal, 'applying')
      this.recoveryRequired = true
      try {
        await this.writeJournal(directory, applying)
        this.auditState('applying', applying)
        const finalJournal = await this.applyFiles(directory, applying, input.isCancelled)
        const applied = this.withState(finalJournal, 'applied')
        await this.writeJournal(directory, applied)
        this.auditState('applied', applied)
        this.recoveryRequired = false
      } catch (error) {
        if (error instanceof SimulatedCodeAgentCrash) throw error
        const currentJournal = await this.readJournal(directory)
        await this.rollback(directory, currentJournal)
        this.recoveryRequired = false
        throw error
      }
    } catch (error) {
      if (!journalPersisted) await rm(directory, { recursive: true, force: true })
      throw error
    } finally {
      this.pendingFiles.delete(input.transactionId)
      this.applying = false
    }
  }

  async recoverIncompleteTransactions(): Promise<void> {
    await this.initializeRoot()
    for (const name of await readdir(this.rootPath)) {
      if (!isUuid(name)) throw new Error('The transaction folder contains an unexpected entry.')
      const directory = join(this.rootPath, name)
      await assertNoReparsePointComponents(directory)
      const entries = await readdir(directory)
      if (!entries.includes('journal.json')) {
        await rm(directory, { recursive: true, force: false })
        continue
      }
      const journal = await this.readJournal(directory)
      if (journal.transactionId !== name) {
        throw new Error('A transaction journal does not match its directory name.')
      }
      if (journal.state === 'applying') {
        await this.rollback(directory, journal)
      } else if (journal.state === 'prepared') {
        const rolledBack = this.withState(journal, 'rolled_back')
        await this.writeJournal(directory, rolledBack)
        this.auditState('rolled_back', rolledBack)
      }
    }
  }

  async pruneExpiredBackups(): Promise<number> {
    await this.initializeRoot()
    let deleted = 0
    const cutoff = this.now().getTime() - this.retentionMs
    for (const name of await readdir(this.rootPath)) {
      if (!isUuid(name)) throw new Error('The transaction folder contains an unexpected entry.')
      const directory = join(this.rootPath, name)
      const journal = await this.readJournal(directory)
      if (
        (journal.state === 'applied' || journal.state === 'rolled_back') &&
        Date.parse(journal.updatedAt) < cutoff
      ) {
        this.auditState('backup_deleted', journal)
        await rm(directory, { recursive: true, force: false })
        deleted += 1
      }
    }
    return deleted
  }

  private async prepareJournal(
    directory: string,
    sourceRoot: string,
    input: CodeAgentCopyOutInput,
    files: readonly CodeAgentCopyOutPlanEntry[]
  ): Promise<TransactionJournal> {
    const createdAt = this.now().toISOString()
    const journalFiles: JournalFile[] = []
    const directories = new Set<string>()
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]!
      const destination = validateCodeAgentDiffPath(sourceRoot, file.path)
      const current = await readVerifiedFile(sourceRoot, file.path)
      if (
        (current?.sha256 ?? null) !== file.expectedPreimageHash ||
        (current?.mode ?? null) !== file.expectedPreimageMode
      ) {
        throw new Error(`The approved preimage changed: ${file.path}`)
      }
      if (file.content) {
        const actualContentHash = sha256(file.content)
        if (actualContentHash !== file.contentHash) {
          throw new Error(`The reviewed workspace payload changed: ${file.path}`)
        }
      } else if (file.contentHash !== null || file.mode !== null) {
        throw new Error('A deletion entry contains an unexpected postimage.')
      }
      if (current && !file.expectedPreimageHash) {
        throw new Error('A destination appeared after approval.')
      }
      const backupName = current ? `preimage-${String(index).padStart(4, '0')}.bin` : null
      if (current && backupName) {
        await writeDurableFile(join(directory, backupName), current.bytes)
        if (sha256(await readFile(join(directory, backupName))) !== current.sha256) {
          throw new Error('A preimage backup failed hash verification.')
        }
      }
      const parent = dirname(destination)
      for (const missing of await findMissingDirectories(sourceRoot, parent)) {
        directories.add(missing)
      }
      journalFiles.push({
        path: file.path,
        expectedPreimageHash: file.expectedPreimageHash,
        expectedPreimageMode: file.expectedPreimageMode,
        backupName,
        contentHash: file.contentHash,
        mode: file.mode,
        tempName: `.orbit-copyout-${input.transactionId}-${String(index).padStart(4, '0')}.tmp`,
        applied: false
      })
    }

    const journal = JournalSchema.parse({
      version: JOURNAL_VERSION,
      transactionId: input.transactionId,
      taskId: input.taskId,
      sourceRoot,
      diffHash: input.diffHash,
      preimageSetHash: input.preimageSetHash,
      createdAt,
      updatedAt: createdAt,
      state: 'prepared',
      files: journalFiles,
      createdDirectories: [...directories].sort(comparePaths)
    })
    const computedPreimageSetHash = hashPreimageSet(journal.files)
    if (computedPreimageSetHash !== journal.preimageSetHash) {
      throw new Error('The preimage set changed after approval.')
    }
    return journal
  }

  private async applyFiles(
    directory: string,
    initialJournal: TransactionJournal,
    isCancelled: () => boolean
  ): Promise<TransactionJournal> {
    let journal = initialJournal
    for (let index = 0; index < journal.files.length; index += 1) {
      if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
      let file = journal.files[index]!
      await validateRootAndCreateParents(journal.sourceRoot, file.path, journal.createdDirectories)
      const current = await readVerifiedFile(journal.sourceRoot, file.path)
      if (
        (current?.sha256 ?? null) !== file.expectedPreimageHash ||
        (current?.mode ?? null) !== file.expectedPreimageMode
      ) {
        throw new Error(`The approved preimage changed immediately before writing: ${file.path}`)
      }
      this.faultInjector?.('after-target-validated', index + 1)
      if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
      await validateRootAndCreateParents(journal.sourceRoot, file.path, journal.createdDirectories)
      const destination = validateCodeAgentDiffPath(journal.sourceRoot, file.path)
      const tempPath = join(dirname(destination), file.tempName)
      if (file.contentHash === null) {
        if (current) {
          await validateRootAndCreateParents(
            journal.sourceRoot,
            file.path,
            journal.createdDirectories
          )
          const beforeDelete = await readVerifiedFile(journal.sourceRoot, file.path)
          if (
            beforeDelete?.sha256 !== file.expectedPreimageHash ||
            beforeDelete?.mode !== file.expectedPreimageMode
          ) {
            throw new Error(
              `The approved preimage changed immediately before deletion: ${file.path}`
            )
          }
          if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
          await rename(destination, tempPath)
          if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
          const tombstone = await readVerifiedAbsolute(tempPath, journal.sourceRoot)
          if (!tombstone || tombstone.sha256 !== file.expectedPreimageHash) {
            throw new Error(`The file changed during deletion: ${file.path}`)
          }
          await rm(tempPath)
        }
      } else {
        const plan = this.currentPlanFile(file, initialJournal)
        if (!plan?.content) throw new Error('The reviewed file payload is unavailable.')
        await writeDurableFile(tempPath, plan.content, file.mode ?? undefined)
        if (sha256(await readFile(tempPath)) !== file.contentHash) {
          throw new Error(`The staged file failed hash verification: ${file.path}`)
        }
        await validateRootAndCreateParents(
          journal.sourceRoot,
          file.path,
          journal.createdDirectories
        )
        const immediatelyBeforeRename = await readVerifiedFile(journal.sourceRoot, file.path)
        if (
          (immediatelyBeforeRename?.sha256 ?? null) !== file.expectedPreimageHash ||
          (immediatelyBeforeRename?.mode ?? null) !== file.expectedPreimageMode
        ) {
          await removeVerifiedTemp(journal.sourceRoot, file.path, file.tempName)
          throw new Error(`The approved preimage changed immediately before writing: ${file.path}`)
        }
        if (isCancelled()) {
          await removeVerifiedTemp(journal.sourceRoot, file.path, file.tempName)
          throw new Error('Copy-out was cancelled; rolling back changes.')
        }
        await rename(tempPath, destination)
        const written = await readVerifiedFile(journal.sourceRoot, file.path)
        if (written?.sha256 !== file.contentHash || written?.mode !== file.mode) {
          throw new Error(`The applied file failed hash verification: ${file.path}`)
        }
      }
      file = { ...file, applied: true }
      if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
      const nextFiles = journal.files.map((entry, entryIndex) =>
        entryIndex === index ? file : entry
      )
      journal = { ...journal, files: nextFiles, updatedAt: this.now().toISOString() }
      await this.writeJournal(directory, journal)
      this.faultInjector?.('after-file-applied', index + 1)
    }
    if (isCancelled()) throw new Error('Copy-out was cancelled; rolling back changes.')
    return journal
  }

  private currentPlanFile(
    journalFile: JournalFile,
    journal: TransactionJournal
  ): CodeAgentCopyOutPlanEntry | undefined {
    return this.pendingFiles
      .get(journal.transactionId)
      ?.find((file) => file.path === journalFile.path)
  }

  private readonly pendingFiles = new Map<string, readonly CodeAgentCopyOutPlanEntry[]>()

  private async rollback(directory: string, journal: TransactionJournal): Promise<void> {
    const root = await resolveRoot(journal.sourceRoot)
    if (root.toLowerCase() !== journal.sourceRoot.toLowerCase()) {
      throw new Error('The source folder changed during transaction recovery.')
    }
    for (const file of [...journal.files].reverse()) {
      await validateParentIfPresent(root, file.path)
      const destination = validateCodeAgentDiffPath(root, file.path)
      const current = await readVerifiedFile(root, file.path)
      const currentHash = current?.sha256 ?? null
      const currentIsPreimage =
        currentHash === file.expectedPreimageHash && current?.mode === file.expectedPreimageMode
      if (file.expectedPreimageHash === null) {
        if (currentHash !== null) {
          if (currentHash !== file.contentHash) {
            throw new Error(`Recovery found an unexpected file at ${file.path}.`)
          }
          await rm(destination)
        }
      } else if (!currentIsPreimage) {
        if (
          currentHash !== null &&
          currentHash !== file.contentHash &&
          currentHash !== file.expectedPreimageHash
        ) {
          throw new Error(`Recovery found externally changed content at ${file.path}.`)
        }
        if (!file.backupName) throw new Error('A required preimage backup is missing.')
        const backupPath = join(directory, file.backupName)
        const backup = await readFile(backupPath)
        if (sha256(backup) !== file.expectedPreimageHash) {
          throw new Error('A preimage backup failed recovery hash verification.')
        }
        await restoreFile(root, file.path, backup, file.expectedPreimageMode)
      }
      await removeVerifiedTemp(root, file.path, file.tempName)
      const restored = await readVerifiedFile(root, file.path)
      if (
        (restored?.sha256 ?? null) !== file.expectedPreimageHash ||
        (restored?.mode ?? null) !== file.expectedPreimageMode
      ) {
        throw new Error(`Recovery could not verify the preimage: ${file.path}`)
      }
    }
    for (const createdDirectory of [...journal.createdDirectories].sort(
      (left, right) => right.length - left.length
    )) {
      try {
        const relativeDirectory = relative(root, createdDirectory).replaceAll('\\', '/')
        validateCodeAgentDiffPath(root, relativeDirectory)
        const metadata = await lstat(createdDirectory)
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
          throw new Error('Recovery found an unsafe created directory.')
        }
        await rmdir(createdDirectory)
      } catch (error) {
        if (!isErrorCode(error, 'ENOENT') && !isErrorCode(error, 'ENOTEMPTY')) throw error
      }
    }
    const rolledBack = this.withState(journal, 'rolled_back')
    await this.writeJournal(directory, rolledBack)
    this.auditState('rolled_back', rolledBack)
  }

  private async validateTransactionRoot(): Promise<void> {
    await assertNoReparsePointComponents(this.rootPath)
    const resolved = await realpath(this.rootPath)
    if (normalizeWindowsPath(resolved).toLowerCase() !== this.rootPath.toLowerCase()) {
      throw new Error('The transaction folder changed after initialization.')
    }
  }

  private async initializeRoot(): Promise<void> {
    await mkdir(this.rootPath, { recursive: true })
    await this.validateTransactionRoot()
  }

  private async readJournal(directory: string): Promise<TransactionJournal> {
    await this.validateTransactionRoot()
    await assertNoReparsePointComponents(directory)
    const journalPath = join(directory, 'journal.json')
    const metadata = await lstat(journalPath)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink > 1) {
      throw new Error('A transaction journal is not a regular file.')
    }
    return JournalSchema.parse(JSON.parse(await readFile(journalPath, 'utf8')))
  }

  private async writeJournal(directory: string, journal: TransactionJournal): Promise<void> {
    const validated = JournalSchema.parse(journal)
    await this.validateTransactionRoot()
    await assertNoReparsePointComponents(directory)
    await writeDurableJson(join(directory, 'journal.json'), validated)
  }

  private withState(
    journal: TransactionJournal,
    state: TransactionJournal['state']
  ): TransactionJournal {
    return { ...journal, state, updatedAt: this.now().toISOString() }
  }

  private auditState(action: string, journal: TransactionJournal): void {
    this.options.audit(`code_agent.copy_out.${action}`, {
      transactionHash: hashJournal(journal),
      diffHash: journal.diffHash,
      preimageSetHash: journal.preimageSetHash
    })
  }
}

async function validateRootAndCreateParents(
  root: string,
  relativePath: string,
  plannedCreatedDirectories: readonly string[]
): Promise<void> {
  await assertNoReparsePointComponents(root)
  const resolvedRoot = normalizeWindowsPath(await realpath(root))
  if (resolvedRoot.toLowerCase() !== root.toLowerCase()) {
    throw new Error('The source folder changed during copy-out.')
  }
  const destination = validateCodeAgentDiffPath(root, relativePath)
  const components = relative(root, dirname(destination)).split(win32.sep).filter(Boolean)
  let current = root
  for (const component of components) {
    current = win32.join(current, component)
    const metadata = await lstat(current).catch((error: unknown) => {
      if (isErrorCode(error, 'ENOENT')) return undefined
      throw new Error('Could not validate a destination parent.', { cause: error })
    })
    if (!metadata) {
      if (!plannedCreatedDirectories.includes(current)) {
        throw new Error('A destination parent disappeared after approval.')
      }
      await mkdir(current)
      const created = await lstat(current)
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error('A newly created destination parent failed validation.')
      }
    } else if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error('A destination parent is not a verified directory.')
    }
  }
  await validateParentIfPresent(root, relativePath)
}

async function validateParentIfPresent(root: string, relativePath: string): Promise<void> {
  const destination = validateCodeAgentDiffPath(root, relativePath)
  const parent = dirname(destination)
  try {
    await lstat(parent)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return
    throw new Error('Could not validate the destination parent.', { cause: error })
  }
  const normalized = await assertNoReparsePointComponents(parent)
  const resolved = normalizeWindowsPath(await realpath(normalized))
  if (!isWindowsPathInside(root, resolved)) {
    throw new Error('A destination parent escaped the selected source folder.')
  }
}

async function removeVerifiedTemp(
  root: string,
  relativePath: string,
  tempName: string
): Promise<void> {
  const destination = validateCodeAgentDiffPath(root, relativePath)
  const parent = dirname(destination)
  const parentMetadata = await lstat(parent).catch((error: unknown) => {
    if (isErrorCode(error, 'ENOENT')) return undefined
    throw new Error('Could not validate a temporary file parent.', { cause: error })
  })
  if (!parentMetadata) return
  if (parentMetadata.isSymbolicLink() || !parentMetadata.isDirectory()) {
    throw new Error('A temporary file parent is not a verified directory.')
  }
  const normalizedParent = await assertNoReparsePointComponents(parent)
  const realParent = normalizeWindowsPath(await realpath(normalizedParent))
  if (!isWindowsPathInside(root, realParent)) {
    throw new Error('A temporary file parent escaped the selected source folder.')
  }
  const tempPath = join(parent, tempName)
  let metadata
  try {
    metadata = await lstat(tempPath)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return
    throw error
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink > 1) {
    throw new Error('A copy-out temporary path is not a regular file.')
  }
  const canonical = normalizeWindowsPath(await realpath(tempPath))
  if (!isWindowsPathInside(root, canonical)) {
    throw new Error('A copy-out temporary path escaped the selected source folder.')
  }
  await rm(tempPath)
}

async function findMissingDirectories(root: string, parent: string): Promise<string[]> {
  const missing: string[] = []
  let current = parent
  while (isWindowsPathInside(root, current) && current.toLowerCase() !== root.toLowerCase()) {
    try {
      const metadata = await lstat(current)
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new Error('A destination parent is not a verified directory.')
      }
    } catch (error) {
      if (!isErrorCode(error, 'ENOENT')) throw error
      missing.push(current)
    }
    current = dirname(current)
  }
  if (current.toLowerCase() !== root.toLowerCase()) {
    throw new Error('A destination parent escaped the selected source folder.')
  }
  return missing
}

async function readVerifiedFile(
  root: string,
  relativePath: string
): Promise<{ bytes: Buffer; sha256: string; mode: number } | null> {
  const path = validateCodeAgentDiffPath(root, relativePath)
  return readVerifiedAbsolute(path, root)
}

async function readVerifiedAbsolute(
  path: string,
  root: string
): Promise<{ bytes: Buffer; sha256: string; mode: number } | null> {
  let before
  try {
    before = await lstat(path)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1) {
    throw new Error('A copy-out path is not a regular, singly linked file.')
  }
  const noFollow = Reflect.get(fsConstants, 'O_NOFOLLOW')
  const handle = await open(
    path,
    fsConstants.O_RDONLY | (typeof noFollow === 'number' ? noFollow : 0)
  )
  try {
    const opened = await handle.stat()
    const canonical = normalizeWindowsPath(await realpath(path))
    const after = await lstat(path)
    if (
      !opened.isFile() ||
      after.isSymbolicLink() ||
      after.nlink > 1 ||
      !sameFileIdentity(before, opened) ||
      !sameFileIdentity(opened, after) ||
      !isWindowsPathInside(root, canonical)
    ) {
      throw new Error('A copy-out path changed during file verification.')
    }
    const bytes = await handle.readFile()
    const completed = await handle.stat()
    if (!sameFileIdentity(opened, completed) || bytes.byteLength !== completed.size) {
      throw new Error('A copy-out file changed while being read.')
    }
    return { bytes, sha256: sha256(bytes), mode: before.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

async function restoreFile(
  root: string,
  relativePath: string,
  bytes: Buffer,
  mode: number | null
): Promise<void> {
  const destination = validateCodeAgentDiffPath(root, relativePath)
  await mkdir(dirname(destination), { recursive: true })
  const tempPath = join(dirname(destination), `.orbit-restore-${randomUUID()}.tmp`)
  await writeDurableFile(tempPath, bytes, mode ?? undefined)
  if (sha256(await readFile(tempPath)) !== sha256(bytes)) {
    throw new Error('A restored preimage failed hash verification.')
  }
  await validateParentIfPresent(root, relativePath)
  await rename(tempPath, destination)
}

async function resolveRoot(path: string): Promise<string> {
  const normalized = await assertNoReparsePointComponents(path)
  return normalizeWindowsPath(await realpath(normalized))
}

async function writeDurableFile(path: string, bytes: Buffer, mode?: number): Promise<void> {
  const handle = await open(path, 'wx', mode)
  try {
    await handle.writeFile(bytes)
    if (mode !== undefined) await chmod(path, mode)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function writeDurableJson(path: string, value: unknown): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeDurableFile(tempPath, Buffer.from(JSON.stringify(value), 'utf8'))
  await rename(tempPath, path)
}

function hashPreimageSet(files: readonly JournalFile[]): string {
  return sha256(
    JSON.stringify(
      [...files]
        .sort((left, right) => comparePaths(left.path, right.path))
        .map(({ path, expectedPreimageHash, expectedPreimageMode }) => ({
          path,
          expectedPreimageHash,
          expectedPreimageMode
        }))
    )
  )
}

function hashJournal(journal: TransactionJournal): string {
  return sha256(JSON.stringify(journal))
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sameFileIdentity(
  left: { dev: number; ino: number; size: number },
  right: { dev: number; ino: number; size: number }
): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
}

function comparePaths(left: string, right: string): number {
  const folded = left.toLowerCase().localeCompare(right.toLowerCase())
  return folded === 0 ? left.localeCompare(right) : folded
}

function isUuid(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
}

function isErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    Reflect.get(error, 'code') === code
  )
}

async function restrictDirectoryToCurrentUser(path: string): Promise<void> {
  const systemRoot = process.env['SystemRoot']
  if (!systemRoot) throw new Error('Windows system root is unavailable for ACL setup.')
  const tool = join(systemRoot, 'System32', 'icacls.exe')
  const whoami = join(systemRoot, 'System32', 'whoami.exe')
  const output = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true
  })
  const sid = output.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('Could not resolve the current Windows user SID.')
  execFileSync(tool, [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], {
    stdio: 'ignore',
    windowsHide: true
  })
}
