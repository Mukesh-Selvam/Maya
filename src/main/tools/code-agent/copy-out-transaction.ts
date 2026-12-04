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
  rmdir,
  unlink
} from 'node:fs/promises'
import { dirname, join, relative, win32 } from 'node:path'
import { z } from 'zod'
import type { AuditPayload } from '../../store/database'
import { assertNoCaseCollisions, validateCodeAgentDiffPath } from './diff-review'
import {
  CODE_AGENT_APPROVAL_MAX_FILES,
  CODE_AGENT_BACKUP_RETENTION_DAYS,
  CodeAgentRevertStatusSchema,
  escapeCodeAgentFilename,
  type CodeAgentRevertStatus
} from '../../../shared/code-agent-diff'
import {
  assertNoReparsePointComponents,
  isWindowsPathInside,
  normalizeWindowsPath
} from './path-policy'
import type { CodeAgentCopyOutPlanEntry } from './diff-review'

const HASH_PATTERN = /^[a-f0-9]{64}$/
const JOURNAL_VERSION = 2
const BACKUP_RETENTION_MS = CODE_AGENT_BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000
const StateSchema = z.enum([
  'prepared',
  'applying',
  'applied',
  'rolled_back',
  'reverting',
  'rolling_forward',
  'reverted',
  'expired'
])
const JournalFileBaseSchema = z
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
const JournalFileSchema = JournalFileBaseSchema.extend({
  revertBackupName: z
    .string()
    .regex(/^revert-postimage-[0-9]{4}\.bin$/)
    .nullable(),
  revertDone: z.boolean()
}).strict()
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
    files: z.array(JournalFileSchema).min(1).max(CODE_AGENT_APPROVAL_MAX_FILES),
    createdDirectories: z.array(z.string().min(1).max(32_000)).max(2_000),
    revertCreatedDirectories: z.array(z.string().min(1).max(32_000)).max(2_000)
  })
  .strict()
const LegacyJournalSchema = z
  .object({
    version: z.literal(1),
    transactionId: z.string().uuid(),
    taskId: z.string().uuid(),
    sourceRoot: z.string().min(1).max(32_000),
    diffHash: z.string().regex(HASH_PATTERN),
    preimageSetHash: z.string().regex(HASH_PATTERN),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    state: z.enum(['prepared', 'applying', 'applied', 'rolled_back']),
    files: z.array(JournalFileBaseSchema).min(1).max(CODE_AGENT_APPROVAL_MAX_FILES),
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

export interface CodeAgentRevertInput {
  transactionId: string
  currentHashSetHash: string
  isCancelled: () => boolean
}

export interface CodeAgentCopyOutTransactionOptions {
  rootPath: string
  audit: (action: string, payload: AuditPayload) => void
  recycleFile: (path: string) => Promise<void>
  now?: () => Date
  retentionMs?: number
  secureDirectory?: (path: string) => Promise<void>
  faultInjector?: (
    point:
      | 'after-target-validated'
      | 'after-file-applied'
      | 'after-revert-file-applied'
      | 'after-roll-forward-file'
      | 'after-delete-recycled'
      | 'after-applying-journal-flushed',
    fileIndex: number
  ) => void
  renamePath?: (source: string, destination: string) => Promise<void>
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
  private readonly renamePath: (source: string, destination: string) => Promise<void>
  private initialized = false
  private applying = false
  private reverting = false
  private recoveryRequired = false

  constructor(private readonly options: CodeAgentCopyOutTransactionOptions) {
    this.rootPath = normalizeWindowsPath(options.rootPath)
    this.now = options.now ?? (() => new Date())
    this.retentionMs = options.retentionMs ?? BACKUP_RETENTION_MS
    this.secureDirectory = options.secureDirectory ?? restrictDirectoryToCurrentUser
    this.faultInjector = options.faultInjector
    this.renamePath = options.renamePath ?? rename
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
    if (this.applying || this.reverting) {
      throw new Error('Another Code Agent transaction is active.')
    }
    if (input.isCancelled()) throw new Error('Copy-out was cancelled before it started.')
    const files = [...input.files].sort((left, right) => comparePaths(left.path, right.path))
    if (files.length === 0 || files.length > CODE_AGENT_APPROVAL_MAX_FILES) {
      throw new Error(
        `Copy-out must contain between 1 and ${CODE_AGENT_APPROVAL_MAX_FILES} changed paths.`
      )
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
      await this.removeTransactionDirectory(directory)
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
        this.faultInjector?.('after-applying-journal-flushed', 0)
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
      if (!journalPersisted) await this.removeTransactionDirectory(directory)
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
        await this.removeTransactionDirectory(directory)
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
      } else if (journal.state === 'reverting' || journal.state === 'rolling_forward') {
        await this.rollForward(directory, this.withState(journal, 'rolling_forward'))
      }
    }
  }

  async listRevertStatuses(): Promise<CodeAgentRevertStatus[]> {
    await this.initialize()
    await this.pruneExpiredBackups()
    const statuses: CodeAgentRevertStatus[] = []
    for (const name of await readdir(this.rootPath)) {
      if (!isUuid(name)) throw new Error('The transaction folder contains an unexpected entry.')
      const directory = join(this.rootPath, name)
      const journal = await this.readJournal(directory)
      if (
        journal.state === 'applied' ||
        journal.state === 'expired' ||
        journal.state === 'reverted'
      ) {
        statuses.push(await this.createRevertStatus(directory, journal))
      }
    }
    return statuses.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async getRevertStatus(transactionId: string): Promise<CodeAgentRevertStatus> {
    await this.initialize()
    await this.pruneExpiredBackups()
    if (!isUuid(transactionId)) throw new Error('The transaction identifier is invalid.')
    const directory = join(this.rootPath, transactionId)
    const journal = await this.readJournal(directory)
    return this.createRevertStatus(directory, journal)
  }

  async revert(input: CodeAgentRevertInput): Promise<void> {
    await this.initialize()
    if (this.recoveryRequired) {
      throw new Error('An incomplete transaction requires recovery before reverting.')
    }
    if (this.applying || this.reverting) {
      throw new Error('Another Code Agent transaction is active.')
    }
    if (input.isCancelled()) throw new Error('Revert was cancelled before it started.')
    if (!isUuid(input.transactionId) || !HASH_PATTERN.test(input.currentHashSetHash)) {
      throw new Error('The revert approval parameters are invalid.')
    }
    this.reverting = true
    const directory = join(this.rootPath, input.transactionId)
    try {
      const status = await this.getRevertStatus(input.transactionId)
      if (status.state !== 'available' || !status.currentHashSetHash) {
        throw new Error('This transaction is not currently available to revert.')
      }
      if (status.currentHashSetHash !== input.currentHashSetHash) {
        throw new Error('The source files changed after the revert approval was prepared.')
      }
      const journal = await this.readJournal(directory)
      if (journal.state !== 'applied') {
        throw new Error('This transaction is no longer available to revert.')
      }

      const root = await resolveRoot(journal.sourceRoot)
      if (root.toLowerCase() !== journal.sourceRoot.toLowerCase()) {
        throw new Error('The source folder changed after copy-out.')
      }
      const preflightedFiles: JournalFile[] = []
      const revertDirectories = new Set(journal.revertCreatedDirectories)
      for (const file of journal.files) {
        await validateParentIfPresent(root, file.path)
        const current = await readVerifiedFile(root, file.path)
        if (
          (current?.sha256 ?? null) !== file.contentHash ||
          (current?.mode ?? null) !== file.mode
        ) {
          throw new Error(`The source changed immediately before revert: ${file.path}`)
        }
        if (file.expectedPreimageHash !== null) {
          if (!file.backupName) throw new Error('A required preimage backup is missing.')
          const preimage = await readVerifiedAbsolute(
            join(directory, file.backupName),
            this.rootPath
          )
          if (!preimage || preimage.sha256 !== file.expectedPreimageHash) {
            throw new Error('A preimage backup failed revert hash verification.')
          }
        }
        if (file.expectedPreimageHash !== null) {
          const destination = validateCodeAgentDiffPath(root, file.path)
          for (const missing of await findMissingDirectories(root, dirname(destination))) {
            revertDirectories.add(missing)
          }
        }
        preflightedFiles.push(file)
      }
      if (input.isCancelled()) throw new Error('Revert was cancelled before the first file.')

      let prepared = {
        ...journal,
        files: journal.files.map((file, index) => ({
          ...file,
          revertBackupName:
            file.contentHash === null
              ? null
              : `revert-postimage-${String(index).padStart(4, '0')}.bin`,
          revertDone: false
        })),
        revertCreatedDirectories: [...revertDirectories].sort(comparePaths),
        updatedAt: this.now().toISOString()
      }
      for (const file of preflightedFiles) {
        if (file.contentHash === null) continue
        const updated = prepared.files.find((entry) => entry.path === file.path)
        if (!updated?.revertBackupName) {
          throw new Error('A postimage backup could not be prepared.')
        }
        await validateParentIfPresent(root, file.path)
        const current = await readVerifiedFile(root, file.path)
        if (current?.sha256 !== file.contentHash || current.mode !== file.mode) {
          throw new Error(`The source changed while preparing revert backups: ${file.path}`)
        }
        await writeOrVerifyBackup(
          join(directory, updated.revertBackupName),
          current.bytes,
          file.contentHash,
          this.rootPath
        )
      }
      await this.writeJournal(directory, prepared)
      prepared = this.withState(prepared, 'reverting')
      this.recoveryRequired = true
      await this.writeJournal(directory, prepared)
      this.auditState('revert_started', prepared)

      try {
        prepared = await this.applyRevertFiles(directory, prepared, input.isCancelled)
        const reverted = this.withState(prepared, 'reverted')
        await this.writeJournal(directory, reverted)
        this.auditState('reverted', reverted)
        this.recoveryRequired = false
      } catch (error) {
        if (error instanceof SimulatedCodeAgentCrash) throw error
        const rollingForward = this.withState(prepared, 'rolling_forward')
        await this.writeJournal(directory, rollingForward)
        this.auditState('revert_rolling_forward', rollingForward)
        try {
          await this.rollForward(directory, rollingForward)
        } catch (recoveryError) {
          this.recoveryRequired = true
          throw new Error('Revert failed and roll-forward recovery is required.', {
            cause: recoveryError
          })
        }
        this.recoveryRequired = false
        this.auditState('revert_failed', rollingForward)
        throw error
      }
    } finally {
      this.reverting = false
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
      if (journal.state === 'applied' && Date.parse(journal.createdAt) < cutoff) {
        const expired = this.withState(journal, 'expired')
        await this.writeJournal(directory, expired)
        this.auditState('backup_expired', expired)
        await this.removeBackups(directory, expired)
        deleted += 1
      } else if (journal.state === 'reverted' && Date.parse(journal.createdAt) < cutoff) {
        if (await this.removeBackups(directory, journal)) deleted += 1
      } else if (journal.state === 'rolled_back' && Date.parse(journal.updatedAt) < cutoff) {
        this.auditState('backup_deleted', journal)
        await this.removeTransactionDirectory(directory)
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
        applied: false,
        revertBackupName: null,
        revertDone: false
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
      createdDirectories: [...directories].sort(comparePaths),
      revertCreatedDirectories: []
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
          try {
            await this.options.recycleFile(destination)
          } catch (error) {
            throw new Error(
              `Could not move the approved deletion to the Recycle Bin: ${file.path}`,
              { cause: error }
            )
          }
          this.faultInjector?.('after-delete-recycled', index + 1)
          if (await readVerifiedFile(journal.sourceRoot, file.path)) {
            throw new Error(
              `The approved deletion remains in place after Recycle Bin handling: ${file.path}`
            )
          }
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
        await renameWithFriendlyLockError(
          tempPath,
          destination,
          'Could not apply the reviewed file.',
          this.renamePath
        )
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
        await restoreFile(root, file.path, backup, file.expectedPreimageMode, this.renamePath)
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

  private async createRevertStatus(
    directory: string,
    journal: TransactionJournal
  ): Promise<CodeAgentRevertStatus> {
    if (journal.state === 'reverted') {
      return CodeAgentRevertStatusSchema.parse({
        transactionId: journal.transactionId,
        taskId: journal.taskId,
        createdAt: journal.createdAt,
        state: 'reverted',
        currentHashSetHash: null,
        files: journal.files.map((file) => ({
          path: escapeCodeAgentFilename(file.path),
          action: file.expectedPreimageHash === null ? 'move-to-recycle-bin' : 'restore-preimage',
          expectedPostimageHash: file.contentHash,
          currentHash: null,
          currentMode: null,
          state: 'reverted'
        }))
      })
    }

    let expired = journal.state === 'expired'
    if (journal.state === 'applied') {
      expired ||= this.now().getTime() - Date.parse(journal.createdAt) >= this.retentionMs
      if (!expired) expired = !(await this.preimageBackupsAvailable(directory, journal))
    }
    if (expired) {
      return CodeAgentRevertStatusSchema.parse({
        transactionId: journal.transactionId,
        taskId: journal.taskId,
        createdAt: journal.createdAt,
        state: 'expired',
        currentHashSetHash: null,
        files: journal.files.map((file) => ({
          path: escapeCodeAgentFilename(file.path),
          action: file.expectedPreimageHash === null ? 'move-to-recycle-bin' : 'restore-preimage',
          expectedPostimageHash: file.contentHash,
          currentHash: null,
          currentMode: null,
          state: 'expired'
        }))
      })
    }
    if (journal.state !== 'applied') {
      throw new Error('The transaction is not available for revert.')
    }

    const root = await resolveRoot(journal.sourceRoot)
    if (root.toLowerCase() !== journal.sourceRoot.toLowerCase()) {
      throw new Error('The source folder changed after copy-out.')
    }
    const files: CodeAgentRevertStatus['files'] = []
    const hashEntries: Array<{
      path: string
      expectedPostimageHash: string | null
      currentHash: string | null
      currentMode: number | null
    }> = []
    let hasConflict = false
    for (const file of journal.files) {
      await validateParentIfPresent(root, file.path)
      const current = await readVerifiedFile(root, file.path)
      const matchesPostimage =
        (current?.sha256 ?? null) === file.contentHash && (current?.mode ?? null) === file.mode
      if (!matchesPostimage) hasConflict = true
      files.push({
        path: escapeCodeAgentFilename(file.path),
        action: file.expectedPreimageHash === null ? 'move-to-recycle-bin' : 'restore-preimage',
        expectedPostimageHash: file.contentHash,
        currentHash: current?.sha256 ?? null,
        currentMode: current?.mode ?? null,
        state: matchesPostimage ? 'available' : 'conflict'
      })
      hashEntries.push({
        path: file.path,
        expectedPostimageHash: file.contentHash,
        currentHash: current?.sha256 ?? null,
        currentMode: current?.mode ?? null
      })
    }
    const currentHashSetHash = hashCurrentSet(journal.transactionId, hashEntries)
    return CodeAgentRevertStatusSchema.parse({
      transactionId: journal.transactionId,
      taskId: journal.taskId,
      createdAt: journal.createdAt,
      state: hasConflict ? 'conflict' : 'available',
      currentHashSetHash,
      files
    })
  }

  private async preimageBackupsAvailable(
    directory: string,
    journal: TransactionJournal
  ): Promise<boolean> {
    for (const file of journal.files) {
      if (file.expectedPreimageHash === null) continue
      if (!file.backupName) return false
      const backup = await readVerifiedAbsolute(join(directory, file.backupName), this.rootPath)
      if (!backup) return false
      if (backup.sha256 !== file.expectedPreimageHash) {
        throw new Error('A preimage backup failed revert hash verification.')
      }
    }
    return true
  }

  private async applyRevertFiles(
    directory: string,
    initialJournal: TransactionJournal,
    isCancelled: () => boolean
  ): Promise<TransactionJournal> {
    let journal = initialJournal
    const root = await resolveRoot(journal.sourceRoot)
    for (let index = 0; index < journal.files.length; index += 1) {
      if (isCancelled()) throw new Error('Revert was cancelled; restoring the applied state.')
      const file = journal.files[index]!
      await validateRootAndCreateParents(root, file.path, [
        ...journal.createdDirectories,
        ...journal.revertCreatedDirectories
      ])
      const current = await readVerifiedFile(root, file.path)
      if ((current?.sha256 ?? null) !== file.contentHash || (current?.mode ?? null) !== file.mode) {
        throw new Error(`The approved post-copy file changed before revert: ${file.path}`)
      }
      if (file.expectedPreimageHash === null) {
        if (!current) throw new Error(`The new file is already missing: ${file.path}`)
        await validateRootAndCreateParents(root, file.path, [
          ...journal.createdDirectories,
          ...journal.revertCreatedDirectories
        ])
        const immediatelyBeforeRecycle = await readVerifiedFile(root, file.path)
        if (
          !immediatelyBeforeRecycle ||
          immediatelyBeforeRecycle.sha256 !== file.contentHash ||
          immediatelyBeforeRecycle.mode !== file.mode
        ) {
          throw new Error(`The new file changed immediately before recycling: ${file.path}`)
        }
        const destination = validateCodeAgentDiffPath(root, file.path)
        if (isCancelled()) throw new Error('Revert was cancelled; restoring the applied state.')
        await this.options.recycleFile(destination)
        const recycled = await readVerifiedFile(root, file.path)
        if (recycled !== null) {
          throw new Error(`The new file could not be moved to the Recycle Bin: ${file.path}`)
        }
      } else {
        if (!file.backupName) throw new Error('A required preimage backup is missing.')
        const backup = await readVerifiedAbsolute(join(directory, file.backupName), this.rootPath)
        if (!backup || backup.sha256 !== file.expectedPreimageHash) {
          throw new Error('A preimage backup failed revert hash verification.')
        }
        await replaceVerifiedFile(
          root,
          file.path,
          backup.bytes,
          file.expectedPreimageHash,
          file.expectedPreimageMode,
          file.contentHash,
          file.mode,
          [...journal.createdDirectories, ...journal.revertCreatedDirectories],
          this.renamePath
        )
      }
      const revertedFile = await readVerifiedFile(root, file.path)
      if (
        (revertedFile?.sha256 ?? null) !== file.expectedPreimageHash ||
        (revertedFile?.mode ?? null) !== file.expectedPreimageMode
      ) {
        throw new Error(`The preimage could not be verified after revert: ${file.path}`)
      }
      journal = {
        ...journal,
        files: journal.files.map((entry, entryIndex) =>
          entryIndex === index ? { ...entry, revertDone: true } : entry
        ),
        updatedAt: this.now().toISOString()
      }
      await this.writeJournal(directory, journal)
      this.faultInjector?.('after-revert-file-applied', index + 1)
    }
    if (isCancelled()) throw new Error('Revert was cancelled; restoring the applied state.')
    return journal
  }

  private async rollForward(directory: string, initialJournal: TransactionJournal): Promise<void> {
    const journal =
      initialJournal.state === 'rolling_forward'
        ? initialJournal
        : this.withState(initialJournal, 'rolling_forward')
    await this.writeJournal(directory, journal)
    const root = await resolveRoot(journal.sourceRoot)
    if (root.toLowerCase() !== journal.sourceRoot.toLowerCase()) {
      throw new Error('The source folder changed during revert recovery.')
    }
    for (const file of journal.files) {
      await validateParentIfPresent(root, file.path)
      const current = await readVerifiedFile(root, file.path)
      const isPostimage =
        (current?.sha256 ?? null) === file.contentHash && (current?.mode ?? null) === file.mode
      const isPreimage =
        (current?.sha256 ?? null) === file.expectedPreimageHash &&
        (current?.mode ?? null) === file.expectedPreimageMode
      if (!isPostimage && !isPreimage) {
        throw new Error(`Recovery found externally changed content at ${file.path}.`)
      }
      if (file.contentHash !== null) {
        if (!file.revertBackupName) throw new Error('A required postimage backup is missing.')
        const backup = await readVerifiedAbsolute(
          join(directory, file.revertBackupName),
          this.rootPath
        )
        if (!backup || backup.sha256 !== file.contentHash) {
          throw new Error('A postimage backup failed roll-forward hash verification.')
        }
      }
    }
    for (let index = 0; index < journal.files.length; index += 1) {
      const file = journal.files[index]!
      await validateParentIfPresent(root, file.path)
      const current = await readVerifiedFile(root, file.path)
      const isPostimage =
        (current?.sha256 ?? null) === file.contentHash && (current?.mode ?? null) === file.mode
      if (isPostimage) continue
      const isPreimage =
        (current?.sha256 ?? null) === file.expectedPreimageHash &&
        (current?.mode ?? null) === file.expectedPreimageMode
      if (!isPreimage) {
        throw new Error(`Recovery found externally changed content at ${file.path}.`)
      }
      if (file.contentHash === null) {
        if (current) {
          if (current.sha256 !== file.expectedPreimageHash) {
            throw new Error(`Recovery found unexpected content at ${file.path}.`)
          }
          await this.options.recycleFile(validateCodeAgentDiffPath(root, file.path))
          if ((await readVerifiedFile(root, file.path)) !== null) {
            throw new Error(`Recovery could not restore the deleted post-copy state: ${file.path}`)
          }
        }
      } else {
        if (!file.revertBackupName) throw new Error('A required postimage backup is missing.')
        const backup = await readVerifiedAbsolute(
          join(directory, file.revertBackupName),
          this.rootPath
        )
        if (!backup || backup.sha256 !== file.contentHash) {
          throw new Error('A postimage backup failed roll-forward hash verification.')
        }
        await replaceVerifiedFile(
          root,
          file.path,
          backup.bytes,
          file.contentHash,
          file.mode,
          file.expectedPreimageHash,
          file.expectedPreimageMode,
          [...journal.createdDirectories, ...journal.revertCreatedDirectories],
          this.renamePath
        )
      }
      this.faultInjector?.('after-roll-forward-file', index + 1)
    }
    await this.removeRevertCreatedDirectories(root, journal.revertCreatedDirectories)
    const applied = {
      ...this.withState(journal, 'applied'),
      files: journal.files.map((file) => ({ ...file, revertDone: false }))
    }
    await this.writeJournal(directory, applied)
    this.auditState('revert_recovered', applied)
  }

  private async removeRevertCreatedDirectories(
    root: string,
    directories: readonly string[]
  ): Promise<void> {
    for (const createdDirectory of [...directories].sort(
      (left, right) => right.length - left.length
    )) {
      try {
        const relativeDirectory = relative(root, createdDirectory).replaceAll('\\', '/')
        validateCodeAgentDiffPath(root, relativeDirectory)
        const metadata = await lstat(createdDirectory)
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
          throw new Error('Recovery found an unsafe revert-created directory.')
        }
        await rmdir(createdDirectory)
      } catch (error) {
        if (!isErrorCode(error, 'ENOENT') && !isErrorCode(error, 'ENOTEMPTY')) throw error
      }
    }
  }

  private async removeBackups(directory: string, journal: TransactionJournal): Promise<boolean> {
    const backupNames = new Set(
      journal.files.flatMap((file) =>
        [file.backupName, file.revertBackupName].filter((name): name is string => name !== null)
      )
    )
    let removed = false
    for (const name of backupNames) {
      const path = join(directory, name)
      const backup = await readVerifiedAbsolute(path, this.rootPath)
      if (backup) {
        await rm(path)
        removed = true
      }
    }
    return removed
  }

  private async removeTransactionDirectory(directory: string): Promise<void> {
    await removeTransactionDirectorySafely(this.rootPath, directory)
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
    const raw: unknown = JSON.parse(await readFile(journalPath, 'utf8'))
    const legacy = LegacyJournalSchema.safeParse(raw)
    if (legacy.success) {
      return JournalSchema.parse({
        ...legacy.data,
        version: JOURNAL_VERSION,
        files: legacy.data.files.map((file) => ({
          ...file,
          revertBackupName: null,
          revertDone: false
        })),
        revertCreatedDirectories: []
      })
    }
    return JournalSchema.parse(raw)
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
  mode: number | null,
  renameOperation: (source: string, destination: string) => Promise<void>
): Promise<void> {
  const destination = validateCodeAgentDiffPath(root, relativePath)
  await mkdir(dirname(destination), { recursive: true })
  const tempPath = join(dirname(destination), `.orbit-restore-${randomUUID()}.tmp`)
  await writeDurableFile(tempPath, bytes, mode ?? undefined)
  if (sha256(await readFile(tempPath)) !== sha256(bytes)) {
    throw new Error('A restored preimage failed hash verification.')
  }
  await validateParentIfPresent(root, relativePath)
  await renameWithFriendlyLockError(
    tempPath,
    destination,
    'Could not restore the transaction preimage.',
    renameOperation
  )
}

async function replaceVerifiedFile(
  root: string,
  relativePath: string,
  bytes: Buffer,
  expectedTargetHash: string,
  expectedTargetMode: number | null,
  expectedCurrentHash: string | null,
  expectedCurrentMode: number | null,
  plannedCreatedDirectories: readonly string[],
  renameOperation: (source: string, destination: string) => Promise<void>
): Promise<void> {
  if (expectedTargetMode === null || sha256(bytes) !== expectedTargetHash) {
    throw new Error('A replacement payload failed its approved hash or mode check.')
  }
  await validateRootAndCreateParents(root, relativePath, plannedCreatedDirectories)
  const destination = validateCodeAgentDiffPath(root, relativePath)
  const before = await readVerifiedFile(root, relativePath)
  if (
    (before?.sha256 ?? null) !== expectedCurrentHash ||
    (before?.mode ?? null) !== expectedCurrentMode
  ) {
    throw new Error(`The destination changed immediately before replacement: ${relativePath}`)
  }
  const tempName = `.orbit-revert-${randomUUID()}.tmp`
  const tempPath = join(dirname(destination), tempName)
  let renamed = false
  try {
    await writeDurableFile(tempPath, bytes, expectedTargetMode)
    const staged = await readVerifiedAbsolute(tempPath, root)
    if (!staged || staged.sha256 !== expectedTargetHash || staged.mode !== expectedTargetMode) {
      throw new Error(`A replacement file failed staged verification: ${relativePath}`)
    }
    await validateRootAndCreateParents(root, relativePath, plannedCreatedDirectories)
    const immediatelyBeforeRename = await readVerifiedFile(root, relativePath)
    if (
      (immediatelyBeforeRename?.sha256 ?? null) !== expectedCurrentHash ||
      (immediatelyBeforeRename?.mode ?? null) !== expectedCurrentMode
    ) {
      throw new Error(`The destination changed immediately before replacement: ${relativePath}`)
    }
    await renameWithFriendlyLockError(
      tempPath,
      destination,
      'Could not restore the approved file state.',
      renameOperation
    )
    renamed = true
    const written = await readVerifiedFile(root, relativePath)
    if (written?.sha256 !== expectedTargetHash || written.mode !== expectedTargetMode) {
      throw new Error(`The replacement file failed verification: ${relativePath}`)
    }
  } finally {
    if (!renamed) await removeVerifiedTemp(root, relativePath, tempName)
  }
}

async function renameWithFriendlyLockError(
  source: string,
  destination: string,
  operation: string,
  renameOperation: (source: string, destination: string) => Promise<void>
): Promise<void> {
  try {
    await renameOperation(source, destination)
  } catch (error) {
    if (isErrorCode(error, 'EPERM') || isErrorCode(error, 'EBUSY')) {
      throw new Error(
        `${operation} The file may be open in an editor or locked by antivirus; close it and retry.`,
        { cause: error }
      )
    }
    throw error
  }
}

async function writeOrVerifyBackup(
  path: string,
  bytes: Buffer,
  expectedHash: string,
  root: string
): Promise<void> {
  const existing = await readVerifiedAbsolute(path, root)
  if (existing) {
    if (existing.sha256 !== expectedHash) {
      throw new Error('An existing postimage backup does not match the approved content.')
    }
    return
  }
  if (sha256(bytes) !== expectedHash) {
    throw new Error('A postimage failed hash verification before backup.')
  }
  await writeDurableFile(path, bytes)
  const written = await readVerifiedAbsolute(path, root)
  if (!written || written.sha256 !== expectedHash) {
    throw new Error('A postimage backup failed hash verification.')
  }
}

async function resolveRoot(path: string): Promise<string> {
  const normalized = await assertNoReparsePointComponents(path)
  return normalizeWindowsPath(await realpath(normalized))
}

async function removeTransactionDirectorySafely(root: string, directory: string): Promise<void> {
  const normalizedRoot = normalizeWindowsPath(root)
  const normalizedDirectory = normalizeWindowsPath(directory)
  await assertNoReparsePointComponents(normalizedRoot)
  const resolvedRoot = normalizeWindowsPath(await realpath(normalizedRoot))
  if (
    resolvedRoot.toLowerCase() !== normalizedRoot.toLowerCase() ||
    win32.dirname(normalizedDirectory).toLowerCase() !== normalizedRoot.toLowerCase() ||
    normalizedDirectory.toLowerCase() === normalizedRoot.toLowerCase() ||
    !isWindowsPathInside(normalizedRoot, normalizedDirectory)
  ) {
    throw new Error('Refusing to remove a directory outside the ORBIT transaction root.')
  }
  await assertSafeJournalRemovalPath(
    normalizedRoot,
    normalizedDirectory,
    normalizedDirectory,
    'directory'
  )

  const entries: Array<{ path: string; kind: 'directory' | 'file' }> = []
  await collectSafeJournalEntries(normalizedRoot, normalizedDirectory, entries)
  for (const entry of entries) {
    await assertSafeJournalRemovalPath(normalizedRoot, normalizedDirectory, entry.path, entry.kind)
    if (entry.kind === 'directory') await rmdir(entry.path)
    else await unlink(entry.path)
  }
  await assertSafeJournalRemovalPath(
    normalizedRoot,
    normalizedDirectory,
    normalizedDirectory,
    'directory'
  )
  await rmdir(normalizedDirectory)
}

async function collectSafeJournalEntries(
  root: string,
  directory: string,
  entries: Array<{ path: string; kind: 'directory' | 'file' }>
): Promise<void> {
  for (const name of await readdir(directory)) {
    const path = join(directory, name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) {
      throw new Error(
        'Refusing to recursively remove a transaction folder containing a reparse point.'
      )
    }
    const actual = normalizeWindowsPath(await realpath(path))
    if (
      !isWindowsPathInside(root, actual) ||
      actual.toLowerCase() !== normalizeWindowsPath(path).toLowerCase()
    ) {
      throw new Error('A transaction cleanup path escaped the ORBIT journal root.')
    }
    if (metadata.isDirectory()) {
      await collectSafeJournalEntries(root, path, entries)
      entries.push({ path, kind: 'directory' })
    } else if (metadata.isFile() && metadata.nlink === 1) {
      entries.push({ path, kind: 'file' })
    } else {
      throw new Error('Refusing to remove an unexpected transaction-journal entry.')
    }
  }
}

async function assertSafeJournalRemovalPath(
  managedRoot: string,
  transactionDirectory: string,
  path: string,
  expectedKind: 'directory' | 'file'
): Promise<void> {
  const normalizedRoot = normalizeWindowsPath(managedRoot)
  const normalizedTransactionDirectory = normalizeWindowsPath(transactionDirectory)
  const normalizedPath = normalizeWindowsPath(path)
  if (
    normalizedPath.toLowerCase() === normalizedRoot.toLowerCase() ||
    !isWindowsPathInside(normalizedRoot, normalizedPath) ||
    (normalizedPath.toLowerCase() !== normalizedTransactionDirectory.toLowerCase() &&
      !isWindowsPathInside(normalizedTransactionDirectory, normalizedPath))
  ) {
    throw new Error('Refusing to remove a path outside the ORBIT transaction root.')
  }
  const checked = await assertNoReparsePointComponents(normalizedPath)
  const metadata = await lstat(checked)
  if (
    metadata.isSymbolicLink() ||
    (expectedKind === 'directory' ? !metadata.isDirectory() : !metadata.isFile())
  ) {
    throw new Error('A transaction cleanup path changed type or became a reparse point.')
  }
  const actual = normalizeWindowsPath(await realpath(checked))
  if (
    !isWindowsPathInside(normalizedRoot, actual) ||
    (actual.toLowerCase() !== normalizedTransactionDirectory.toLowerCase() &&
      !isWindowsPathInside(normalizedTransactionDirectory, actual)) ||
    actual.toLowerCase() !== checked.toLowerCase()
  ) {
    throw new Error('A transaction cleanup path escaped the ORBIT journal root.')
  }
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

function hashCurrentSet(
  transactionId: string,
  files: readonly {
    path: string
    expectedPostimageHash: string | null
    currentHash: string | null
    currentMode: number | null
  }[]
): string {
  return sha256(
    JSON.stringify({
      transactionId,
      files: [...files]
        .sort((left, right) => comparePaths(left.path, right.path))
        .map(({ path, expectedPostimageHash, currentHash, currentMode }) => ({
          path,
          expectedPostimageHash,
          currentHash,
          currentMode
        }))
    })
  )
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
  if (!systemRoot || !win32.isAbsolute(systemRoot)) {
    throw new Error('An absolute Windows system root is unavailable for ACL setup.')
  }
  const systemDirectory = win32.join(systemRoot, 'System32')
  const tool = win32.join(systemDirectory, 'icacls.exe')
  const whoami = win32.join(systemDirectory, 'whoami.exe')
  const output = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    cwd: systemDirectory,
    windowsHide: true
  })
  const sid = output.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('Could not resolve the current Windows user SID.')
  execFileSync(tool, [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], {
    cwd: systemDirectory,
    stdio: 'ignore',
    windowsHide: true
  })
}
