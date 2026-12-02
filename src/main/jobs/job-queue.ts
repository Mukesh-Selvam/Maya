import { randomUUID } from 'node:crypto'
import { ToolJobSchema } from '../../shared/tools'
import type { ToolJob } from '../../shared/tools'
import { LocalStore } from '../store/database'
import type { StoredToolJob } from '../store/database'

export class JobExecutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false
  ) {
    super(message)
    this.name = 'JobExecutionError'
  }
}

export interface JobOptions {
  maxAttempts?: number
  timeoutMs?: number
  retryDelayMs?: number
}

export interface JobExecutionContext {
  jobId: string
  taskId: string
}

export type JobHandler = (signal: AbortSignal, context: JobExecutionContext) => Promise<unknown>

interface RunningJob {
  controller: AbortController
  reject: (error: Error) => void
}

interface QueuedJob {
  id: string
  taskId: string
  handler: JobHandler
  options: Required<JobOptions>
  initialAttempt: number
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class PersistentJobQueue {
  private readonly running = new Map<string, RunningJob>()
  private readonly pending: QueuedJob[] = []
  private readonly active = new Set<string>()

  constructor(
    private readonly store: LocalStore,
    private readonly emit: (job: ToolJob) => void = () => {},
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    private readonly concurrency = 3
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error('Job queue concurrency must be a positive integer.')
    }
    this.store.recoverRunningToolJobs(this.now().toISOString())
  }

  list(): ToolJob[] {
    return this.store.listToolJobs().map((job) =>
      ToolJobSchema.parse({
        id: job.id,
        taskId: job.taskId,
        toolId: job.toolId,
        actionId: job.actionId,
        status: job.status,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        errorCode: job.errorCode
      })
    )
  }

  async run(
    input: { taskId: string; toolId: string; actionId: string; params: unknown },
    handler: JobHandler,
    options: JobOptions = {}
  ): Promise<unknown> {
    const maxAttempts = options.maxAttempts ?? 2
    const timeoutMs = options.timeoutMs ?? 30_000
    const retryDelayMs = options.retryDelayMs ?? 250
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error('Job maxAttempts must be a positive integer.')
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Job timeoutMs must be a positive finite number.')
    }

    const id = this.createId()
    const createdAt = this.now().toISOString()
    this.store.createToolJob({
      id,
      taskId: input.taskId,
      toolId: input.toolId,
      actionId: input.actionId,
      paramsJson: JSON.stringify(input.params),
      status: 'pending',
      attempt: 0,
      maxAttempts,
      timeoutMs,
      resultJson: null,
      errorCode: null,
      createdAt,
      updatedAt: createdAt
    })
    this.publish(id)

    return new Promise((resolve, reject) => {
      this.pending.push({
        id,
        taskId: input.taskId,
        handler,
        options: { maxAttempts, timeoutMs, retryDelayMs },
        initialAttempt: 0,
        resolve,
        reject
      })
      this.pump()
    })
  }

  cancel(jobId: string): ToolJob {
    const job = this.store.getToolJob(jobId)
    if (!job) throw new Error('The tool job was not found.')
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
      throw new Error(`The ${job.status} job cannot be cancelled.`)
    }

    const running = this.running.get(jobId)
    this.store.updateToolJob(
      jobId,
      'cancelled',
      job.attempt,
      this.now().toISOString(),
      null,
      'cancelled'
    )
    if (running) {
      running.controller.abort()
      running.reject(new JobExecutionError('cancelled', 'The job was cancelled.'))
    }
    const queuedIndex = this.pending.findIndex((queued) => queued.id === jobId)
    if (queuedIndex >= 0) {
      const [queued] = this.pending.splice(queuedIndex, 1)
      queued?.reject(new JobExecutionError('cancelled', 'The job was cancelled.'))
    }
    return this.publish(jobId)
  }

  cancelActive(): void {
    for (const job of this.store.listToolJobs()) {
      if (job.status === 'pending' || job.status === 'running') {
        this.cancel(job.id)
      }
    }
  }

  cancelTask(taskId: string): void {
    for (const job of this.store.listToolJobs()) {
      if (job.taskId === taskId && (job.status === 'pending' || job.status === 'running')) {
        this.cancel(job.id)
      }
    }
  }

  resumePending(
    resolveHandler: (
      job: StoredToolJob
    ) => { handler: JobHandler; options?: JobOptions } | undefined
  ): void {
    for (const job of this.store.listPendingToolJobs()) {
      const resolved = resolveHandler(job)
      if (!resolved) {
        this.store.updateToolJob(
          job.id,
          'failed',
          job.attempt,
          this.now().toISOString(),
          null,
          'handler_missing'
        )
        this.publish(job.id)
        continue
      }
      this.pending.push({
        id: job.id,
        taskId: job.taskId,
        handler: resolved.handler,
        options: {
          maxAttempts: resolved.options?.maxAttempts ?? job.maxAttempts,
          timeoutMs: resolved.options?.timeoutMs ?? job.timeoutMs,
          retryDelayMs: resolved.options?.retryDelayMs ?? 250
        },
        initialAttempt: job.attempt,
        resolve: () => {},
        reject: () => {}
      })
    }
    this.pump()
  }

  private pump(): void {
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const queued = this.pending.shift()
      if (!queued) return
      this.active.add(queued.id)
      void this.execute(
        queued.id,
        queued.handler,
        queued.options,
        queued.taskId,
        queued.initialAttempt,
        queued.resolve,
        queued.reject
      ).finally(() => {
        this.active.delete(queued.id)
        this.pump()
      })
    }
  }

  private async execute(
    jobId: string,
    handler: JobHandler,
    options: Required<JobOptions>,
    taskId: string,
    initialAttempt: number,
    resolve: (value: unknown) => void,
    reject: (error: Error) => void
  ): Promise<void> {
    for (let attempt = initialAttempt + 1; attempt <= options.maxAttempts; attempt += 1) {
      const current = this.store.getToolJob(jobId)
      if (!current || current.status === 'cancelled') {
        reject(new JobExecutionError('cancelled', 'The job was cancelled.'))
        return
      }

      const controller = new AbortController()
      this.store.updateToolJob(jobId, 'running', attempt, this.now().toISOString())
      const handlerPromise = handler(controller.signal, { jobId, taskId })
      let timeout: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, timeoutReject) => {
        timeout = setTimeout(() => {
          controller.abort()
          timeoutReject(new JobExecutionError('timeout', 'The tool job timed out.', true))
        }, options.timeoutMs)
      })
      const promise = Promise.race([handlerPromise, timeoutPromise])
      const running: RunningJob = { controller, reject }
      this.running.set(jobId, running)
      this.publish(jobId)

      try {
        const result = await promise
        const latest = this.store.getToolJob(jobId)
        if (!latest || latest.status === 'cancelled') {
          reject(new JobExecutionError('cancelled', 'The job was cancelled.'))
          return
        }
        this.store.updateToolJob(jobId, 'succeeded', attempt, this.now().toISOString(), null, null)
        this.publish(jobId)
        resolve(result)
        return
      } catch (error) {
        const latest = this.store.getToolJob(jobId)
        if (!latest || latest.status === 'cancelled') {
          reject(new JobExecutionError('cancelled', 'The job was cancelled.'))
          return
        }
        const jobError =
          error instanceof JobExecutionError
            ? error
            : new JobExecutionError('tool_error', 'The tool failed to complete.')
        const shouldRetry = jobError.retryable && attempt < options.maxAttempts
        this.store.updateToolJob(
          jobId,
          shouldRetry ? 'pending' : 'failed',
          attempt,
          this.now().toISOString(),
          null,
          jobError.code
        )
        this.publish(jobId)
        if (!shouldRetry) {
          reject(jobError)
          return
        }
        await this.sleep(options.retryDelayMs * attempt)
      } finally {
        if (timeout) clearTimeout(timeout)
        if (this.running.get(jobId) === running) this.running.delete(jobId)
      }
    }
  }

  private publish(jobId: string): ToolJob {
    const stored = this.store.getToolJob(jobId)
    if (!stored) throw new Error('The tool job was not found.')
    const job = ToolJobSchema.parse({
      id: stored.id,
      taskId: stored.taskId,
      toolId: stored.toolId,
      actionId: stored.actionId,
      status: stored.status,
      attempt: stored.attempt,
      maxAttempts: stored.maxAttempts,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      errorCode: stored.errorCode
    })
    this.emit(job)
    return job
  }
}
