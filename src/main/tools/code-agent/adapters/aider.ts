import type { CodeCliAdapter } from '../cli-adapter'

const aiderAdapter: CodeCliAdapter = Object.freeze({
  id: 'aider',
  displayName: 'Aider',
  commandNames: ['aider'],
  networkMode: 'configuration-dependent',
  buildArguments: (userMessage) => ['--message', userMessage]
})

export default aiderAdapter
