/**
 * A log of key-value entries that are only ever added. Each entry is one line of a file: a key, a
 * tab and a value.
 *
 * The plugin API cannot append to a file: adding an entry means writing the whole file again. Two
 * things follow from that.
 *
 * Segments. The entries are spread over several files, called segments, and only the last one is
 * written. When it is full, the next entry starts a new segment. So adding an entry never rewrites
 * more than one segment, and no file comes near the 4 MiB the engine accepts in one write.
 *
 * A segment is replaced whole on each write, so a load finds every entry of the last write that
 * finished. Its file is named `<path>-<segment>`.
 *
 * Only one process may add entries to a log, one write at a time. Nothing here enforces that.
 */
import { replaceFile } from './files'
import type { Host } from './host'

/** A value may be empty; neither part holds a tab or a newline. */
export type Entry = [key: string, value: string]

/** How long a segment grows before the next entry starts another: what one added entry rewrites at most. */
export const SEGMENT_CHARS = 256 * 1024

/** A segment's entries and their text. */
type Segment = { entries: Entry[]; text: string }

/** The number is always in a segment's name, so a path that ends in a number can't pass for another path's segment. */
function segmentPath(path: string, segment: number): string {
  return `${path}-${segment}`
}

export class KvLog {
  /** Every segment's entries, oldest first. */
  readonly entries: Entry[]
  private segment = 0
  private last: Segment
  /** The add running or waiting, which the next one follows. */
  private adding: Promise<void> = Promise.resolve()

  private constructor(private readonly host: Host, private readonly path: string, first: Segment) {
    this.entries = [...first.entries]
    this.last = first
  }

  /** The log at `path`, as it is now. Another process's later writes are not seen. */
  static async open(host: Host, path: string): Promise<KvLog> {
    const log = new KvLog(host, path, await loadSegment(host, segmentPath(path, 0)))

    // A later segment is written only once the one before it is full, so the first without an entry ends them.
    for (let segment = 1; log.last.entries.length; segment++) {
      const next = await loadSegment(host, segmentPath(path, segment))
      if (!next.entries.length) break

      log.entries.push(...next.entries)
      log.segment = segment
      log.last = next
    }

    return log
  }

  /**
   * Add `entries`, after any add begun earlier. As many as fit go to the last segment, in one
   * write, and the rest start a new segment. A write that fails leaves the log as the
   * writes before it made it.
   */
  add(entries: readonly Entry[]): Promise<void> {
    const adding = this.adding.then(() => this.write(entries))
    // The next add runs whether or not this one failed.
    this.adding = adding.catch(() => {})
    return adding
  }

  private async write(entries: readonly Entry[]) {
    let added = 0

    while (added < entries.length) {
      let text = this.last.text
      let fits = 0
      for (const entry of entries.slice(added)) {
        const line = entryLine(entry)
        // An empty segment takes an entry of any length.
        if (text && text.length + line.length > SEGMENT_CHARS) break
        text += line
        fits++
      }

      if (fits) {
        const fitting = entries.slice(added, added + fits)
        await replaceFile(this.host, segmentPath(this.path, this.segment), text)
        this.last = { entries: [...this.last.entries, ...fitting], text }
        this.entries.push(...fitting)
        added += fits
      }

      // What is left did not fit, so the last segment is full.
      if (added < entries.length) {
        this.segment++
        this.last = { entries: [], text: '' }
      }
    }
  }
}

function entryLine([key, value]: Entry): string {
  if (!key || /[\t\n]/.test(key + value)) throw new Error('a key or value the log cannot hold')
  return `${key}\t${value}\n`
}

async function loadSegment(host: Host, path: string): Promise<Segment> {
  let text: string
  try {
    text = await host.fs.read(path)
  } catch (error) {
    // A file that is there and can't be read is not an empty one: writing over it would lose its entries.
    if (await host.fs.exists(path)) throw error
    return { entries: [], text: '' }
  }
  return wholeEntries(text)
}

/** The leading entries of `text`, and their text: nothing from a line this did not write onwards is trusted. */
export function wholeEntries(text: string): Segment {
  const entries: Entry[] = []
  let end = 0
  for (let next = text.indexOf('\n'); next !== -1; next = text.indexOf('\n', end)) {
    const tab = text.indexOf('\t', end)
    if (tab <= end || tab > next) break
    entries.push([text.slice(end, tab), text.slice(tab + 1, next)])
    end = next + 1
  }
  return { entries, text: text.slice(0, end) }
}
