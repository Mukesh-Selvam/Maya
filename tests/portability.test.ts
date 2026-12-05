import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const TEXT_EXTENSIONS = new Set([
  '.cjs',
  '.css',
  '.html',
  '.json',
  '.md',
  '.mjs',
  '.ps1',
  '.ts',
  '.tsx',
  '.yml',
  '.yaml'
])
const SKIPPED_DIRECTORIES = new Set([
  '.git',
  'build',
  'dist',
  'eval-results',
  'node_modules',
  'out'
])
const HISTORICAL_PATH_FIXTURE_ALLOWLIST = new Set([
  'tests/fixtures/routing-eval.json',
  'tests/fixtures/routing-heldout.json',
  'tests/fixtures/routing-heldout-v2.json',
  'tests/fixtures/routing-heldout-v3.json',
  'tests/fixtures/routing-heldout-v4.json',
  'tests/code-agent/path-policy.test.ts'
])
const MACHINE_SPECIFIC_ABSOLUTE_PATH = /\b[A-Z]:[\\/](?:Users|Documents|Projects)[\\/][^\s"'`]+/gi

function collectTextFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    const entry = statSync(path)
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(name) ? [] : collectTextFiles(path)
    }
    return TEXT_EXTENSIONS.has(name.slice(name.lastIndexOf('.')).toLowerCase()) ? [path] : []
  })
}

describe('portable tracked configuration', () => {
  it('keeps machine-specific absolute paths out of source, docs and tests outside historical fixtures', () => {
    const violations: string[] = []

    for (const path of collectTextFiles(ROOT)) {
      const relativePath = relative(ROOT, path).replaceAll('\\', '/')
      if (HISTORICAL_PATH_FIXTURE_ALLOWLIST.has(relativePath)) continue
      const content = readFileSync(path, 'utf8')
      for (const match of content.matchAll(MACHINE_SPECIFIC_ABSOLUTE_PATH)) {
        const line = content.slice(0, match.index).split(/\r?\n/u).length
        violations.push(`${relativePath}:${line}`)
      }
    }

    expect(violations).toEqual([])
  })
})
