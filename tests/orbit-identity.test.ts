import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PINNED_LAUNCHER_SHA256 } from '../src/main/tools/code-agent/process-runner'
import { PINNED_VOICE_HELPER_SHA256 } from '../src/main/voice/voice-capture'

const root = process.cwd()
const formerName = String.fromCharCode(109, 97, 121, 97)
const historyStart = '<!-- LEGACY_PRODUCT_NAME_HISTORY_BEGIN -->'
const historyEnd = '<!-- LEGACY_PRODUCT_NAME_HISTORY_END -->'

describe('ORBIT product identity', () => {
  it('uses the ORBIT package, app, window, tray, and About identities', () => {
    const packageJson = readFileSync(join(root, 'package.json'), 'utf8')
    const builderConfig = readFileSync(join(root, 'electron-builder.yml'), 'utf8')
    const mainProcess = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const settingsScreen = readFileSync(
      join(root, 'src/renderer/src/components/Settings.tsx'),
      'utf8'
    )

    expect(packageJson).toContain('"name": "orbit"')
    expect(builderConfig).toContain('appId: com.mukesh.orbit')
    expect(builderConfig).toContain('productName: ORBIT')
    expect(mainProcess).toContain("title: 'ORBIT'")
    expect(mainProcess).toContain("app.setName('ORBIT')")
    expect(mainProcess).toContain("tray.setToolTip('ORBIT')")
    expect(mainProcess).toContain("{ label: 'Open ORBIT'")
    expect(settingsScreen).toContain('One Core. Infinite Intelligence.')
  })

  it('keeps the former product name only in frozen files and the history entry', () => {
    const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8'
    })
      .split(/\r?\n/)
      .filter((path) => path.length > 0 && existsSync(join(root, path)))

    for (const path of paths) {
      const normalizedPath = path.replaceAll('\\', '/')
      if (isFrozenPath(normalizedPath)) continue
      expect(normalizedPath.toLowerCase(), normalizedPath).not.toContain(formerName)

      let contents = readFileSync(join(root, path), 'utf8')
      if (normalizedPath === 'docs/DECISIONS.md') {
        const start = contents.indexOf(historyStart)
        const end = contents.indexOf(historyEnd)
        expect(start).toBeGreaterThanOrEqual(0)
        expect(end).toBeGreaterThan(start)
        contents =
          contents.slice(0, start) +
          contents.slice(end + historyEnd.length)
      }
      expect(contents.toLowerCase(), normalizedPath).not.toContain(formerName)
    }
  })

  it('keeps each committed helper pin synchronized with the main-process pin', () => {
    expect(readFileSync(join(root, 'src/native/launcher/pinned.sha256'), 'utf8').trim()).toBe(
      PINNED_LAUNCHER_SHA256
    )
    expect(readFileSync(join(root, 'src/native/voice/pinned.sha256'), 'utf8').trim()).toBe(
      PINNED_VOICE_HELPER_SHA256
    )
  })
})

function isFrozenPath(path: string): boolean {
  const fileName = path.split('/').at(-1) ?? ''
  return (
    path === 'src/main/brain/intent-router.ts' ||
    (path.startsWith('tests/fixtures/routing-') && path.endsWith('.json')) ||
    fileName.startsWith('routing-eval')
  )
}
