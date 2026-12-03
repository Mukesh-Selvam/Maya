import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertNoReparsePointComponents,
  assertNotProtectedPath,
  assertPathInsideWorkspace,
  normalizeWindowsPath
} from '../../src/main/tools/code-agent/path-policy'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('Code Agent Windows path policy', () => {
  it.each([
    ['UNC paths', String.raw`\\server\share\repo`],
    ['extended device paths', String.raw`\\?\C:\repo`],
    ['device namespace paths', String.raw`\\.\C:\repo`],
    ['drive-relative paths', String.raw`C:repo\file.ts`],
    ['parent traversal', String.raw`C:\repo\..\outside\file.ts`],
    ['alternate data streams', String.raw`C:\repo\file.ts:secret`],
    ['short 8.3 path aliases', String.raw`C:\PROGRA~1\Orbit\config.json`],
    ['trailing dots', String.raw`C:\repo\name.`],
    ['trailing spaces', String.raw`C:\repo\name `],
    ['reserved device names', String.raw`C:\repo\NUL.txt`],
    ['reserved device names with case variants', String.raw`C:\repo\cOm1.log`],
    ['Unicode fullwidth slash lookalikes', 'C:\\repo\\folder／file.txt'],
    ['Unicode fullwidth dot lookalikes', 'C:\\repo\\．．\\file.txt'],
    ['Unicode fullwidth colon lookalikes', 'C:\\repo\\name：stream'],
    ['overlong paths', `C:\\repo\\${'a'.repeat(240)}\\file.ts`]
  ])('rejects %s', (_description, path) => {
    expect(() => normalizeWindowsPath(path)).toThrow()
  })

  it('normalizes mixed slashes and checks protected roots case-insensitively', () => {
    expect(normalizeWindowsPath(String.raw`C:/Orbit\Tasks/task\src/index.ts`)).toBe(
      String.raw`C:\Orbit\Tasks\task\src\index.ts`
    )
    expect(() =>
      assertPathInsideWorkspace(
        String.raw`C:\Orbit\Tasks\task`,
        String.raw`C:\Orbit\Tasks\other\file.ts`
      )
    ).toThrow('outside the task workspace')
    expect(() =>
      assertNotProtectedPath(String.raw`c:\users\PERSON\.SSH\id_ed25519`, [
        String.raw`C:\Users\person\.ssh`
      ])
    ).toThrow('protected')
  })

  it('rejects junctions during real-path validation without requiring Developer Mode', async () => {
    const root = await realpath(mkdtempSync(join(tmpdir(), 'orbit-path-links-')))
    temporaryDirectories.push(root)
    const target = join(root, 'target')
    const link = join(root, 'junction')
    writeFileSync(join(root, 'marker.txt'), 'parent')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(target)
    await symlink(target, link, 'junction')

    await expect(assertNoReparsePointComponents(link)).rejects.toMatchObject({
      reason: 'reparse_point'
    })
  })
})
