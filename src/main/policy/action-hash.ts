import { createHash, timingSafeEqual } from 'node:crypto'

export interface ActionHashInput {
  toolId: string
  actionId: string
  taskId: string
  params: unknown
  approvalDetails?: string
}

function canonicalize(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Action parameters must contain finite numbers.')
    return JSON.stringify(value)
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError('Action parameters cannot be circular.')
    ancestors.add(value)
    const result = `[${Array.from(value, (item) => canonicalize(item, ancestors)).join(',')}]`
    ancestors.delete(value)
    return result
  }

  if (typeof value === 'object') {
    if (ancestors.has(value)) throw new TypeError('Action parameters cannot be circular.')
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Action parameters must contain plain objects.')
    }

    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError('Action parameters cannot contain symbol keys.')
    }

    ancestors.add(value)
    const result = `{${keys
      .map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (!descriptor || !('value' in descriptor)) {
          throw new TypeError('Action parameters cannot contain accessor properties.')
        }
        return `${JSON.stringify(key)}:${canonicalize(record[key], ancestors)}`
      })
      .join(',')}}`
    ancestors.delete(value)
    return result
  }

  throw new TypeError('Action parameters must be JSON-compatible.')
}

export function createActionHash(input: ActionHashInput): string {
  const canonicalInput = canonicalize({
    actionId: input.actionId,
    params: input.params,
    taskId: input.taskId,
    toolId: input.toolId,
    ...(input.approvalDetails === undefined ? {} : { approvalDetails: input.approvalDetails })
  })

  return createHash('sha256').update(canonicalInput, 'utf8').digest('hex')
}

export function actionHashesEqual(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}
