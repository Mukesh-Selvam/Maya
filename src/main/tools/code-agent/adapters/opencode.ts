import { createNpmCliAdapter } from '../cli-adapter'

const opencodeAdapter = createNpmCliAdapter({
  id: 'opencode',
  displayName: 'OpenCode',
  commandNames: ['opencode'],
  npmPackageName: 'opencode-ai',
  npmBinName: 'opencode',
  networkMode: 'configuration-dependent',
  buildArguments: (userMessage) => ['run', userMessage]
})

export default opencodeAdapter
