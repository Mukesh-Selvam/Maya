import { randomUUID } from 'node:crypto'
import { BrainMemoryEntrySchema, type BrainMemoryEntry } from '../../shared/brain'
import { OLLAMA_EMBEDDING_MODEL } from '../gateway/adapters/ollama'
import type { LocalStore, StoredBrainMemory } from '../store/database'

const MAX_VECTOR_DIMENSION = 8192
const MAX_MEMORY_CONTENT_LENGTH = 20_000

export class BrainMemoryService {
  private readonly sessionId: string

  constructor(
    private readonly store: LocalStore,
    private readonly embed: (text: string) => Promise<number[]>,
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly embeddingModelId = OLLAMA_EMBEDDING_MODEL
  ) {
    if (!embeddingModelId.trim() || embeddingModelId.length > 128) {
      throw new Error('Embedding model ID must be between 1 and 128 characters.')
    }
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

    const embedding = this.validateVector(await this.embed(trimmed))
    const vectorBytes = Buffer.allocUnsafe(embedding.length * Float32Array.BYTES_PER_ELEMENT)
    embedding.forEach((value, index) => vectorBytes.writeFloatLE(value, index * 4))

    const record: StoredBrainMemory = {
      id: this.createId(),
      kind,
      source,
      content: trimmed,
      embedding: vectorBytes,
      embeddingDimension: embedding.length,
      embeddingModel: this.embeddingModelId,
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
      .filter((memory) => memory.embeddingModel === this.embeddingModelId)
      .filter((memory) => memory.kind !== 'short-term' || memory.sessionId === this.sessionId)
    if (memories.length === 0) return []
    const queryVector = this.validateVector(await this.embed(query))
    return memories
      .map((memory) => ({ memory, score: this.cosineSimilarity(queryVector, memory) }))
      .filter(({ score }) => score >= 0.2)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ memory }) => this.toEntry(memory))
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

  private validateVector(vector: number[]): number[] {
    if (
      !Array.isArray(vector) ||
      vector.length < 1 ||
      vector.length > MAX_VECTOR_DIMENSION ||
      vector.some((value) => !Number.isFinite(value) || !Number.isFinite(Math.fround(value)))
    ) {
      throw new Error('The embedding provider returned an invalid vector.')
    }
    return vector
  }

  private cosineSimilarity(query: number[], memory: StoredBrainMemory): number {
    if (
      memory.embeddingDimension !== query.length ||
      memory.embedding.length !== memory.embeddingDimension * Float32Array.BYTES_PER_ELEMENT
    ) {
      return 0
    }

    let dot = 0
    let queryMagnitude = 0
    let memoryMagnitude = 0
    for (let index = 0; index < query.length; index += 1) {
      const storedValue = memory.embedding.readFloatLE(index * 4)
      const queryValue = query[index]
      if (queryValue === undefined || !Number.isFinite(storedValue)) return 0
      dot += queryValue * storedValue
      queryMagnitude += queryValue * queryValue
      memoryMagnitude += storedValue * storedValue
    }
    const denominator = Math.sqrt(queryMagnitude * memoryMagnitude)
    return denominator === 0 ? 0 : dot / denominator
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
