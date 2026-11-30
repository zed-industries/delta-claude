/**
 * Reading a session's transcript file as rows, for what sharing and forking learn from it that the
 * engine's message APIs leave out: row ids, and the markers Claude writes when it forks a session.
 */
import { isJsonObject } from '../core/json'
import type { Host } from '../core/host'
import { FS_READ_LIMIT, readFrom } from '../recording/title'

/** How much of a transcript's end is read for its last row. */
export const TAIL_BYTES = 64 * 1024

/**
 * The rows of the transcript at `path` from byte `offset`, or of about `limit` bytes from there, where
 * the read stops; a line that does not parse, such as a window's cut first or last line, is left out.
 */
export async function readRows(host: Host, path: string, { offset = 0, limit = Infinity } = {}): Promise<unknown[]> {
  let text = ''
  try { await readFrom(host, path, offset, (piece) => { text += piece; return text.length < limit }) }
  catch {
    if ((await host.fs.stat(path)).size > FS_READ_LIMIT) throw new Error(`${path} is too large to read`)
    text = await host.fs.read(path)
  }
  return text.split('\n').flatMap((line) => {
    if (!line.trim()) return []
    try { return [JSON.parse(line) as unknown] }
    catch { return [] }
  })
}

/** The id of the last row with one in the transcript at `path`, or undefined when there is none. */
export async function lastRowId(host: Host, path: string): Promise<string | undefined> {
  const size = (await host.fs.stat(path)).size
  const rows = await readRows(host, path, { offset: Math.max(0, size - TAIL_BYTES) })
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    if (isJsonObject(row) && typeof row.uuid === 'string') return row.uuid
  }
}
