import { randomUUID } from 'node:crypto'
import { BrainMemoryEntrySchema, type BrainMemoryEntry } from '../../shared/brain'
import type { LocalStore, StoredBrainMemory } from '../store/database'

const MAX_MEMORY_CONTENT_LENGTH = 20_000

export class BrainMemoryService {
  private readonly sessionId: string

  constructor(
    private readonly store: LocalStore,
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date()
  ) {
    this.sessionId = this.createId()
  }

  async add(
    kind: StoredBrainMemory['kind'],
    content: string,
    sourceTaskId: string | null = null,
    source: StoredBrainMemory['source'] = 'typed'
  ): Promise<BrainMemoryEntry> {
    const trimmed = content.trim()
    if (!trimmed || trimmed.length > MAX_MEMORY_CONTENT_LENGTH) {
      throw new Error('Memory content must be between 1 and 20,000 characters.')
    }

    const record: StoredBrainMemory = {
      id: this.createId(),
      kind,
      source,
      content: trimmed,
      embedding: null,
      embeddingDimension: null,
      embeddingModel: null,
      sourceTaskId,
      sessionId: kind === 'short-term' ? this.sessionId : null,
      createdAt: this.now().toISOString()
    }
    this.store.addBrainMemory(record)
    return this.toEntry(record)
  }

  async search(query: string, limit = 5): Promise<BrainMemoryEntry[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new Error('Memory search limit must be between 1 and 20.')
    }
    const memories = this.store
      .listBrainMemories(500)
      .filter((memory) => memory.kind !== 'short-term' || memory.sessionId === this.sessionId)
    return this.searchByKeywords(query, memories, limit)
  }

  list(): BrainMemoryEntry[] {
    return this.store.listBrainMemories().map((memory) => this.toEntry(memory))
  }

  recentShortTerm(limit = 6): BrainMemoryEntry[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new Error('Short-term memory limit must be between 1 and 20.')
    }
    return this.store
      .listBrainMemories(500)
      .filter((memory) => memory.kind === 'short-term' && memory.sessionId === this.sessionId)
      .slice(0, limit)
      .map((memory) => this.toEntry(memory))
  }

  delete(memoryId: string): void {
    this.store.deleteBrainMemory(memoryId)
  }

  async saveLongTerm(memoryId: string): Promise<BrainMemoryEntry> {
    const memory = this.store.getBrainMemory(memoryId)
    if (!memory) throw new Error('The memory entry was not found.')
    if (memory.kind === 'long-term') throw new Error('This entry is already long-term memory.')
    return this.add('long-term', memory.content, memory.sourceTaskId, memory.source)
  }

  async rememberChat(input: {
    prompt: string
    response: string
    taskId: string
    source?: StoredBrainMemory['source']
  }): Promise<void> {
    const source = input.source ?? 'typed'
    await this.add('short-term', `User: ${input.prompt}`, input.taskId, source)
    const response =
      input.response.length > 19_990
        ? `${input.response.slice(0, 19_950)} [truncated in short-term memory]`
        : input.response
    await this.add('short-term', `Orbit: ${response}`, input.taskId, source)
  }

  private searchByKeywords(
    query: string,
    memories: StoredBrainMemory[],
    limit: number
  ): BrainMemoryEntry[] {
    const terms = new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    if (terms.size === 0) return []
    return memories
      .map((memory) => {
        const contentTerms = new Set(
          memory.content.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
        )
        const matches = [...terms].filter((term) => contentTerms.has(term)).length
        return { memory, matches }
      })
      .filter(({ matches }) => matches > 0)
      .sort(
        (left, right) =>
          right.matches - left.matches ||
          right.memory.createdAt.localeCompare(left.memory.createdAt)
      )
      .slice(0, limit)
      .map(({ memory }) => this.toEntry(memory))
  }

  private toEntry(memory: StoredBrainMemory): BrainMemoryEntry {
    return BrainMemoryEntrySchema.parse({
      id: memory.id,
      kind: memory.kind,
      source: memory.source,
      content: memory.content,
      sourceTaskId: memory.sourceTaskId,
      createdAt: memory.createdAt
    })
  }
}
