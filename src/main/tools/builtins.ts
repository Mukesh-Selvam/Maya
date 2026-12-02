import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ApprovedFolderAccess } from './folder-access'
import { LocalStore } from '../store/database'
import type { ToolManifest } from '../policy/tool-manifest'
import type { JobExecutionContext } from '../jobs/job-queue'

const execFileAsync = promisify(execFile)

const FileSearchInput = z
  .object({
    path: z.string().min(1).max(32_768),
    query: z.string().trim().min(1).max(256),
    maxResults: z.number().int().min(1).max(50).default(20)
  })
  .strict()
const FileReadInput = z.object({ path: z.string().min(1).max(32_768) }).strict()
const FileResult = z
  .object({
    path: z.string().max(32_768),
    text: z.string().max(300_000)
  })
  .strict()
const FileSearchResult = z.array(z.string().max(32_768)).max(50)

const ProcessInput = z.object({}).strict()
const ProcessResult = z
  .object({
    cpuCount: z.number().int().positive(),
    totalMemoryBytes: z.number().nonnegative(),
    freeMemoryBytes: z.number().nonnegative(),
    uptimeSeconds: z.number().nonnegative(),
    processes: z.array(
      z
        .object({
          pid: z.number().int().nonnegative(),
          name: z.string().max(256),
          memory: z.string().max(64)
        })
        .strict()
    )
  })
  .strict()

const ReminderCreateInput = z
  .object({
    title: z.string().trim().min(1).max(160),
    remindAt: z.string().datetime()
  })
  .strict()
const ReminderResult = z
  .object({
    id: z.string().uuid(),
    title: z.string().min(1).max(160),
    remindAt: z.string().datetime(),
    status: z.literal('scheduled')
  })
  .strict()

export interface BuiltinToolDependencies {
  store: LocalStore
  folders: ApprovedFolderAccess
  now: () => Date
  platform: NodeJS.Platform
}

export interface ToolActionHandler {
  manifest: ToolManifest['actions'][number]
  handler: (params: unknown, signal: AbortSignal, context: JobExecutionContext) => Promise<unknown>
  undo?: (params: unknown, result: unknown) => void | Promise<void>
  retries?: number
  timeoutMs?: number
}

export interface BuiltinTools {
  manifests: ToolManifest[]
  handlers: Map<string, ToolActionHandler>
}

export function createBuiltinTools(deps: BuiltinToolDependencies): BuiltinTools {
  const handlers = new Map<string, ToolActionHandler>()
  const register = (toolId: string, action: ToolActionHandler): void => {
    handlers.set(`${toolId}.${action.manifest.id}`, action)
  }

  const files: ToolManifest = {
    id: 'files',
    actions: [
      {
        id: 'search',
        name: 'Search approved files',
        description: 'Search file names within folders explicitly approved by the user.',
        tier: 0,
        permission: 'files.read',
        localOnly: true,
        inputSchema: FileSearchInput,
        outputSchema: FileSearchResult
      },
      {
        id: 'read',
        name: 'Read an approved file',
        description: 'Read a bounded UTF-8 text file inside an approved folder.',
        tier: 0,
        permission: 'files.read',
        localOnly: true,
        inputSchema: FileReadInput,
        outputSchema: FileResult
      },
      {
        id: 'summarize',
        name: 'Summarize an approved file',
        description: 'Create a local extractive summary of a text file in an approved folder.',
        tier: 0,
        permission: 'files.read',
        localOnly: true,
        inputSchema: FileReadInput,
        outputSchema: FileResult
      }
    ]
  }
  register('files', {
    manifest: files.actions[0],
    handler: async (rawParams, signal) => {
      const { path, query, maxResults } = FileSearchInput.parse(rawParams)
      const root = await deps.folders.assertPathAllowed(path)
      if (!(await stat(root)).isDirectory()) throw new Error('Search path must be a folder.')
      const results: string[] = []
      const pending = [{ path: root, depth: 0 }]
      const needle = query.toLocaleLowerCase()
      while (pending.length && results.length < maxResults) {
        if (signal.aborted) throw new Error('The search was cancelled.')
        const current = pending.pop()
        if (!current) break
        const entries = await readdir(current.path, { withFileTypes: true })
        for (const entry of entries) {
          if (signal.aborted) throw new Error('The search was cancelled.')
          if (entry.isSymbolicLink()) continue
          const entryPath = `${current.path}\\${entry.name}`
          if (entry.name.toLocaleLowerCase().includes(needle)) results.push(entryPath)
          if (entry.isDirectory() && current.depth < 8) {
            pending.push({ path: entryPath, depth: current.depth + 1 })
          }
          if (results.length >= maxResults) break
        }
      }
      return FileSearchResult.parse(results)
    },
    retries: 1
  })
  register('files', {
    manifest: files.actions[1],
    handler: async (rawParams, signal) => {
      const { path } = FileReadInput.parse(rawParams)
      const safePath = await deps.folders.assertPathAllowed(path)
      if (!(await stat(safePath)).isFile()) throw new Error('Read path must be a file.')
      const content = await readFile(safePath)
      if (content.byteLength > 256_000) throw new Error('Files larger than 256 KB are not read.')
      if (signal.aborted) throw new Error('The read was cancelled.')
      const text = content.toString('utf8')
      return FileResult.parse({ path: safePath, text })
    },
    retries: 1
  })
  register('files', {
    manifest: files.actions[2],
    handler: async (rawParams, signal) => {
      const { path } = FileReadInput.parse(rawParams)
      const safePath = await deps.folders.assertPathAllowed(path)
      if (!(await stat(safePath)).isFile()) throw new Error('Summary path must be a file.')
      const content = await readFile(safePath)
      if (content.byteLength > 256_000)
        throw new Error('Files larger than 256 KB are not summarized.')
      if (signal.aborted) throw new Error('The summary was cancelled.')
      const text = content.toString('utf8')
      const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? []
      const summary = sentences.slice(0, 5).join(' ').trim().slice(0, 4_000)
      return FileResult.parse({ path: safePath, text: summary || text.slice(0, 1_000) })
    },
    retries: 1
  })

  const processes: ToolManifest = {
    id: 'processes',
    actions: [
      {
        id: 'performance',
        name: 'Read process and performance information',
        description: 'Inspect process names, memory usage, and system performance read-only.',
        tier: 0,
        permission: 'processes.read',
        inputSchema: ProcessInput,
        outputSchema: ProcessResult
      }
    ]
  }
  register('processes', {
    manifest: processes.actions[0],
    handler: async (_params, signal) => {
      if (signal.aborted) throw new Error('Process inspection was cancelled.')
      const os = await import('node:os')
      const processes =
        deps.platform === 'win32'
          ? await readWindowsProcesses(signal)
          : await readUnixProcesses(signal)
      return ProcessResult.parse({
        cpuCount: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
        freeMemoryBytes: os.freemem(),
        uptimeSeconds: os.uptime(),
        processes
      })
    },
    retries: 2,
    timeoutMs: 10_000
  })

  const scheduler: ToolManifest = {
    id: 'scheduler',
    actions: [
      {
        id: 'create-reminder',
        name: 'Schedule a reminder',
        description: 'Schedule a local reminder. This reminder can be cancelled later.',
        tier: 1,
        permission: 'scheduler.write',
        inputSchema: ReminderCreateInput,
        outputSchema: ReminderResult
      }
    ]
  }
  register('scheduler', {
    manifest: scheduler.actions[0],
    handler: async (rawParams, signal, context) => {
      const input = ReminderCreateInput.parse(rawParams)
      const remindAt = new Date(input.remindAt)
      if (remindAt <= deps.now()) throw new Error('Reminder time must be in the future.')
      if (remindAt.getTime() > deps.now().getTime() + 366 * 24 * 60 * 60 * 1000) {
        throw new Error('Reminder time must be within the next year.')
      }
      if (signal.aborted) throw new Error('Reminder creation was cancelled.')
      const reminder = {
        id: context.jobId,
        taskId: context.taskId,
        title: input.title,
        remindAt: remindAt.toISOString(),
        status: 'scheduled' as const,
        createdAt: deps.now().toISOString()
      }
      deps.store.createReminder(reminder)
      return ReminderResult.parse(reminder)
    },
    undo: (_params, rawResult) => {
      const result = ReminderResult.parse(rawResult)
      deps.store.cancelReminder(result.id)
    },
    retries: 1
  })

  return { manifests: [files, processes, scheduler], handlers }
}

async function readWindowsProcesses(
  signal: AbortSignal
): Promise<Array<{ pid: number; name: string; memory: string }>> {
  const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
    windowsHide: true,
    timeout: 8_000,
    signal,
    maxBuffer: 2_000_000
  })
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 100)
    .map((line) => {
      const fields = line
        .match(/"((?:[^"]|"")*)"/g)
        ?.map((field) => field.slice(1, -1).replaceAll('""', '"'))
      if (!fields || fields.length < 5) throw new Error('Windows returned an invalid process list.')
      return {
        name: fields[0] ?? '',
        pid: Number(fields[1]),
        memory: fields[4] ?? ''
      }
    })
}

async function readUnixProcesses(
  signal: AbortSignal
): Promise<Array<{ pid: number; name: string; memory: string }>> {
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid,comm,rss', '--no-headers'], {
    timeout: 8_000,
    signal,
    maxBuffer: 2_000_000
  })
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 100)
    .map((line) => {
      const [pid, name, memory] = line.trim().split(/\s+/, 3)
      return { pid: Number(pid), name: name ?? '', memory: `${memory ?? '0'} KB` }
    })
}
