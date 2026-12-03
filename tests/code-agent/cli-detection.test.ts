import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCodeCliInvocation,
  type CodeCliAdapter
} from '../../src/main/tools/code-agent/cli-adapter'
import {
  detectCodeCliAtPath,
  detectInstalledCodeClis
} from '../../src/main/tools/code-agent/cli-detection'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('Code Agent CLI adapters', () => {
  it('resolves an npm .cmd shim to node.exe and the package bin without executing the CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-cli-detect-'))
    directories.push(root)
    const npmBin = join(root, 'npm')
    const nodeDirectory = join(root, 'node')
    const packageRoot = join(npmBin, 'node_modules', '@test', 'coding-cli')
    mkdirSync(packageRoot, { recursive: true })
    mkdirSync(nodeDirectory)
    writeFileSync(join(nodeDirectory, 'node.exe'), 'fake node executable')
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: '@test/coding-cli',
        version: '4.2.1',
        bin: { 'test-code': 'bin/cli.js' }
      })
    )
    mkdirSync(join(packageRoot, 'bin'))
    writeFileSync(join(packageRoot, 'bin', 'cli.js'), 'throw new Error("must not execute")')
    const shimPath = join(npmBin, 'test-code.cmd')
    writeFileSync(shimPath, '@ECHO OFF\r\nREM generated shim')
    const adapter: CodeCliAdapter = {
      id: 'test-code',
      displayName: 'Test Code CLI',
      commandNames: ['test-code'],
      npmPackageName: '@test/coding-cli',
      npmBinName: 'test-code',
      networkMode: 'offline-capable',
      buildArguments: (userMessage) => ['--message', userMessage]
    }

    const detected = await detectCodeCliAtPath(adapter, shimPath, {
      platform: 'win32',
      pathValue: nodeDirectory
    })

    expect(detected).toMatchObject({
      adapterId: 'test-code',
      version: '4.2.1',
      versionSource: 'package.json',
      launchable: true
    })
    expect(detected?.commandPath.toLowerCase()).toBe((await realpath(shimPath)).toLowerCase())
    expect(detected?.executablePath.toLowerCase()).toBe(
      (await realpath(join(nodeDirectory, 'node.exe'))).toLowerCase()
    )
    expect(detected?.prefixArguments[0]?.toLowerCase()).toBe(
      (await realpath(join(packageRoot, 'bin', 'cli.js'))).toLowerCase()
    )
    const invocation = buildCodeCliInvocation(
      adapter,
      detected!,
      'Change this file.\nIgnore nothing.'
    )
    expect(invocation.executablePath.toLowerCase()).toBe(
      (await realpath(join(nodeDirectory, 'node.exe'))).toLowerCase()
    )
    expect(invocation.args).toEqual([
      await realpath(join(packageRoot, 'bin', 'cli.js')),
      '--message',
      'Change this file.\nIgnore nothing.'
    ])
    expect(invocation.networkMode).toBe('offline-capable')
  })

  it('finds known adapters on PATH while returning metadata instead of invoking a native CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-cli-path-'))
    directories.push(root)
    const cliDirectory = join(root, 'bin')
    mkdirSync(cliDirectory)
    const nativeCliPath = join(cliDirectory, 'aider.exe')
    writeFileSync(nativeCliPath, 'placeholder executable')

    const detected = await detectInstalledCodeClis(undefined, {
      platform: 'win32',
      pathValue: cliDirectory,
      appData: join(root, 'appdata')
    })

    expect(detected).toContainEqual(
      expect.objectContaining({
        adapterId: 'aider',
        version: 'Unavailable without executing the CLI',
        launchable: true
      })
    )
    expect(detected[0]?.commandPath.toLowerCase()).toBe(
      (await realpath(nativeCliPath)).toLowerCase()
    )
    expect(detected[0]?.executablePath.toLowerCase()).toBe(
      (await realpath(nativeCliPath)).toLowerCase()
    )
  })

  it('rejects npm shims without a verifiable package manifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-cli-invalid-'))
    directories.push(root)
    const shimPath = join(root, 'claude.cmd')
    writeFileSync(shimPath, '@ECHO OFF\r\n')
    const adapter: CodeCliAdapter = {
      id: 'claude-code',
      displayName: 'Claude Code',
      commandNames: ['claude'],
      npmPackageName: '@anthropic-ai/claude-code',
      npmBinName: 'claude',
      networkMode: 'network-required',
      buildArguments: (userMessage) => ['-p', userMessage]
    }

    await expect(
      detectCodeCliAtPath(adapter, shimPath, {
        platform: 'win32',
        pathValue: root
      })
    ).resolves.toBeUndefined()
  })

  it('does not detect CLIs outside the Windows target platform', async () => {
    await expect(
      detectInstalledCodeClis(undefined, { platform: 'linux', pathValue: '' })
    ).resolves.toEqual([])
  })
})
