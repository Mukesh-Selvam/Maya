import { createNpmCliAdapter } from '../cli-adapter'

const claudeCodeAdapter = createNpmCliAdapter({
  id: 'claude-code',
  displayName: 'Claude Code',
  commandNames: ['claude'],
  npmPackageName: '@anthropic-ai/claude-code',
  npmBinName: 'claude',
  networkMode: 'network-required',
  buildArguments: (userMessage) => ['-p', userMessage]
})

export default claudeCodeAdapter
