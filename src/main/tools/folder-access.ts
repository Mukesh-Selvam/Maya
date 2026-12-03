import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { ApprovedFolder } from '../../shared/tools'
import { LocalStore } from '../store/database'

export class FolderAccessError extends Error {
  constructor(
    readonly code: 'permission_denied' | 'path_invalid',
    message: string
  ) {
    super(message)
    this.name = 'FolderAccessError'
  }
}

export class ApprovedFolderAccess {
  constructor(
    private readonly store: LocalStore,
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date()
  ) {}

  add(path: string): ApprovedFolder {
    const canonicalPath = resolve(path)
    const existing = this.store
      .listApprovedFolders()
      .find((folder) => folder.path.toLocaleLowerCase() === canonicalPath.toLocaleLowerCase())
    if (existing) return this.toDto(existing)
    const folder = {
      id: this.createId(),
      label: basename(canonicalPath) || canonicalPath,
      path: canonicalPath,
      addedAt: this.now().toISOString()
    }
    this.store.addApprovedFolder(folder)
    return folder
  }

  list(): ApprovedFolder[] {
    return this.store.listApprovedFolders().map((folder) => this.toDto(folder))
  }

  remove(folderId: string): void {
    this.store.removeApprovedFolder(folderId)
  }

  async assertPathAllowed(inputPath: string): Promise<string> {
    if (!inputPath.trim() || !isAbsolute(inputPath)) {
      throw new FolderAccessError('path_invalid', 'File paths must be absolute.')
    }

    let canonicalTarget: string
    try {
      canonicalTarget = await realpath(inputPath)
      const targetStat = await stat(canonicalTarget)
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        throw new FolderAccessError('path_invalid', 'Only regular files and folders are supported.')
      }
    } catch (error) {
      if (error instanceof FolderAccessError) throw error
      throw new FolderAccessError('path_invalid', 'The requested path does not exist.')
    }

    for (const folder of this.store.listApprovedFolders()) {
      let canonicalRoot: string
      try {
        canonicalRoot = await realpath(folder.path)
      } catch {
        continue
      }
      if (isInside(canonicalRoot, canonicalTarget)) return canonicalTarget
    }

    throw new FolderAccessError(
      'permission_denied',
      'This path is outside Orbit’s approved folders. Approve its folder in Settings first.'
    )
  }

  async isPathAllowed(inputPath: string): Promise<boolean> {
    try {
      await this.assertPathAllowed(inputPath)
      return true
    } catch (error) {
      if (error instanceof FolderAccessError) return false
      throw error
    }
  }

  private toDto(folder: {
    id: string
    label: string
    path: string
    addedAt: string
  }): ApprovedFolder {
    return {
      id: folder.id,
      label: folder.label,
      path: folder.path,
      addedAt: folder.addedAt
    }
  }
}

function isInside(root: string, target: string): boolean {
  const pathFromRoot = relative(root, target)
  return (
    pathFromRoot === '' ||
    (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
  )
}
