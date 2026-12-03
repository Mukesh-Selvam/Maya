import { describe, expect, it } from 'vitest'
import { buildCodeCliInvocation } from '../../src/main/tools/code-agent/cli-adapter'
import {
  createDetectedDevFakeCli,
  DEV_FAKE_CLI_ADAPTER,
  isDevFakeCliEnabled
} from '../../src/main/tools/code-agent/dev-fake-cli'

describe('development fake CLI', () => {
  it('is enabled only for the explicit unpackaged dev script', () => {
    expect(isDevFakeCliEnabled(true, '1')).toBe(false)
    expect(isDevFakeCliEnabled(false, undefined)).toBe(false)
    expect(isDevFakeCliEnabled(false, '1')).toBe(true)
  })

  it('maps every selectable mode to fixed argument-array entries', () => {
    const detected = createDetectedDevFakeCli('C:\\Orbit\\OrbitFakeCodeAgentCli.exe')
    const invocationFor = (mode: string): string[] =>
      buildCodeCliInvocation(DEV_FAKE_CLI_ADAPTER, detected, mode).args

    expect(invocationFor('injection')).toEqual(['injection'])
    expect(invocationFor('flood-10mb')).toEqual(['flood', '10485760'])
    expect(invocationFor('single-line-1mb')).toEqual(['single-line', '1048576'])
    expect(invocationFor('hang')).toEqual(['hang'])
    expect(invocationFor('detached-child')).toEqual([
      'spawn-grandchild',
      'detached-child-marker.txt'
    ])
    expect(invocationFor('write-during-cancel')).toEqual(['write-loop', 'cancel-during-write.txt'])
    expect(() => invocationFor('--arbitrary-argument')).toThrow()
  })
})
