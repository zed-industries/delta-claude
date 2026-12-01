import type { Ledger } from '../watch/conversation'

/** A ledger kept in memory alone, which notes what stood at each save. */
export class MemoryLedger implements Ledger {
  private readonly items: Map<string, string>
  readonly saved: Record<string, string>[] = []

  constructor(readonly thread: string, items: Record<string, string> = {}) {
    this.items = new Map(Object.entries(items))
  }

  shown(id: string) { return this.items.get(id) }
  ids() { return [...this.items.keys()] }
  set(id: string, shown: string) { this.items.set(id, shown) }
  forget(id: string) { this.items.delete(id) }
  record(): Record<string, string> { return Object.fromEntries(this.items) }
  async save() { this.saved.push(this.record()) }
}
