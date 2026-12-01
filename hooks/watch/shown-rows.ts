/**
 * What each row the plugin added to a session's transcript draws.
 *
 * A remote item appears in the transcript as the output row of the plugin's own `show` command. The
 * stored row holds none of the item's content: the plugin draws it from the watched thread, and is
 * told only the row's message id. Each row's item is kept in the session's rows log, an entry a row,
 * so the row still draws after a restart or resume.
 */
import type { Host } from '../core/host'
import { type Entry, KvLog } from '../core/kv-log'
import { drawnRowKey, sessionFolder } from '../core/session-state'

/** A stored row of the plugin's own `show` run: the item its output row draws, or its echo. */
export type ShownRow = string | { echo: true }

/** An echo's value is empty. */
function rowEntry(row: string, shown: ShownRow): Entry {
  if (shown === '') throw new Error('a drawn row with no item')
  return [row, typeof shown === 'string' ? shown : '']
}

export async function openRowsLog(host: Host, session: string): Promise<KvLog> {
  const folder = await sessionFolder(host, session)
  if (!folder) throw new Error('Cannot locate Claude configuration; set CLAUDE_CONFIG_DIR.')
  return KvLog.open(host, `${folder}/rows`)
}

/** Add to `log` the `rows` it lacks, in one write. */
export async function addMissingRows(log: KvLog, rows: readonly [row: string, shown: ShownRow][]) {
  const saved = new Set(log.entries.map(([row]) => row))
  await log.add(rows.filter(([row]) => !saved.has(row)).map(([row, shown]) => rowEntry(row, shown)))
}

/** The rows of one session, as this process knows them. */
export class ShownRows {
  private readonly known = new Map<string, ShownRow>()
  private reading?: Promise<void>
  private writing?: Promise<KvLog>

  constructor(private readonly host: Host, private readonly session: string) {}

  /** What `row` is, from this process's memory, the rows log, or a key an earlier version of the plugin stored. */
  async shown(row: string): Promise<ShownRow | undefined> {
    const known = this.known.get(row)
    if (known !== undefined) return known

    this.reading ??= this.read()
    await this.reading
    const saved = this.known.get(row)
    if (saved !== undefined) return saved

    try {
      // Only this plugin writes these keys, and it writes a ShownRow; the value is checked below.
      const stored = await this.host.store.get(drawnRowKey(this.session, row)) as ShownRow | undefined
      if (typeof stored === 'string' || stored?.echo === true) {
        this.known.set(row, stored)
        return stored
      }
    } catch {
      // Not known by its id.
    }
  }

  /** Remember what `row` is. One that can't be saved is still remembered by this process, and the save's error is thrown. */
  async remember(row: string, shown: ShownRow) {
    this.known.set(row, shown)
    const log = await this.log()
    await log.add([rowEntry(row, shown)])
  }

  /** Add `rows`, which an earlier version of the plugin kept in the store, to the log. */
  async adopt(rows: readonly [row: string, shown: ShownRow][]) {
    await addMissingRows(await this.log(), rows)
    for (const [row, shown] of rows) {
      if (!this.known.has(row)) this.known.set(row, shown)
    }
  }

  /**
   * The log this process adds rows to, opened when it first adds one and not before: until then
   * another Claude process may have been the one recording this session and adding to the log.
   */
  private log(): Promise<KvLog> {
    if (!this.writing) {
      const opening = openRowsLog(this.host, this.session)
      this.writing = opening
      // A failed open is tried again with the next row.
      opening.catch(() => {
        if (this.writing === opening) this.writing = undefined
      })
    }
    return this.writing
  }

  private async read() {
    try {
      const log = await openRowsLog(this.host, this.session)
      for (const [row, value] of log.entries) {
        // A row this process already knows keeps what it knows.
        if (!this.known.has(row)) this.known.set(row, value || { echo: true })
      }
    } catch (error) {
      this.host.ui.log(`Couldn't read the drawn Delta rows (${String(error)}).`, { to: 'debug' })
    }
  }
}
