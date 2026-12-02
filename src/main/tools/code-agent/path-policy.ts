import { lstat } from 'node:fs/promises'
import { win32 } from 'node:path'

export const MAX_WINDOWS_PATH_LENGTH = 240
export const MAX_WINDOWS_COMPONENT_LENGTH = 255
const WINDOWS_SHORT_NAME_PATTERN = /^[A-Za-z0-9_$-]{1,6}~[1-9](?:\.[A-Za-z0-9_$-]{0,3})?$/
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i
const UNICODE_PATH_LOOKALIKE_PATTERN =
  /[\u2024\u2044\u2215\u29f5\ufe52\uff0e\uff0f\uff1a\uff3c\uff61]/

export class CodeAgentPathError extends Error {
  constructor(
    readonly reason:
      'invalid_path' | 'path_too_long' | 'reparse_point' | 'outside_workspace' | 'protected_path',
    message: string
  ) {
    super(message)
    this.name = 'CodeAgentPathError'
  }
}

export function normalizeWindowsPath(inputPath: string): string {
  if (!inputPath || inputPath.trim() !== inputPath || inputPath.includes('\0')) {
    throw new CodeAgentPathError(
      'invalid_path',
      'The path is empty or contains invalid whitespace.'
    )
  }
  if (inputPath.startsWith('\\\\') || inputPath.startsWith('//')) {
    throw new CodeAgentPathError('invalid_path', 'UNC and device paths are not allowed.')
  }
  if (/^[A-Za-z]:(?![\\/])/.test(inputPath)) {
    throw new CodeAgentPathError('invalid_path', 'Drive-relative paths are not allowed.')
  }
  if (!/^[A-Za-z]:[\\/]/.test(inputPath)) {
    throw new CodeAgentPathError('invalid_path', 'Paths must be absolute local drive paths.')
  }

  const drive = inputPath.slice(0, 2)
  const pathWithoutDrive = inputPath.slice(2)
  const components = pathWithoutDrive.split(/[\\/]+/).filter(Boolean)
  if (
    components.some(
      (component) =>
        component === '.' ||
        component === '..' ||
        component.includes(':') ||
        /[<>|"?*]/.test(component) ||
        /[. ]$/.test(component) ||
        WINDOWS_SHORT_NAME_PATTERN.test(component) ||
        WINDOWS_RESERVED_NAME_PATTERN.test(component) ||
        UNICODE_PATH_LOOKALIKE_PATTERN.test(component)
    )
  ) {
    throw new CodeAgentPathError(
      'invalid_path',
      'Traversal, alternate data streams, and ambiguous Windows path components are not allowed.'
    )
  }
  if (components.some((component) => component.length > MAX_WINDOWS_COMPONENT_LENGTH)) {
    throw new CodeAgentPathError('path_too_long', 'A path component exceeds the supported limit.')
  }

  const normalized = win32.normalize(`${drive}\\${components.join('\\')}`)
  if (normalized.length > MAX_WINDOWS_PATH_LENGTH) {
    throw new CodeAgentPathError(
      'path_too_long',
      `Windows paths are limited to ${MAX_WINDOWS_PATH_LENGTH} characters for Code Agent workspaces.`
    )
  }
  return normalized
}

export function isWindowsPathInside(rootPath: string, targetPath: string): boolean {
  const root = win32.resolve(rootPath).toLowerCase()
  const target = win32.resolve(targetPath).toLowerCase()
  const relativePath = win32.relative(root, target)
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${win32.sep}`) &&
      !win32.isAbsolute(relativePath))
  )
}

export async function assertNoReparsePointComponents(inputPath: string): Promise<string> {
  const normalized = normalizeWindowsPath(inputPath)
  const parsed = win32.parse(normalized)
  const components = normalized.slice(parsed.root.length).split(win32.sep).filter(Boolean)
  let current = parsed.root

  for (const component of components) {
    current = win32.join(current, component)
    let metadata
    try {
      metadata = await lstat(current)
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code === 'ENOENT') {
        throw new CodeAgentPathError(
          'invalid_path',
          'Every existing path component must be verifiable.'
        )
      }
      throw error
    }
    if (metadata.isSymbolicLink()) {
      throw new CodeAgentPathError('reparse_point', 'Symlinks and junctions are not allowed.')
    }
  }
  return normalized
}

export function assertPathInsideWorkspace(workspacePath: string, candidatePath: string): string {
  const workspace = normalizeWindowsPath(workspacePath)
  const candidate = normalizeWindowsPath(candidatePath)
  if (!isWindowsPathInside(workspace, candidate)) {
    throw new CodeAgentPathError('outside_workspace', 'The path is outside the task workspace.')
  }
  return candidate
}

export function assertNotProtectedPath(
  candidatePath: string,
  protectedRoots: readonly string[]
): void {
  const candidate = normalizeWindowsPath(candidatePath)
  const normalizedRoots = protectedRoots.map(normalizeWindowsPath)
  if (normalizedRoots.some((root) => isWindowsPathInside(root, candidate))) {
    throw new CodeAgentPathError('protected_path', 'The path is protected from Code Agent access.')
  }
}
