/**
 * A session's ledger, kept in its folder.
 *
 * It is a key-value log named for its thread: an entry an item with what Claude was shown of it, the
 * last entry of an item standing, and an empty one for an item forgotten. A save adds only what was
 * set and forgotten since the last, so a long conversation's ledger is never rewritten whole.
 */
import type { Host } from '../core/host'
import { isJsonObject } from '../core/json'
import { type Entry, KvLog } from '../core/kv-log'
import { fileNameOf } from '../core/paths'
import { ledgerKey, sessionFolder, sessions, stateFor } from '../core/session-state'
import type { Ledger } from './conversation'

export class SavedLedger implements Ledger {
  private readonly items = new Map<string, string>()
  /** What was set and forgotten since the last save. */
  private unsaved: Entry[] = []

  private constructor(readonly thread: string, private readonly log: KvLog) {}

  /**
   * `session`'s ledger for `thread`, as it is now: another process's later saves are not seen. One
   * with no log yet starts from the ledger an earlier version of the plugin left in the store, which
   * its first save moves to the log.
   */
  static async open(host: Host, session: string, thread: string): Promise<SavedLedger> {
    const path = await ledgerPath(host, session, thread)
    const log = await KvLog.open(host, path)
    if (log.entries.length) return SavedLedger.reading(thread, log)

    const stored = await host.store.get(ledgerKey(session))
    if (stored === undefined) {
      // The key is deleted once the log holds its items, which may have happened since the log was read.
      return SavedLedger.reading(thread, await KvLog.open(host, path))
    }

    const ledger = new SavedLedger(thread, log)
    for (const [id, shown] of storedItems(stored, thread)) ledger.set(id, shown)
    return ledger
  }

  private static reading(thread: string, log: KvLog): SavedLedger {
    const ledger = new SavedLedger(thread, log)
    for (const [id, shown] of log.entries) {
      if (shown) {
        ledger.items.set(id, shown)
      } else {
        ledger.items.delete(id)
      }
    }
    return ledger
  }

  shown(id: string): string | undefined {
    return this.items.get(id)
  }

  ids(): string[] {
    return [...this.items.keys()]
  }

  set(id: string, shown: string) {
    if (this.items.get(id) === shown) return
    this.items.set(id, shown)
    this.unsaved.push([id, shown])
  }

  forget(id: string) {
    if (this.items.delete(id)) this.unsaved.push([id, ''])
  }

  async save() {
    const saving = this.unsaved
    this.unsaved = []
    try {
      await this.log.add(saving)
    } catch (error) {
      // Saved again with the next: an entry written twice reads the same.
      this.unsaved = [...saving, ...this.unsaved]
      throw error
    }
  }
}

async function ledgerPath(host: Host, session: string, thread: string): Promise<string> {
  const folder = await sessionFolder(host, session)
  if (!folder) throw new Error('Cannot locate Claude configuration; set CLAUDE_CONFIG_DIR.')
  return `${folder}/ledger-${fileNameOf(thread)}`
}

/** The items of the ledger an earlier version of the plugin stored for `thread`, if `stored` is one, that a log can hold. */
function storedItems(stored: unknown, thread: string): Entry[] {
  if (!isJsonObject(stored) || stored.thread !== thread || !isJsonObject(stored.items)) return []
  return Object.entries(stored.items).filter((item): item is Entry =>
    typeof item[1] === 'string' && !!item[0] && !!item[1] && !/[\t\n]/.test(item[0] + item[1]))
}

/**
 * The ledger of a session open in this process, opened once for as long as the session's state is
 * kept: everything here that reads or saves it shares the one, so none works from a stale copy.
 */
export function sessionLedger(host: Host, session: string, thread: string): Promise<SavedLedger> {
  const runtime = stateFor(session)
  if (runtime.ledger?.thread !== thread) {
    const opening = SavedLedger.open(host, session, thread)
    runtime.ledger = { thread, opening }
    // A failed open is tried again by whoever asks next.
    opening.catch(() => {
      if (runtime.ledger?.opening === opening) runtime.ledger = undefined
    })
  }
  return runtime.ledger.opening
}

/**
 * Move the ledger an earlier version of the plugin kept in the store as `stored` to `session`'s log,
 * unless the log holds entries already, which are newer. Reports whether the log now holds it.
 */
export async function adoptLedger(host: Host, session: string, stored: unknown): Promise<boolean> {
  // Not a ledger this plugin stored, so there is nothing of it to keep.
  if (!isJsonObject(stored) || typeof stored.thread !== 'string') return true
  const thread = stored.thread

  const ledger = sessions.has(session) ? await sessionLedger(host, session, thread) : await SavedLedger.open(host, session, thread)
  await ledger.save()

  const written = await KvLog.open(host, await ledgerPath(host, session, thread))
  return written.entries.length > 0 || !storedItems(stored, thread).length
}
