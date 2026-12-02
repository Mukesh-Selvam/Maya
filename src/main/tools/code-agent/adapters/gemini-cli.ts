import { createNpmCliAdapter } from '../cli-adapter'

const geminiCliAdapter = createNpmCliAdapter({
  id: 'gemini-cli',
  displayName: 'Gemini CLI',
  commandNames: ['gemini'],
  npmPackageName: '@google/gemini-cli',
  npmBinName: 'gemini',
  networkMode: 'network-required',
  buildArguments: (userMessage) => ['-p', userMessage]
})

export default geminiCliAdapter
