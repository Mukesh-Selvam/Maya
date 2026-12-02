export interface UndoJournalEntry {
  id: string
  taskId: string
  actionId: string
  description: string
  undo: () => void | Promise<void>
}

export interface UndoJournal {
  record(entry: UndoJournalEntry): void
  undo(entryId: string): Promise<void>
  list(): readonly Omit<UndoJournalEntry, 'undo'>[]
}

export class InMemoryUndoJournal implements UndoJournal {
  private readonly entries = new Map<string, UndoJournalEntry>()

  record(entry: UndoJournalEntry): void {
    if (this.entries.has(entry.id)) throw new Error('Undo entry IDs must be unique.')
    this.entries.set(entry.id, entry)
  }

  async undo(entryId: string): Promise<void> {
    const entry = this.entries.get(entryId)
    if (!entry) throw new Error(`Undo entry ${entryId} was not found.`)

    await entry.undo()
    this.entries.delete(entryId)
  }

  list(): readonly Omit<UndoJournalEntry, 'undo'>[] {
    return [...this.entries.values()].map((entry) => ({
      id: entry.id,
      taskId: entry.taskId,
      actionId: entry.actionId,
      description: entry.description
    }))
  }
}
