import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { link, realpath, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { drainTestOperations, removeDirectoryWithRetry, trackAsyncMethods } from './test-cleanup'
import {
  containsSecretPattern,
  CodeAgentWorkspaceError,
  CodeAgentWorkspaceManager,
  readSourceFileSafely
} from '../../src/main/tools/code-agent/workspace-manager'

const temporaryDirectories: string[] = []

afterEach(async () => {
  let drainError: unknown
  try {
    await drainTestOperations()
  } catch (error) {
    drainError = error
  }
  const cleanupErrors: unknown[] = []
  for (const directory of temporaryDirectories.splice(0)) {
    try {
      await removeDirectoryWithRetry(directory)
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (drainError || cleanupErrors.length > 0) {
    throw new AggregateError(
      [drainError, ...cleanupErrors].filter((error) => error !== undefined),
      'Workspace integration test cleanup failed.'
    )
  }
})

describe('Code Agent workspace manager', { timeout: 60_000 }, () => {
  it('copies allowlisted, gitignore-aware source and reports secret exclusions', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(join(source, 'src'), { recursive: true })
    mkdirSync(join(source, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(source, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(source, 'generated'))
    writeFileSync(join(source, '.gitignore'), 'node_modules/\ngenerated/\n*.tmp\n')
    writeFileSync(join(source, 'README.md'), 'A safe project readme.')
    writeFileSync(join(source, 'src', 'index.ts'), 'export const value = 1\n')
    writeFileSync(join(source, 'src', 'local.env'), 'not copied')
    writeFileSync(join(source, '.env.local'), 'ORBIT_API_KEY=planted-secret-marker')
    writeFileSync(join(source, '.envrc'), 'export ORBIT_TOKEN=planted-secret-marker')
    writeFileSync(join(source, '.npmrc'), '//registry.example/:_authToken=planted-secret-marker')
    writeFileSync(join(source, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----')
    writeFileSync(join(source, 'signing.pfx'), 'certificate material')
    writeFileSync(
      join(source, 'application_default_credentials.json'),
      '{"client_email":"service-account@example.invalid"}'
    )
    writeFileSync(join(source, 'config.json'), '{"api_key":"planted-secret-marker-0123456789"}')
    writeFileSync(join(source, '.git', 'config'), '[core]\nhooksPath=hooks')
    writeFileSync(join(source, '.git', 'hooks', 'post-checkout'), 'echo hook')
    writeFileSync(join(source, 'ignored.tmp'), 'ignored')
    writeFileSync(join(source, 'node_modules', 'pkg', 'index.js'), 'ignored')
    writeFileSync(join(source, 'generated', 'bundle.js'), 'ignored')
    writeFileSync(join(source, 'program.exe'), 'binary executable')

    const manager = createManager(root)
    const workspace = await manager.createWorkspace(source)
    const copiedReadme = join(workspace.path, 'README.md')
    const excluded = new Map(workspace.excluded.map((entry) => [entry.path, entry.reason]))

    expect(readFileSync(copiedReadme, 'utf8')).toBe('A safe project readme.')
    expect(readFileSync(join(workspace.path, 'src', 'index.ts'), 'utf8')).toContain('value')
    expect(workspace.copiedFiles).toBe(3)
    expect(excluded.get('.env.local')).toBe('secret-looking-name')
    expect(excluded.get('.envrc')).toBe('secret-looking-name')
    expect(excluded.get('.npmrc')).toBe('secret-looking-name')
    expect(excluded.get('id_rsa')).toBe('secret-looking-name')
    expect(excluded.get('signing.pfx')).toBe('secret-looking-name')
    expect(excluded.get('application_default_credentials.json')).toBe('secret-looking-name')
    expect(containsSecretPattern('{"api_key":"planted-secret-marker-0123456789"}')).toBe(true)
    expect([...excluded.entries()]).toContainEqual(['config.json', 'secret-pattern'])
    expect(excluded.get('.git')).toBe('git-metadata')
    expect(excluded.get('ignored.tmp')).toBe('gitignored')
    expect(excluded.get('node_modules')).toBe('gitignored')
    expect(excluded.get('generated')).toBe('gitignored')
    expect(excluded.get('program.exe')).toBe('not-allowlisted')
    expect(workspace.excluded.some((entry) => entry.path.includes('post-checkout'))).toBe(false)
    expect(readFileSync(copiedReadme, 'utf8')).not.toContain('planted-secret-marker')
    await manager.releaseTask(workspace.taskId)
  })

  it('does not let .gitignore negation rules re-include secret files', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, '.gitignore'), '!.env\n!*.pem\n')
    writeFileSync(join(source, '.env'), 'ORBIT_API_KEY=planted-secret-marker')
    writeFileSync(join(source, 'signing.pem'), '-----BEGIN PRIVATE KEY-----')

    const workspace = await createManager(root).createWorkspace(source)
    const excluded = new Map(workspace.excluded.map((entry) => [entry.path, entry.reason]))

    expect(excluded.get('.env')).toBe('secret-looking-name')
    expect(excluded.get('signing.pem')).toBe('secret-looking-name')
    await expect(
      import('node:fs/promises').then(({ access }) => access(join(workspace.path, '.env')))
    ).rejects.toThrow()
    await expect(
      import('node:fs/promises').then(({ access }) => access(join(workspace.path, 'signing.pem')))
    ).rejects.toThrow()
  })

  it('excludes symlink and junction entries without following them', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    mkdirSync(source)
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'outside secret')
    await symlink(outside, join(source, 'junction'), 'junction')

    const workspace = await createManager(root).createWorkspace(source)
    expect(workspace.excluded).toContainEqual({ path: 'junction', reason: 'reparse-point' })
    expect(() => readFileSync(join(workspace.path, 'junction', 'secret.txt'))).toThrow()
  })

  it('enforces per-workspace file and byte limits before returning a workspace', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'readme.md'), '12345')
    const manager = createManager(root, {
      limits: { maxWorkspaceBytes: 4 }
    })

    await expect(manager.createWorkspace(source)).rejects.toMatchObject<
      Partial<CodeAgentWorkspaceError>
    >({ reason: 'disk_limit' })
    expect(
      await import('node:fs/promises').then(({ readdir }) => readdir(join(root, 'tasks')))
    ).toEqual([])
  })

  it('enforces concurrent task limits and releases the reservation explicitly', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    const manager = createManager(root, { limits: { maxConcurrentTasks: 1 } })
    const first = await manager.createWorkspace(source)

    await expect(manager.createWorkspace(source)).rejects.toMatchObject<
      Partial<CodeAgentWorkspaceError>
    >({ reason: 'task_limit' })
    await manager.releaseTask(first.taskId)
    await expect(manager.createWorkspace(source)).resolves.toMatchObject({
      copiedFiles: 1
    })
  })

  it('cleans orphaned task workspaces only under the controlled root', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    const owner = createManager(root, { instanceId: 'old-instance' })
    const orphan = await owner.createWorkspace(source)
    const restarted = createManager(root, {
      instanceId: 'new-instance',
      limits: { retentionMs: 1 }
    })

    await expect(restarted.initialize()).resolves.toBeUndefined()
    expect(() => readFileSync(join(orphan.path, 'README.md'), 'utf8')).toThrow()
  })

  it('removes finished workspaces after their configured retention period', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    let currentTime = new Date('2026-01-01T00:00:00.000Z')
    const manager = createManager(root, {
      now: () => currentTime,
      limits: { retentionMs: 1_000 }
    })
    const workspace = await manager.createWorkspace(source)
    await manager.releaseTask(workspace.taskId)
    currentTime = new Date('2026-01-01T00:00:02.000Z')

    await expect(manager.cleanupExpiredWorkspaces()).resolves.toEqual([workspace.taskId])
    expect(() => readFileSync(join(workspace.path, 'README.md'), 'utf8')).toThrow()
  })

  it('refuses orphan cleanup of a workspace whose junction resolves outside the task root', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    mkdirSync(source)
    mkdirSync(outside)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    writeFileSync(join(outside, 'canary.txt'), 'must survive')
    const owner = createManager(root, { instanceId: 'owner-instance' })
    const workspace = await owner.createWorkspace(source)
    await symlink(outside, join(workspace.path, 'external-junction'), 'junction')
    const reloaded = createManager(root, { instanceId: 'new-instance' })

    await expect(reloaded.cleanupOrphanedWorkspaces()).rejects.toMatchObject<
      Partial<CodeAgentWorkspaceError>
    >({ reason: 'workspace_invalid' })
    expect(existsSync(outside)).toBe(true)
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('must survive')
    expect(readFileSync(join(workspace.path, 'README.md'), 'utf8')).toBe('Safe.')
  })

  it('refuses retention cleanup of a workspace whose junction resolves outside the task root', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    mkdirSync(source)
    mkdirSync(outside)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    writeFileSync(join(outside, 'canary.txt'), 'must survive')
    let currentTime = new Date('2026-01-01T00:00:00.000Z')
    const manager = createManager(root, {
      now: () => currentTime,
      limits: { retentionMs: 1_000 }
    })
    const workspace = await manager.createWorkspace(source)
    await manager.releaseTask(workspace.taskId)
    await symlink(outside, join(workspace.path, 'external-junction'), 'junction')
    currentTime = new Date('2026-01-01T00:00:02.000Z')

    await expect(manager.cleanupExpiredWorkspaces()).rejects.toMatchObject<
      Partial<CodeAgentWorkspaceError>
    >({ reason: 'workspace_invalid' })
    expect(existsSync(outside)).toBe(true)
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('must survive')
    expect(readFileSync(join(workspace.path, 'README.md'), 'utf8')).toBe('Safe.')
  })

  it('rejects a validated file redirected through a junction before it is opened', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    const sourceDirectory = join(source, 'victim-dir')
    const movedDirectory = join(source, 'original-dir')
    mkdirSync(source)
    mkdirSync(sourceDirectory)
    mkdirSync(outside)
    const filePath = join(sourceDirectory, 'victim.txt')
    writeFileSync(filePath, 'safe source content')
    writeFileSync(join(outside, 'victim.txt'), 'outside canary content')

    await expect(
      readSourceFileSafely(filePath, source, async () => {
        await rename(sourceDirectory, movedDirectory)
        await symlink(outside, sourceDirectory, 'junction')
      })
    ).rejects.toThrow()
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('outside canary content')
  })

  it('rejects hard links and junctions in the finished workspace re-walk', async () => {
    const root = await createRoots()
    const source = join(root, 'source')
    const outside = join(root, 'outside')
    mkdirSync(source)
    mkdirSync(outside)
    writeFileSync(join(source, 'README.md'), 'Safe.')
    writeFileSync(join(outside, 'canary.txt'), 'must survive')
    const manager = createManager(root)
    const workspace = await manager.createWorkspace(source)
    await link(join(outside, 'canary.txt'), join(workspace.path, 'hardlink.txt'))

    await expect(manager.assertWorkspaceWithinLimits(workspace.taskId)).rejects.toMatchObject<
      Partial<CodeAgentWorkspaceError>
    >({ reason: 'workspace_invalid' })
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('must survive')
  })
})

async function createRoots(): Promise<string> {
  const root = await realpath(mkdtempSync(join(tmpdir(), 'orbit-code-workspace-')))
  temporaryDirectories.push(root)
  mkdirSync(join(root, 'tasks'))
  mkdirSync(join(root, 'app'))
  return root
}

function createManager(
  root: string,
  options: {
    instanceId?: string
    limits?: ConstructorParameters<typeof CodeAgentWorkspaceManager>[0]['limits']
    now?: () => Date
  } = {}
): CodeAgentWorkspaceManager {
  return trackAsyncMethods(
    new CodeAgentWorkspaceManager({
      rootPath: join(root, 'tasks'),
      applicationRoot: join(root, 'app'),
      protectedRoots: [],
      ...options
    }),
    [
      'initialize',
      'createWorkspace',
      'releaseTask',
      'cleanupOrphanedWorkspaces',
      'cleanupExpiredWorkspaces',
      'assertWorkspaceWithinLimits'
    ]
  )
}
