import { createNpmCliAdapter } from '../cli-adapter'

const codexAdapter = createNpmCliAdapter({
  id: 'codex',
  displayName: 'OpenAI Codex CLI',
  commandNames: ['codex'],
  npmPackageName: '@openai/codex',
  npmBinName: 'codex',
  networkMode: 'network-required',
  buildArguments: (userMessage) => ['exec', userMessage]
})

export default codexAdapter
