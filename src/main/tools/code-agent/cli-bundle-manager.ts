import { constants as fsConstants } from 'node:fs'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const SECRET_NAME =
  /(^|[\\/])(?:\.env[^\\/]*|\.npmrc|\.git|\.aws|\.azure|\.gcloud|\.ssh|\.gnupg|\.kube|\.docker|credentials?|secrets?)(?:[\\/]|$)|\.(?:key|pem|crt|cer|p12|pfx|p8|der|jks|keystore)$/i
const RUNTIME_EXTENSIONS = new Set(['.dll', '.dat', '.bin', '.json', '.node'])
const MAX_FILES = 20_000
const MAX_BYTES = 1024 * 1024 * 1024

export interface CodeAgentCliBundleRequest {
  adapterId: string
  taskId: string
  executablePath: string
  prefixArguments: readonly string[]
}

export interface CodeAgentCliBundle {
  rootPath: string
  executablePath: string
  prefixArguments: string[]
  verifyIntegrity(): Promise<void>
  dispose(): Promise<void>
}

export class CodeAgentCliBundleManager {
  constructor(private readonly rootPath: string) {}

  async prepare(request: CodeAgentCliBundleRequest): Promise<CodeAgentCliBundle> {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(request.adapterId)) {
      throw new Error('Invalid Code Agent adapter identifier.')
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        request.taskId
      )
    ) {
      throw new Error('Invalid Code Agent task identifier.')
    }

    const rootPath = join(this.rootPath, 'adapters', request.adapterId, request.taskId)
    if (await exists(rootPath)) throw new Error('A CLI bundle already exists for this task.')
    await mkdir(dirname(rootPath), { recursive: true })
    await mkdir(rootPath, { recursive: false })
    try {
      const sourceExecutable = await assertRegularFile(request.executablePath)
      const runtimeDirectory = join(rootPath, 'runtime')
      await mkdir(runtimeDirectory)
      const executablePath = join(runtimeDirectory, basename(sourceExecutable))
      const runtimeCounts = { files: 0, bytes: 0 }
      await copyRegularFile(sourceExecutable, executablePath, runtimeCounts)

      for (const entry of await readdir(dirname(sourceExecutable), { withFileTypes: true })) {
        if (!entry.isFile() || !RUNTIME_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
        if (SECRET_NAME.test(entry.name)) continue
        const source = join(dirname(sourceExecutable), entry.name)
        const target = join(runtimeDirectory, entry.name)
        if (source.toLowerCase() !== sourceExecutable.toLowerCase()) {
          await copyRegularFile(source, target, runtimeCounts)
        }
      }

      const prefixArguments: string[] = []
      for (let index = 0; index < request.prefixArguments.length; index += 1) {
        const argument = request.prefixArguments[index]
        if (!isAbsolute(argument)) {
          prefixArguments.push(argument)
          continue
        }
        const source = await assertRegularFile(argument)
        const packageRoot = await findPackageRoot(dirname(source))
        if (!packageRoot) {
          throw new Error(
            'An absolute CLI prefix argument is not inside a package with a manifest.'
          )
        }
        const packageName = `package-${index}`
        const targetRoot = join(rootPath, packageName)
        await mkdir(targetRoot)
        await copyTree(packageRoot, targetRoot)
        const insidePath = relative(packageRoot, source)
        prefixArguments.push(join(targetRoot, insidePath))
      }

      const expectedHashes = await hashTree(rootPath)
      return {
        rootPath,
        executablePath,
        prefixArguments,
        verifyIntegrity: async () => {
          const currentHashes = await hashTree(rootPath)
          if (currentHashes.size !== expectedHashes.size) {
            throw new Error('The staged CLI bundle file list changed after preparation.')
          }
          for (const [path, expectedHash] of expectedHashes) {
            if (currentHashes.get(path) !== expectedHash) {
              throw new Error('The staged CLI bundle integrity check failed.')
            }
          }
        },
        dispose: async () => {
          await rm(rootPath, { recursive: true, force: true })
        }
      }
    } catch (error) {
      await rm(rootPath, { recursive: true, force: true })
      throw error
    }
  }
}

async function hashTree(rootPath: string): Promise<Map<string, string>> {
  const resolvedRoot = await realpath(rootPath)
  const hashes = new Map<string, string>()
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const metadata = await lstat(path)
      if (metadata.isSymbolicLink() || metadata.nlink > 1) {
        throw new Error('The staged CLI bundle contains a link.')
      }
      const resolved = await realpath(path)
      if (!isInside(resolvedRoot, resolved)) {
        throw new Error('The staged CLI bundle escapes its task root.')
      }
      if (metadata.isDirectory()) {
        await visit(path)
      } else if (metadata.isFile()) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path)) hash.update(chunk)
        hashes.set(relative(resolvedRoot, resolved).toLowerCase(), hash.digest('hex'))
      } else {
        throw new Error('The staged CLI bundle contains an unsupported filesystem entry.')
      }
    }
  }
  await visit(rootPath)
  return hashes
}

async function findPackageRoot(start: string): Promise<string | undefined> {
  let current = resolve(start)
  while (true) {
    if (await exists(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

async function copyTree(sourceRoot: string, targetRoot: string): Promise<void> {
  const resolvedRoot = await realpath(sourceRoot)
  const counts = { files: 0, bytes: 0 }

  const visit = async (sourceDirectory: string, targetDirectory: string): Promise<void> => {
    for (const entry of await readdir(sourceDirectory, { withFileTypes: true })) {
      if (SECRET_NAME.test(entry.name)) continue
      const source = join(sourceDirectory, entry.name)
      const target = join(targetDirectory, entry.name)
      const metadata = await lstat(source)
      if (metadata.isSymbolicLink() || metadata.isBlockDevice() || metadata.isCharacterDevice()) {
        throw new Error('CLI bundle contains a link or special file.')
      }
      const resolved = await realpath(source)
      if (!isInside(resolvedRoot, resolved))
        throw new Error('CLI package escapes its resolved root.')
      if (metadata.isDirectory()) {
        await mkdir(target)
        await visit(source, target)
      } else if (metadata.isFile()) {
        await copyRegularFile(source, target, counts)
      } else {
        throw new Error('CLI bundle contains an unsupported filesystem entry.')
      }
    }
  }
  await visit(sourceRoot, targetRoot)
}

async function copyRegularFile(
  source: string,
  target: string,
  counts = { files: 0, bytes: 0 }
): Promise<void> {
  const sourcePath = await assertRegularFile(source)
  const metadata = await stat(sourcePath)
  counts.files += 1
  counts.bytes += metadata.size
  if (counts.files > MAX_FILES || counts.bytes > MAX_BYTES) {
    throw new Error('CLI bundle exceeds its file or byte limit.')
  }
  await copyFile(sourcePath, target, fsConstants.COPYFILE_EXCL)
}

async function assertRegularFile(path: string): Promise<string> {
  const resolved = await realpath(path)
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink > 1) {
    throw new Error('CLI bundle source must be a regular, non-linked file.')
  }
  if (!isAbsolute(resolved)) throw new Error('CLI bundle source path is not absolute.')
  return resolved
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}
