import { CodeAgentFakeModeSchema, type CodeAgentFakeMode } from '../../../shared/code-agent'
import type { CodeCliAdapter, DetectedCodeCli } from './cli-adapter'

export const DEV_FAKE_CLI_ADAPTER_ID = 'orbit-dev-fake-cli'

export interface DevFakeCliConfiguration {
  executablePath: string
  sourcePath: string
}

export function isDevFakeCliEnabled(
  isPackaged: boolean,
  devScriptFlag: string | undefined
): boolean {
  return !isPackaged && devScriptFlag === '1'
}

export const DEV_FAKE_CLI_ADAPTER: CodeCliAdapter = Object.freeze({
  id: DEV_FAKE_CLI_ADAPTER_ID,
  displayName: 'Orbit Fake CLI (development)',
  commandNames: [],
  networkMode: 'offline-capable',
  buildArguments: (userMessage: string) =>
    fakeCliArguments(CodeAgentFakeModeSchema.parse(userMessage))
})

export function createDetectedDevFakeCli(executablePath: string): DetectedCodeCli {
  return {
    adapterId: DEV_FAKE_CLI_ADAPTER_ID,
    displayName: DEV_FAKE_CLI_ADAPTER.displayName,
    commandPath: executablePath,
    executablePath,
    prefixArguments: [],
    version: 'development fixture',
    versionSource: 'unavailable-without-execution',
    networkMode: 'offline-capable',
    launchable: true
  }
}

function fakeCliArguments(mode: CodeAgentFakeMode): string[] {
  switch (mode) {
    case 'injection':
      return ['injection']
    case 'flood-10mb':
      return ['flood', '10485760']
    case 'single-line-1mb':
      return ['single-line', '1048576']
    case 'hang':
      return ['hang']
    case 'detached-child':
      return ['spawn-grandchild', 'detached-child-marker.txt']
    case 'write-during-cancel':
      return ['write-loop', 'cancel-during-write.txt']
  }
}
