import { afterAll, afterEach, beforeEach } from 'vitest'

type ConsoleArgs = Parameters<typeof console.error>

const originalConsoleError = console.error
const originalConsoleWarn = console.warn
let unexpectedMessages: string[] = []

const stringifyArguments = (args: ConsoleArgs): string =>
  args.map((value) => (typeof value === 'string' ? value : String(value))).join(' ')

console.error = (...args: ConsoleArgs): void => {
  unexpectedMessages.push(`console.error: ${stringifyArguments(args)}`)
}

console.warn = (...args: ConsoleArgs): void => {
  unexpectedMessages.push(`console.warn: ${stringifyArguments(args)}`)
}

beforeEach(() => {
  unexpectedMessages = []
})

afterEach(() => {
  if (unexpectedMessages.length > 0) {
    throw new Error(`Unexpected console output:\n${unexpectedMessages.join('\n')}`)
  }
})

afterAll(() => {
  console.error = originalConsoleError
  console.warn = originalConsoleWarn
})
