/**
 * State kept as JSON in a file that is replaced whole on every save.
 *
 * A load from any process finds the last value saved, never part of one. Only one process may save
 * a state at a time, and its saves must not overlap; `replaceFile` says why.
 */
import { replaceFile } from './files'
import type { Host } from './host'

/** What `loadStateFile` found: the value saved, nothing saved yet, or a file that is not JSON. */
export type SavedState =
  | { kind: 'value'; value: unknown }
  | { kind: 'empty' }
  | { kind: 'damaged' }

/** The state last saved at `path`. */
export async function loadStateFile(host: Host, path: string): Promise<SavedState> {
  let text: string
  try {
    text = await host.fs.read(path)
  } catch (error) {
    // A file that is there and can't be read is not an absent state: saving over it would lose it.
    if (await host.fs.exists(path)) throw error
    return { kind: 'empty' }
  }

  try {
    return { kind: 'value', value: JSON.parse(text) }
  } catch {
    return { kind: 'damaged' }
  }
}

/** Save `value` as the state at `path`. A save that fails or is cut short leaves the one before it. */
export async function saveStateFile(host: Host, path: string, value: unknown): Promise<void> {
  await replaceFile(host, path, `${JSON.stringify(value)}\n`)
}
