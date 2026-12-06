import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { basename } from 'node:path'
import { z } from 'zod'
import {
  CODE_AGENT_LIMITS,
  CODE_AGENT_NETWORK_STATUS,
  CodeAgentCliSchema,
  CodeAgentFakeModeSchema,
  CodeAgentStartInputSchema,
  CodeAgentStateSchema,
  CodeAgentTaskSchema,
  type CodeAgentOutputBatch,
  type CodeAgentStartInput,
  type CodeAgentState,
  type CodeAgentSummary,
  type CodeAgentTask
} from '../../../shared/code-agent'
import {
  CodeAgentDiffApprovalParamsSchema,
  CodeAgentRevertApprovalParamsSchema,
  CodeAgentRevertRequestSchema,
  type CodeAgentDiffReview,
  type CodeAgentRevertStatus
} from '../../../shared/code-agent-diff'
import { formatApplyApprovalDetails, formatRevertApprovalDetails } from './approval-details'
import { redactCodeAgentSecrets, TerminalOutputSanitizer } from '../../../shared/code-agent-output'
import { ContentQuarantine } from '../../brain/content-quarantine'
import { ApprovalCoordinator } from '../../policy/approval-coordinator'
import { KillSwitch } from '../../policy/kill-switch'
import { PolicyEngine } from '../../policy/policy-engine'
import type { LocalStore } from '../../store/database'
import { buildCodeCliInvocation, type CodeCliAdapter, type DetectedCodeCli } from './cli-adapter'
import { DEFAULT_CODE_CLI_ADAPTERS, detectInstalledCodeClis } from './cli-detection'
import {
  createDetectedDevFakeCli,
  DEV_FAKE_CLI_ADAPTER,
  type DevFakeCliConfiguration
} from './dev-fake-cli'
import type { CodeAgentProcessEvent, CodeAgentProcessRunner } from './process-runner'
import { CodeAgentWorkspaceManager } from './workspace-manager'
import {
  createCodeAgentCopyOutPlan,
  createCodeAgentDiffReview,
  type CodeAgentDiffSnapshot
} from './diff-review'
import { CodeAgentCopyOutTransactions } from './copy-out-transaction'

const MAX_SAFE_LINE_CHARACTERS = 16_384
const MAX_RETAINED_OUTPUT_BYTES = 512 * 1024
const MAX_OUTPUT_BATCH_BYTES = 16 * 1024
const OUTPUT_THROTTLE_MS = 50

export const CodeAgentApprovalParamsSchema = CodeAgentTaskSchema.pick({
  id: true,
  adapterId: true,
  cliName: true,
  executablePath: true,
  workspacePath: true,
  timeoutMs: true,
  maxOutputBytes: true,
  maxMemoryBytes: true
})
  .extend({
    arguments: z.array(z.string().max(32_000)).max(64),
    message: z.string().min(1).max(32_000),
    networkStatus: z.string().min(1).max(128),
    sourcePath: z.string().min(1).max(32_000)
  })
  .strict()

interface OutputStreamState {
  decoder: StringDecoder
  terminal: TerminalOutputSanitizer
  line: string
  discardingLine: boolean
  inPrivateKey: boolean
}

export async function summarizeUntrustedCodeAgentOutput(
  quarantine: Pick<ContentQuarantine, 'summarize'>,
  output: string
): Promise<CodeAgentSummary> {
  const safeOutput = redactCodeAgentSecrets(new TerminalOutputSanitizer().push(output))
  const quarantined = await quarantine.summarize('tool_output', safeOutput)
  return {
    label: 'AI summary of untrusted output',
    summary: quarantined.summary,
    truncated: quarantined.truncated
  }
}

export class RedactingCodeAgentOutputStream {
  private readonly state = createStreamState()

  push(data: Buffer): string {
    return processOutputChunk(this.state, data)
  }

  finish(): string {
    return finishOutputStream(this.state)
  }
}

interface TaskOutputState {
  streams: Record<'stdout' | 'stderr', RedactingCodeAgentOutputStream>
  retained: string
  pending: Array<Pick<CodeAgentOutputBatch, 'stream' | 'text'>>
  pendingBytes: number
  timer?: ReturnType<typeof setTimeout>
}

export interface CodeAgentTaskServiceOptions {
  runner: Pick<CodeAgentProcessRunner, 'run' | 'cancel'>
  workspaceManager: CodeAgentWorkspaceManager
  store: LocalStore
  copyOutTransactions: CodeAgentCopyOutTransactions
  policyEngine: PolicyEngine
  approvals: ApprovalCoordinator
  killSwitch: KillSwitch
  onTaskChanged: (task: CodeAgentTask) => void
  onOutput: (batch: CodeAgentOutputBatch) => void
  getQuarantine: () => ContentQuarantine
  adapters?: readonly CodeCliAdapter[]
  detectClis?: () => Promise<DetectedCodeCli[]>
  devFakeCli?: DevFakeCliConfiguration
  now?: () => Date
  reportError?: (error: unknown) => void
}

export class CodeAgentTaskService {
  private readonly tasks = new Map<string, CodeAgentTask>()
  private readonly outputs = new Map<string, TaskOutputState>()
  private readonly diffSnapshots = new Map<string, CodeAgentDiffSnapshot>()
  private readonly diffReviews = new Map<
    string,
    {
      snapshot: CodeAgentDiffSnapshot
      review: CodeAgentDiffReview
      viewedPages: Set<number>
      approvalAttempted: boolean
      cancelled: boolean
    }
  >()
  private diffApprovalInFlight = false
  private readonly revertAttempts = new Map<string, { cancelled: boolean }>()
  private readonly taskOperations = new Map<string, Promise<void>>()
  private readonly pendingOperations = new Set<Promise<unknown>>()
  private disposePromise: Promise<void> | undefined
  private disposing = false
  private readonly adapters: readonly CodeCliAdapter[]
  private readonly now: () => Date
  private readonly detectClis: () => Promise<DetectedCodeCli[]>
  private readonly unsubscribeKillSwitch: () => void

  constructor(private readonly options: CodeAgentTaskServiceOptions) {
    this.adapters = options.adapters ?? DEFAULT_CODE_CLI_ADAPTERS
    this.now = options.now ?? (() => new Date())
    this.detectClis = options.detectClis ?? (() => detectInstalledCodeClis(this.adapters))
    this.unsubscribeKillSwitch = options.killSwitch.subscribe((enabled) => {
      if (enabled) void this.cancelAllForKillSwitch()
    })
  }

  async initialize(): Promise<void> {
    await this.options.copyOutTransactions.initialize()
    await this.options.workspaceManager.initialize()
    for (const previous of this.options.store.listCodeAgentTasks()) {
      if (
        previous.status === 'queued' ||
        previous.status === 'running' ||
        previous.status === 'cancelling'
      ) {
        this.saveTask({
          ...previous,
          status: 'failed',
          endedAt: this.now().toISOString(),
          exitCode: null
        })
      } else {
        this.tasks.set(previous.id, previous)
      }
    }
  }

  async getState(): Promise<CodeAgentState> {
    const detected = await this.detectClis()
    const clis = detected.map((cli) =>
      CodeAgentCliSchema.parse({
        adapterId: cli.adapterId,
        displayName: cli.displayName,
        executablePath: cli.executablePath,
        version: cli.version,
        networkMode: cli.networkMode,
        launchable: cli.launchable
      })
    )
    return CodeAgentStateSchema.parse({
      clis,
      tasks: [...this.tasks.values()].sort((left, right) =>
        right.startedAt.localeCompare(left.startedAt)
      ),
      killSwitchEnabled: this.options.killSwitch.isEnabled,
      devFakeCliAvailable: this.options.devFakeCli !== undefined
    })
  }

  async start(input: CodeAgentStartInput): Promise<CodeAgentTask> {
    this.assertNotDisposing()
    const request = CodeAgentStartInputSchema.parse(input)
    if (this.options.killSwitch.isEnabled) {
      throw new Error('Code Agent tasks are blocked by the kill switch.')
    }

    const detected = await this.detectClis()
    const adapter = this.adapters.find((candidate) => candidate.id === request.adapterId)
    const cli = detected.find((candidate) => candidate.adapterId === request.adapterId)
    if (!adapter || !cli || !cli.launchable) {
      throw new Error('The selected coding CLI is not installed or launchable.')
    }
    if (adapter.networkMode !== 'offline-capable' || cli.networkMode !== 'offline-capable') {
      throw new Error('Only offline-capable coding CLIs are available in this phase.')
    }

    return this.startWithCli(request, adapter, cli)
  }

  async runFake(mode: unknown): Promise<CodeAgentTask> {
    this.assertNotDisposing()
    const validatedMode = CodeAgentFakeModeSchema.parse(mode)
    const devFakeCli = this.options.devFakeCli
    if (!devFakeCli) {
      throw new Error('The developer fake CLI is available only through npm run dev.')
    }

    return this.startWithCli(
      CodeAgentStartInputSchema.parse({
        adapterId: DEV_FAKE_CLI_ADAPTER.id,
        sourcePath: devFakeCli.sourcePath,
        message: validatedMode,
        saveRedactedOutput: false
      }),
      DEV_FAKE_CLI_ADAPTER,
      createDetectedDevFakeCli(devFakeCli.executablePath)
    )
  }

  async deleteSavedOutput(taskId: string): Promise<void> {
    const task = this.requireTask(taskId)
    if (isActiveStatus(task.status)) {
      throw new Error('Saved output cannot be deleted while the task is active.')
    }
    this.options.store.deleteCodeAgentSavedOutput(taskId)
    const output = this.outputs.get(taskId)
    if (output?.timer) clearTimeout(output.timer)
    if (output) {
      output.retained = ''
      output.pending = []
      output.pendingBytes = 0
      output.timer = undefined
    }
    this.saveTask({ ...task, saveRedactedOutput: false })
  }

  clearHistory(): void {
    if ([...this.tasks.values()].some((task) => isActiveStatus(task.status))) {
      throw new Error('Task history cannot be cleared while a task is active.')
    }
    for (const output of this.outputs.values()) {
      if (output.timer) clearTimeout(output.timer)
    }
    this.options.store.clearCodeAgentTaskHistory()
    this.tasks.clear()
    this.outputs.clear()
    this.diffSnapshots.clear()
    this.diffReviews.clear()
  }

  private startWithCli(
    request: CodeAgentStartInput,
    adapter: CodeCliAdapter,
    cli: DetectedCodeCli
  ): CodeAgentTask {
    if (this.options.killSwitch.isEnabled) {
      throw new Error('Code Agent tasks are blocked by the kill switch.')
    }
    if (!cli.launchable) {
      throw new Error('The selected coding CLI is not installed or launchable.')
    }
    if (adapter.networkMode !== 'offline-capable' || cli.networkMode !== 'offline-capable') {
      throw new Error('Only offline-capable coding CLIs are available in this phase.')
    }

    const id = randomUUID()
    const invocation = buildCodeCliInvocation(adapter, cli, request.message)
    const workspacePath = this.options.workspaceManager.workspacePathFor(id)
    const task = CodeAgentTaskSchema.parse({
      id,
      adapterId: cli.adapterId,
      cliName: cli.displayName,
      workspaceName: basename(workspacePath),
      workspacePath,
      executablePath: cli.executablePath,
      status: 'queued',
      startedAt: this.now().toISOString(),
      endedAt: null,
      exitCode: null,
      timeoutMs: CODE_AGENT_LIMITS.timeoutMs,
      maxOutputBytes: CODE_AGENT_LIMITS.maxOutputBytes,
      maxMemoryBytes: CODE_AGENT_LIMITS.maxMemoryBytes,
      isolationVerified: false,
      outputTruncated: false,
      saveRedactedOutput: request.saveRedactedOutput
    })
    this.tasks.set(id, task)
    this.outputs.set(id, createOutputState())
    this.saveTask(task)

    const parameters = CodeAgentApprovalParamsSchema.parse({
      id,
      adapterId: cli.adapterId,
      cliName: cli.displayName,
      executablePath: cli.executablePath,
      workspacePath: task.workspacePath,
      timeoutMs: CODE_AGENT_LIMITS.timeoutMs,
      maxOutputBytes: CODE_AGENT_LIMITS.maxOutputBytes,
      maxMemoryBytes: CODE_AGENT_LIMITS.maxMemoryBytes,
      arguments: invocation.args,
      message: request.message,
      networkStatus: CODE_AGENT_NETWORK_STATUS,
      sourcePath: request.sourcePath
    })
    const approvalDetails = makeApprovalDetails({
      cli: cli.displayName,
      verifiedExecutablePath: cli.executablePath,
      exactArgumentList: invocation.args,
      sourceFolder: request.sourcePath,
      workspace: workspacePath,
      limits: {
        timeoutMs: task.timeoutMs,
        outputBytesPerStream: task.maxOutputBytes,
        memoryBytes: task.maxMemoryBytes
      },
      network: CODE_AGENT_NETWORK_STATUS,
      taskText: request.message
    })

    const operation = this.authorizeAndRun(
      task,
      request.sourcePath,
      cli,
      invocation,
      approvalDetails,
      parameters
    )
    this.taskOperations.set(id, operation)
    void operation.then(
      () => this.taskOperations.delete(id),
      () => this.taskOperations.delete(id)
    )
    return task
  }

  async cancel(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId)
    if (!task || isTerminalStatus(task.status)) return
    this.options.approvals.cancelTask(taskId)
    this.saveTask({ ...task, status: 'cancelling' })
    await this.options.runner.cancel(taskId, 'user')
  }

  async summarize(taskId: string): Promise<CodeAgentSummary> {
    const output = this.outputs.get(taskId)?.retained ?? ''
    if (!output.trim()) throw new Error('There is no retained output to summarize.')
    return summarizeUntrustedCodeAgentOutput(this.options.getQuarantine(), output)
  }

  async prepareDiffReview(taskId: string): Promise<CodeAgentDiffReview> {
    return this.trackOperation(this.prepareDiffReviewInternal(taskId))
  }

  private async prepareDiffReviewInternal(taskId: string): Promise<CodeAgentDiffReview> {
    const task = this.requireTask(taskId)
    if (isActiveStatus(task.status)) {
      throw new Error('A task diff cannot be reviewed while the CLI is active.')
    }
    const snapshot = this.diffSnapshots.get(taskId)
    if (!snapshot) {
      throw new Error(
        'The task snapshot is unavailable; diff review requires the current app session.'
      )
    }
    if (this.diffApprovalInFlight) {
      throw new Error('A Tier 3 diff approval is already pending.')
    }
    const review = await createCodeAgentDiffReview(snapshot)
    this.diffReviews.clear()
    this.diffReviews.set(review.reviewId, {
      snapshot,
      review,
      viewedPages: new Set(),
      approvalAttempted: false,
      cancelled: false
    })
    return review
  }

  markDiffReviewPageViewed(reviewId: string, pageIndex: number): void {
    const session = this.requireDiffReview(reviewId)
    if (session.cancelled) throw new Error('The diff review was cancelled.')
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= session.review.pages.length) {
      throw new Error('The diff review page is invalid.')
    }
    const nextPage = session.viewedPages.size
    if (pageIndex > nextPage) {
      throw new Error('Diff review pages must be displayed in order.')
    }
    session.viewedPages.add(pageIndex)
  }

  async approveDiffReview(reviewId: string, diffHash: string): Promise<void> {
    return this.trackOperation(this.approveDiffReviewInternal(reviewId, diffHash))
  }

  private async approveDiffReviewInternal(reviewId: string, diffHash: string): Promise<void> {
    const session = this.requireDiffReview(reviewId)
    if (session.cancelled) throw new Error('The diff review was cancelled.')
    if (session.review.diffHash !== diffHash) {
      throw new Error('The diff hash changed; prepare a new review before requesting approval.')
    }
    if (session.viewedPages.size !== session.review.pages.length) {
      throw new Error('Every diff review page must be displayed before requesting approval.')
    }
    if (session.review.fileCount === 0) {
      throw new Error('There are no changes to approve.')
    }
    if (session.approvalAttempted) {
      throw new Error('This diff review already used its single approval attempt.')
    }
    session.approvalAttempted = true
    if (this.options.killSwitch.isEnabled) {
      throw new Error('Copy-out approval is blocked by the kill switch.')
    }
    const task = this.requireTask(session.review.taskId)
    const refreshed = await createCodeAgentDiffReview(session.snapshot, session.review.reviewId)
    if (
      refreshed.diffHash !== session.review.diffHash ||
      refreshed.snapshotHash !== session.review.snapshotHash
    ) {
      throw new Error('The source or task workspace changed after review; prepare a new diff.')
    }
    const plan = await createCodeAgentCopyOutPlan(
      session.snapshot,
      refreshed.diffHash,
      refreshed.snapshotHash
    )
    const transactionId = randomUUID()
    const params = CodeAgentDiffApprovalParamsSchema.parse({
      reviewId: refreshed.reviewId,
      taskId: refreshed.taskId,
      transactionId,
      diffHash: refreshed.diffHash,
      snapshotHash: refreshed.snapshotHash,
      preimageSetHash: plan.preimageSetHash,
      targetRoot: session.snapshot.sourceRoot,
      fileCount: refreshed.fileCount,
      riskFlags: refreshed.riskFlags
    })
    const approvalDetails = formatApplyApprovalDetails(plan.files)
    this.diffApprovalInFlight = true
    try {
      await this.options.policyEngine.execute({
        toolId: 'code-agent',
        actionId: 'copy-out',
        taskId: task.id,
        params,
        approvalDetails,
        isCancelled: () => this.options.killSwitch.isEnabled || session.cancelled,
        execute: async () => {
          if (this.options.killSwitch.isEnabled || session.cancelled) {
            throw new Error('Copy-out was cancelled before the first write.')
          }
          const currentPlan = await createCodeAgentCopyOutPlan(
            session.snapshot,
            refreshed.diffHash,
            refreshed.snapshotHash
          )
          if (currentPlan.preimageSetHash !== plan.preimageSetHash) {
            throw new Error('The approved preimages changed before copy-out.')
          }
          await this.options.copyOutTransactions.apply({
            transactionId,
            taskId: task.id,
            sourceRoot: session.snapshot.sourceRoot,
            diffHash: refreshed.diffHash,
            preimageSetHash: plan.preimageSetHash,
            files: currentPlan.files,
            isCancelled: () => this.options.killSwitch.isEnabled || session.cancelled
          })
        }
      })
    } finally {
      this.diffApprovalInFlight = false
    }
  }

  cancelDiffReview(reviewId: string): void {
    const session = this.requireDiffReview(reviewId)
    if (session.cancelled) return
    session.cancelled = true
    this.options.approvals.cancelTask(session.review.taskId)
  }

  async getRevertStatuses(): Promise<CodeAgentRevertStatus[]> {
    return this.options.copyOutTransactions.listRevertStatuses()
  }

  async revertTransaction(transactionId: string, currentHashSetHash: string): Promise<void> {
    return this.trackOperation(this.revertTransactionInternal(transactionId, currentHashSetHash))
  }

  private async revertTransactionInternal(
    transactionId: string,
    currentHashSetHash: string
  ): Promise<void> {
    const request = CodeAgentRevertRequestSchema.parse({ transactionId, currentHashSetHash })
    if (this.revertAttempts.has(request.transactionId)) {
      throw new Error('A revert approval is already pending for this transaction.')
    }
    if (this.options.killSwitch.isEnabled) {
      throw new Error('Revert approval is blocked by the kill switch.')
    }
    const attempt = { cancelled: false }
    this.revertAttempts.set(request.transactionId, attempt)
    try {
      const status = await this.options.copyOutTransactions.getRevertStatus(request.transactionId)
      if (
        status.state !== 'available' ||
        status.currentHashSetHash !== request.currentHashSetHash
      ) {
        throw new Error('The transaction changed or is not available; refresh its status.')
      }
      const approvalDetails = formatRevertApprovalDetails(status.files)
      const recycleBinPaths = status.files
        .filter((file) => file.action === 'move-to-recycle-bin')
        .map((file) => file.path)
      const params = CodeAgentRevertApprovalParamsSchema.parse({
        transactionId: request.transactionId,
        currentHashSetHash: request.currentHashSetHash,
        fileCount: status.files.length,
        recycleBinPaths
      })
      if (attempt.cancelled || this.options.killSwitch.isEnabled) {
        throw new Error('Revert was cancelled before approval was requested.')
      }
      await this.options.policyEngine.execute({
        toolId: 'code-agent',
        actionId: 'revert',
        taskId: request.transactionId,
        params,
        approvalDetails,
        isCancelled: () => this.options.killSwitch.isEnabled || attempt.cancelled,
        execute: async () => {
          if (this.options.killSwitch.isEnabled || attempt.cancelled) {
            throw new Error('Revert was cancelled before the first file.')
          }
          await this.options.copyOutTransactions.revert({
            transactionId: request.transactionId,
            currentHashSetHash: request.currentHashSetHash,
            isCancelled: () => this.options.killSwitch.isEnabled || attempt.cancelled
          })
        }
      })
    } finally {
      this.revertAttempts.delete(request.transactionId)
    }
  }

  cancelRevert(transactionId: string): void {
    const attempt = this.revertAttempts.get(transactionId)
    if (!attempt) return
    attempt.cancelled = true
    this.options.approvals.cancelTask(transactionId)
  }

  handleOutput(taskId: string, event: CodeAgentProcessEvent): void {
    const state = this.outputs.get(taskId)
    if (!state) return
    this.queueSafeOutput(taskId, event.stream, state.streams[event.stream].push(event.data))
  }

  markIsolationVerified(taskId: string): void {
    const task = this.tasks.get(taskId)
    if (!task || task.isolationVerified) return
    this.saveTask({ ...task, isolationVerified: true })
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposing = true
    this.unsubscribeKillSwitch()
    for (const state of this.outputs.values()) {
      if (state.timer) clearTimeout(state.timer)
    }
    const cancellations: Promise<void>[] = []
    for (const task of this.tasks.values()) {
      if (!isTerminalStatus(task.status)) {
        this.options.approvals.cancelTask(task.id)
        cancellations.push(
          Promise.resolve().then(() => this.options.runner.cancel(task.id, 'user'))
        )
      }
    }
    for (const session of this.diffReviews.values()) {
      session.cancelled = true
      this.options.approvals.cancelTask(session.review.taskId)
    }
    for (const [transactionId, attempt] of this.revertAttempts) {
      attempt.cancelled = true
      this.options.approvals.cancelTask(transactionId)
    }
    this.diffReviews.clear()
    this.diffSnapshots.clear()
    this.disposePromise = (async () => {
      const results = await Promise.allSettled([
        ...cancellations,
        ...this.taskOperations.values(),
        ...this.pendingOperations
      ])
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          'Code Agent task service shutdown did not complete cleanly.'
        )
      }
    })()
    return this.disposePromise
  }

  private async authorizeAndRun(
    task: CodeAgentTask,
    sourcePath: string,
    detected: DetectedCodeCli,
    invocation: ReturnType<typeof buildCodeCliInvocation>,
    approvalDetails: string,
    params: z.infer<typeof CodeAgentApprovalParamsSchema>
  ): Promise<void> {
    let workspaceCreated = false
    try {
      await this.options.policyEngine.execute({
        toolId: 'code-agent',
        actionId: 'run-task',
        taskId: task.id,
        params,
        approvalDetails,
        isCancelled: () => {
          const current = this.tasks.get(task.id)
          return !current || current.status === 'cancelling' || this.options.killSwitch.isEnabled
        },
        execute: async () => {
          const workspace = await this.options.workspaceManager.createWorkspace(sourcePath, task.id)
          workspaceCreated = true
          if (workspace.path.toLowerCase() !== task.workspacePath.toLowerCase()) {
            throw new Error('The task workspace path changed after approval.')
          }
          this.diffSnapshots.set(task.id, {
            taskId: task.id,
            sourceRoot: workspace.sourcePath,
            workspacePath: workspace.path,
            files: workspace.snapshot
          })
          const current = this.requireTask(task.id)
          if (current.status === 'cancelling' || this.options.killSwitch.isEnabled) {
            throw new Error('Code Agent task cancelled before CLI start.')
          }
          this.saveTask({ ...current, status: 'running' })
          const result = await this.options.runner.run({
            taskId: task.id,
            detectedCli: detected,
            invocation,
            prefixArguments: detected.prefixArguments,
            workspacePath: task.workspacePath,
            timeoutMs: task.timeoutMs,
            maxStdoutBytes: task.maxOutputBytes,
            maxStderrBytes: task.maxOutputBytes,
            maxMemoryBytes: task.maxMemoryBytes
          })
          this.finishOutput(task.id)
          const status =
            result.outcome === 'cancelled'
              ? 'killed'
              : result.outcome === 'exited' && result.exitCode === 0
                ? 'finished'
                : 'failed'
          this.saveTask({
            ...this.requireTask(task.id),
            status,
            endedAt: this.now().toISOString(),
            exitCode: result.exitCode,
            outputTruncated: result.outcome === 'output_limit'
          })
          return result.outcome
        }
      })
    } catch (error) {
      const current = this.tasks.get(task.id)
      if (current && !isTerminalStatus(current.status)) {
        this.finishOutput(task.id)
        this.saveTask({
          ...current,
          status:
            current.status === 'cancelling' || this.options.killSwitch.isEnabled
              ? 'killed'
              : 'failed',
          endedAt: this.now().toISOString(),
          exitCode: null
        })
      }
      this.options.reportError?.(error)
    } finally {
      if (workspaceCreated) {
        try {
          await this.options.workspaceManager.releaseTask(task.id)
        } catch (error) {
          this.options.reportError?.(error)
          const current = this.tasks.get(task.id)
          if (current && current.status === 'finished') {
            this.saveTask({
              ...current,
              status: 'failed',
              endedAt: this.now().toISOString()
            })
          }
        }
      }
    }
  }

  private async cancelAllForKillSwitch(): Promise<void> {
    const active = [...this.tasks.values()].filter((task) => !isTerminalStatus(task.status))
    for (const task of active) {
      this.options.approvals.cancelTask(task.id)
      this.saveTask({ ...task, status: 'cancelling' })
      await this.options.runner.cancel(task.id, 'kill-switch')
    }
  }

  private finishOutput(taskId: string): void {
    const state = this.outputs.get(taskId)
    if (!state) return
    for (const stream of ['stdout', 'stderr'] as const) {
      this.queueSafeOutput(taskId, stream, state.streams[stream].finish())
    }
    const task = this.tasks.get(taskId)
    if (task?.saveRedactedOutput) {
      this.options.store.recordCodeAgentTask(task, state.retained)
    }
  }

  private queueSafeOutput(taskId: string, stream: 'stdout' | 'stderr', text: string): void {
    if (!text) return
    const state = this.outputs.get(taskId)
    if (!state) return
    state.retained = appendBounded(
      state.retained,
      `${stream === 'stderr' ? '[stderr] ' : ''}${text}`
    )
    for (let offset = 0; offset < text.length;) {
      const part = text.slice(offset, offset + MAX_OUTPUT_BATCH_BYTES)
      offset += part.length
      state.pending.push({ stream, text: part })
      state.pendingBytes += Buffer.byteLength(part, 'utf8')
    }
    if (!state.timer) {
      state.timer = setTimeout(() => this.flushOutput(taskId), OUTPUT_THROTTLE_MS)
    }
  }

  private flushOutput(taskId: string): void {
    const state = this.outputs.get(taskId)
    if (!state) return
    state.timer = undefined
    const batch = state.pending.shift()
    if (!batch) return
    state.pendingBytes -= Buffer.byteLength(batch.text, 'utf8')
    this.options.onOutput({ taskId, ...batch })
    if (state.pending.length > 0) {
      state.timer = setTimeout(() => this.flushOutput(taskId), OUTPUT_THROTTLE_MS)
    }
  }

  private saveTask(task: CodeAgentTask): void {
    const validated = CodeAgentTaskSchema.parse(task)
    this.tasks.set(validated.id, validated)
    this.options.store.recordCodeAgentTask(validated)
    this.options.onTaskChanged(validated)
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.pendingOperations.add(operation)
    void operation.then(
      () => this.pendingOperations.delete(operation),
      () => this.pendingOperations.delete(operation)
    )
    void operation.catch(() => undefined)
    return operation
  }

  private assertNotDisposing(): void {
    if (this.disposing) throw new Error('Code Agent task service is shutting down.')
  }

  private requireTask(taskId: string): CodeAgentTask {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('The Code Agent task is no longer available.')
    return task
  }

  private requireDiffReview(reviewId: string): {
    snapshot: CodeAgentDiffSnapshot
    review: CodeAgentDiffReview
    viewedPages: Set<number>
    approvalAttempted: boolean
    cancelled: boolean
  } {
    const session = this.diffReviews.get(reviewId)
    if (!session) throw new Error('The diff review is no longer available.')
    return session
  }
}

function createOutputState(): TaskOutputState {
  return {
    streams: {
      stdout: new RedactingCodeAgentOutputStream(),
      stderr: new RedactingCodeAgentOutputStream()
    },
    retained: '',
    pending: [],
    pendingBytes: 0
  }
}

function createStreamState(): OutputStreamState {
  return {
    decoder: new StringDecoder('utf8'),
    terminal: new TerminalOutputSanitizer(),
    line: '',
    discardingLine: false,
    inPrivateKey: false
  }
}

function processOutputChunk(state: OutputStreamState, data: Buffer): string {
  return consumeSanitizedText(state, state.terminal.push(state.decoder.write(data)))
}

function finishOutputStream(state: OutputStreamState): string {
  const tail = state.terminal.push(state.decoder.end())
  let output = consumeSanitizedText(state, tail)
  if (state.inPrivateKey) {
    state.inPrivateKey = false
    state.line = ''
  } else if (state.line && !state.discardingLine) {
    output += `${redactCodeAgentSecrets(state.line)}\n`
    state.line = ''
  }
  state.discardingLine = false
  return output
}

function consumeSanitizedText(state: OutputStreamState, text: string): string {
  let output = ''
  for (const character of text) {
    if (character === '\n') {
      if (state.inPrivateKey) {
        if (/-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(state.line)) {
          state.inPrivateKey = false
        }
      } else if (!state.discardingLine) {
        if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(state.line)) {
          output += '[REDACTED PRIVATE KEY]'
          state.inPrivateKey = true
        } else {
          output += redactCodeAgentSecrets(state.line)
        }
        output += '\n'
      }
      state.line = ''
      state.discardingLine = false
      continue
    }
    if (state.inPrivateKey || state.discardingLine) continue
    state.line += character
    if (state.line.length > MAX_SAFE_LINE_CHARACTERS) {
      output += '[line omitted: exceeded safe display limit]\n'
      state.line = ''
      state.discardingLine = true
    }
  }
  return output
}

function appendBounded(current: string, addition: string): string {
  const combined = current + addition
  if (Buffer.byteLength(combined, 'utf8') <= MAX_RETAINED_OUTPUT_BYTES) return combined
  let start = combined.length - MAX_RETAINED_OUTPUT_BYTES
  while (
    start < combined.length &&
    Buffer.byteLength(combined.slice(start), 'utf8') > MAX_RETAINED_OUTPUT_BYTES
  ) {
    start += Math.max(
      1,
      Math.ceil((Buffer.byteLength(combined.slice(start), 'utf8') - MAX_RETAINED_OUTPUT_BYTES) / 4)
    )
  }
  const firstLineEnd = combined.indexOf('\n', start)
  return `[earlier output omitted]\n${combined.slice(firstLineEnd >= 0 ? firstLineEnd + 1 : start)}`
}

function isTerminalStatus(status: CodeAgentTask['status']): boolean {
  return status === 'finished' || status === 'failed' || status === 'killed'
}

function isActiveStatus(status: CodeAgentTask['status']): boolean {
  return !isTerminalStatus(status)
}

function makeApprovalDetails(details: Record<string, unknown>): string {
  return JSON.stringify(details, null, 2).replace(
    /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
    (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`
  )
}
