export type CodeCliNetworkMode = 'offline-capable' | 'configuration-dependent' | 'network-required'

export interface CodeCliAdapter {
  readonly id: string
  readonly displayName: string
  readonly commandNames: readonly string[]
  readonly npmPackageName?: string
  readonly npmBinName?: string
  readonly networkMode: CodeCliNetworkMode
  buildArguments(userMessage: string): string[]
}

export interface DetectedCodeCli {
  adapterId: string
  displayName: string
  commandPath: string
  executablePath: string
  prefixArguments: string[]
  version: string
  versionSource: 'package.json' | 'unavailable-without-execution'
  networkMode: CodeCliNetworkMode
  launchable: boolean
  unavailableReason?: string
}

export interface CodeCliInvocation {
  adapterId: string
  executablePath: string
  args: string[]
  networkMode: CodeCliNetworkMode
}

export function createNpmCliAdapter(
  definition: Omit<CodeCliAdapter, 'npmPackageName' | 'npmBinName'> & {
    npmPackageName: string
    npmBinName: string
  }
): CodeCliAdapter {
  return Object.freeze({ ...definition })
}

export function buildCodeCliInvocation(
  adapter: CodeCliAdapter,
  detected: DetectedCodeCli,
  userMessage: string
): CodeCliInvocation {
  if (detected.adapterId !== adapter.id || !detected.launchable) {
    throw new Error('The detected CLI is not launchable by this adapter.')
  }
  if (!userMessage.trim() || userMessage.length > 32_000 || userMessage.includes('\0')) {
    throw new Error('The Code Agent prompt must be non-empty and at most 32,000 characters.')
  }

  const args = [...detected.prefixArguments, ...adapter.buildArguments(userMessage)]
  if (args.some((argument) => argument.includes('\0'))) {
    throw new Error('CLI arguments cannot contain NUL characters.')
  }

  return {
    adapterId: adapter.id,
    executablePath: detected.executablePath,
    args,
    networkMode: adapter.networkMode
  }
}
