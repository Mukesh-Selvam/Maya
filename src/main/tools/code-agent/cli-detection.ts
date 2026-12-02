import { access, readFile, realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, extname, join, parse, resolve, sep, win32 } from 'node:path'
import type { CodeCliAdapter, DetectedCodeCli } from './cli-adapter'
import aiderAdapter from './adapters/aider'
import claudeCodeAdapter from './adapters/claude-code'
import codexAdapter from './adapters/codex'
import geminiCliAdapter from './adapters/gemini-cli'
import opencodeAdapter from './adapters/opencode'

interface PackageManifest {
  name?: unknown
  version?: unknown
  bin?: unknown
}

export interface CliDetectionOptions {
  pathValue?: string
  appData?: string
  platform?: NodeJS.Platform
}

export const DEFAULT_CODE_CLI_ADAPTERS: readonly CodeCliAdapter[] = Object.freeze([
  aiderAdapter,
  claudeCodeAdapter,
  codexAdapter,
  geminiCliAdapter,
  opencodeAdapter
])

export async function detectInstalledCodeClis(
  adapters: readonly CodeCliAdapter[] = DEFAULT_CODE_CLI_ADAPTERS,
  options: CliDetectionOptions = {}
): Promise<DetectedCodeCli[]> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return []

  const pathValue = options.pathValue ?? process.env['PATH'] ?? ''
  const appData = options.appData ?? process.env['APPDATA']
  const directories = [...new Set(pathValue.split(delimiter).filter(Boolean))]
  if (appData) directories.push(join(appData, 'npm'))

  const found: DetectedCodeCli[] = []
  for (const adapter of adapters) {
    const detected = await detectOne(adapter, directories)
    if (detected) found.push(detected)
  }
  return found
}

export async function detectCodeCliAtPath(
  adapter: CodeCliAdapter,
  commandPath: string,
  options: CliDetectionOptions = {}
): Promise<DetectedCodeCli | undefined> {
  if ((options.platform ?? process.platform) !== 'win32') return undefined

  let realCommandPath: string
  try {
    realCommandPath = await realpath(commandPath)
    const commandStat = await stat(realCommandPath)
    if (!commandStat.isFile()) return undefined
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }

  if (adapter.npmPackageName) {
    return resolveNpmShim(adapter, realCommandPath, options.pathValue ?? process.env['PATH'] ?? '')
  }

  if (extname(realCommandPath).toLowerCase() !== '.exe') return undefined
  return {
    adapterId: adapter.id,
    displayName: adapter.displayName,
    commandPath: realCommandPath,
    executablePath: realCommandPath,
    prefixArguments: [],
    version: 'Unavailable without executing the CLI',
    versionSource: 'unavailable-without-execution',
    networkMode: adapter.networkMode,
    launchable: true
  }
}

async function detectOne(
  adapter: CodeCliAdapter,
  directories: readonly string[]
): Promise<DetectedCodeCli | undefined> {
  for (const directory of directories) {
    for (const commandName of adapter.commandNames) {
      for (const extension of ['.exe', '.cmd', '.bat']) {
        const commandPath = join(directory, commandName + extension)
        if (!(await isFile(commandPath))) continue
        const detected = await detectCodeCliAtPath(adapter, commandPath, {
          platform: 'win32',
          pathValue: directories.join(delimiter)
        })
        if (detected) return detected
      }
    }
  }
  return undefined
}

async function resolveNpmShim(
  adapter: CodeCliAdapter,
  shimPath: string,
  pathValue: string
): Promise<DetectedCodeCli | undefined> {
  const packageRoot = await findNpmPackageRoot(dirname(shimPath), adapter.npmPackageName ?? '')
  if (!packageRoot) return undefined

  let manifestContents: string
  try {
    manifestContents = await readFile(join(packageRoot, 'package.json'), 'utf8')
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
  let manifest: PackageManifest
  try {
    manifest = JSON.parse(manifestContents) as PackageManifest
  } catch (error) {
    throw new Error(`The npm package manifest for ${adapter.displayName} is invalid JSON.`, {
      cause: error
    })
  }
  if (
    manifest.name !== adapter.npmPackageName ||
    typeof manifest.version !== 'string' ||
    !manifest.version
  ) {
    return undefined
  }

  const scriptPath = getBinScript(manifest.bin, adapter.npmBinName ?? '')
  if (!scriptPath) return undefined

  let realPackageRoot: string
  let realScriptPath: string
  try {
    realPackageRoot = await realpath(packageRoot)
    realScriptPath = await realpath(join(packageRoot, scriptPath))
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
  if (!isPathInside(realPackageRoot, realScriptPath) || !(await isFile(realScriptPath)))
    return undefined

  const nodePath = await findOnPath('node.exe', pathValue)
  if (!nodePath) return undefined
  let realNodePath: string
  try {
    realNodePath = await realpath(nodePath)
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }

  return {
    adapterId: adapter.id,
    displayName: adapter.displayName,
    commandPath: shimPath,
    executablePath: realNodePath,
    prefixArguments: [realScriptPath],
    version: manifest.version,
    versionSource: 'package.json',
    networkMode: adapter.networkMode,
    launchable: true
  }
}

async function findNpmPackageRoot(
  shimDirectory: string,
  packageName: string
): Promise<string | undefined> {
  const candidates = new Set<string>()
  let current = resolve(shimDirectory)
  const root = parse(current).root
  while (current !== root) {
    if (current.toLowerCase().endsWith(`${sep}node_modules${sep}.bin`.toLowerCase())) {
      candidates.add(join(dirname(current), packageName))
    }
    candidates.add(join(current, 'node_modules', packageName))
    current = dirname(current)
  }
  candidates.add(join(root, 'node_modules', packageName))

  for (const candidate of candidates) {
    if (await isFile(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

function getBinScript(bin: unknown, binName: string): string | undefined {
  if (typeof bin === 'string') return bin
  if (!bin || typeof bin !== 'object' || Array.isArray(bin)) return undefined
  const entry = (bin as Record<string, unknown>)[binName]
  return typeof entry === 'string' ? entry : undefined
}

async function findOnPath(fileName: string, pathValue: string): Promise<string | undefined> {
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, fileName)
    if (await isFile(candidate)) return candidate
  }
  return undefined
}

async function isFile(path: string): Promise<boolean> {
  try {
    await access(path)
    return (await stat(path)).isFile()
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

function isPathInside(root: string, target: string): boolean {
  const relativePath = win32.relative(root.toLowerCase(), target.toLowerCase())
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${win32.sep}`) &&
      !win32.isAbsolute(relativePath))
  )
}
