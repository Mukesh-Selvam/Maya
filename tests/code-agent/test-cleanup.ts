import { rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const pendingOperations = new Set<Promise<unknown>>()

export function trackTestOperation<T>(operation: Promise<T>): Promise<T> {
  pendingOperations.add(operation)
  void operation.then(
    () => pendingOperations.delete(operation),
    () => pendingOperations.delete(operation)
  )
  void operation.catch(() => undefined)
  return operation
}

export function trackAsyncMethods<T extends object>(
  instance: T,
  methodNames: readonly (keyof T)[]
): T {
  const methods = new Set<PropertyKey>(methodNames)
  return new Proxy(instance, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== 'function' || !methods.has(property)) return value
      return (...args: unknown[]) => trackTestOperation(Promise.resolve(value.apply(target, args)))
    }
  })
}

export async function drainTestOperations(): Promise<void> {
  const errors: unknown[] = []
  while (pendingOperations.size > 0) {
    const results = await Promise.allSettled([...pendingOperations])
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason)
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'An asynchronous test operation failed during cleanup.')
  }
}

export async function removeDirectoryWithRetry(path: string): Promise<void> {
  const maxAttempts = 8
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 0 })
      return
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === maxAttempts - 1) throw error
      await delay(Math.min(25 * 2 ** attempt, 500))
    }
  }
}
