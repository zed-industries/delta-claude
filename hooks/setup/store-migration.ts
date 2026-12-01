/**
 * Moves what earlier versions of the plugin kept in the plugin store into each session's folder.
 *
 * Claude Code refuses a write that would take the store past 4 MiB. Each key is copied to a file,
 * read back, and then deleted. A key is read from the store until its own copy is in a file, so a
 * run may stop anywhere, part-way through a session included.
 */
import { claimedAmong, claimForUpkeep, claimHeld, pruneClaims, releaseUpkeepClaim } from '../core/claims'
import type { Host } from '../core/host'
import {
  adoptState, type Binding, listStoreKeys, sessionFolder, sessions, sessionsRoot, storedBinding,
} from '../core/session-state'
import { errorText } from '../core/text'
import { childPath } from '../subagents/subagents'
import { adoptLedger } from '../watch/ledger'
import { adoptShownRows } from '../watch/rows'
import type { ShownRow } from '../watch/shown-rows'

export const KEYS_PER_SLICE = 200

/**
 * A delete rewrites the whole store under the lock every Claude process shares. With one process
 * deleting without a gap, a tenth of another's writes failed on that lock; with 20 ms between
 * deletes none did.
 */
export const DELETE_GAP_MS = 25

/** Every version of the plugin drops the end mark on resume, so this only has to outlast an end or a resume under way. */
const ENDED_IDLE_MS = 60 * 60 * 1000

/** A session with no end mark may be open in an earlier version's process, which writes no claim. */
const UNMARKED_IDLE_MS = 7 * 24 * 60 * 60 * 1000

const MARK_FRESH_MS = 60 * 1000

type SessionKeys = {
  states: { storeKey: string; path: (folder: string) => string }[]
  ledger?: string
  rows: { storeKey: string; row: string }[]
}

type Run = {
  id: string
  /** Sessions in use, or that could not be moved. */
  skipped: Set<string>
  deletesLeftInSlice: number
}

type SliceOutcome = 'moved' | 'nothing to move' | 'held off'

let migrating = false

/** Move every session nothing is using out of the store. Nothing waits for this. */
export async function migrateStore(host: Host) {
  if (migrating) return
  migrating = true

  try {
    const run: Run = { id: crypto.randomUUID(), skipped: new Set(), deletesLeftInSlice: 0 }

    for (;;) {
      const outcome = await moveSlice(host, run)
      if (outcome === 'nothing to move') return

      // Should the process that holds the mark stop, this one takes over.
      if (outcome === 'held off') await host.clock.sleep(MARK_FRESH_MS)
    }
  } finally {
    migrating = false
  }
}

export async function deleteStoreKey(host: Host, storeKey: string) {
  await host.store.delete(storeKey)
  await host.clock.sleep(DELETE_GAP_MS)
}

async function moveSlice(host: Host, run: Run): Promise<SliceOutcome> {
  run.deletesLeftInSlice = KEYS_PER_SLICE
  await clearDeadClaims(host)
  const storeKeys = await listStoreKeys(host)
  const others: [session: string, keys: SessionKeys][] = []

  for (const [session, keys] of sessionKeys(storeKeys)) {
    if (run.skipped.has(session)) continue

    if (!sessions.has(session)) {
      others.push([session, keys])
    } else if (claimHeld(session)) {
      // The claim keeps other processes of this version off the session, so it needs neither the mark
      // nor the idle check. A process of an earlier version writes no claim and is not kept off.
      await moveSession(host, run, session, keys)
    }
  }

  let heldOff = false
  if (others.length && run.deletesLeftInSlice > 0) {
    if (await holdMark(host, run)) {
      await moveUnusedSessions(host, run, storeKeys, others)
    } else {
      heldOff = true
    }
  }

  if (run.deletesLeftInSlice < KEYS_PER_SLICE) return 'moved'
  return heldOff ? 'held off' : 'nothing to move'
}

/** A process killed while it moved a session leaves its claim on it, which would keep the session in the store. */
async function clearDeadClaims(host: Host) {
  try {
    await pruneClaims(host, await listStoreKeys(host))
  } catch (error) {
    host.ui.log(`Delta could not clear the claims of ended Claude processes: ${errorText(error)}`, { to: 'debug' })
  }
}

function sessionKeys(storeKeys: readonly string[]): Map<string, SessionKeys> {
  const bySession = new Map<string, SessionKeys>()

  for (const storeKey of storeKeys) {
    // A session ID holds no colon; a subagent's or a row's may.
    const match = /^(session|appended|child|drawn):([^:]+)(?::(.+))?$/s.exec(storeKey)
    if (!match) continue

    const [, kind, session = '', rest] = match
    const keys = bySession.get(session) ?? { states: [], rows: [] }

    if (kind === 'session') {
      keys.states.push({ storeKey, path: (folder) => `${folder}/binding` })
    } else if (kind === 'appended') {
      keys.ledger = storeKey
    } else if (!rest) {
      continue
    } else if (kind === 'child') {
      keys.states.push({ storeKey, path: (folder) => childPath(folder, rest) })
    } else {
      keys.rows.push({ storeKey, row: rest })
    }

    bySession.set(session, keys)
  }

  return bySession
}

/**
 * Whether this run may move other processes' sessions now. The mark spaces processes out so that
 * they don't delete at once. It is no lock: two runs that overlap write the same files.
 */
async function holdMark(host: Host, run: Run): Promise<boolean> {
  const root = await sessionsRoot(host)
  if (!root) return false

  const path = `${root}/migrating`
  const now = await host.clock.now()
  const [writtenAt, writer] = (await host.fs.read(path).catch(() => '')).trim().split(' ')
  const age = writtenAt ? now - Number(writtenAt) : Infinity
  if (writer !== run.id && age >= 0 && age < MARK_FRESH_MS) return false

  await host.fs.write(path, `${now} ${run.id}\n`)
  return true
}

async function moveUnusedSessions(host: Host, run: Run, storeKeys: readonly string[], others: readonly [string, SessionKeys][]) {
  for (const [session, keys] of others) {
    if (run.deletesLeftInSlice <= 0) return

    // Not skipped for the whole run: the process that claimed it may finish or end.
    if (claimedAmong(storeKeys, session)) continue

    if (!await idle(host, session)) {
      run.skipped.add(session)
      continue
    }

    // A full store refuses the claim, and the session is moved all the same.
    const claim = await claimForUpkeep(host, session)
    if (claim === 'taken') {
      run.skipped.add(session)
      continue
    }

    try {
      // A process that opened the session before the claim was written has saved since.
      const stillIdle = claim !== 'held' || await idle(host, session)

      if (stillIdle) {
        await moveSession(host, run, session, keys)
      } else {
        run.skipped.add(session)
      }
    } finally {
      if (claim === 'held') {
        await releaseUpkeepClaim(host, session)
        await host.clock.sleep(DELETE_GAP_MS)
      }
    }
  }
}

/** Whether nothing has used `session` for long enough that no process of an earlier version has it open. */
async function idle(host: Host, session: string): Promise<boolean> {
  let binding: Binding | undefined
  try {
    binding = await storedBinding(host, session)
  } catch {
    return false
  }

  // Keys without a binding are what a cleared session left behind.
  if (!binding) return true

  const { endedAt, transcript } = binding
  if (endedAt === undefined && !transcript) return false

  const written = transcript ? await lastWritten(host, transcript) : 'missing'
  if (written === 'unreadable') return false

  // A transcript that is gone can't be resumed.
  const lastUsed = Math.max(endedAt ?? -Infinity, written === 'missing' ? -Infinity : written)
  const idle = endedAt === undefined ? UNMARKED_IDLE_MS : ENDED_IDLE_MS
  return lastUsed < await host.clock.now() - idle
}

async function lastWritten(host: Host, path: string): Promise<number | 'missing' | 'unreadable'> {
  try {
    return (await host.fs.stat(path)).mtimeMs
  } catch {
    return await host.fs.exists(path) ? 'unreadable' : 'missing'
  }
}

async function moveSession(host: Host, run: Run, session: string, keys: SessionKeys) {
  try {
    const folder = await sessionFolder(host, session)
    if (!folder) return

    await moveStates(host, run, session, folder, keys.states)
    await moveLedger(host, run, session, keys.ledger)
    await moveRows(host, run, session, keys.rows)
  } catch (error) {
    run.skipped.add(session)
    host.ui.log(`Delta could not move the saved state of session ${session} out of the plugin store: ${errorText(error)}`, { to: 'debug' })
  }
}

async function moveStates(host: Host, run: Run, session: string, folder: string, states: SessionKeys['states']) {
  for (const { storeKey, path } of states) {
    if (run.deletesLeftInSlice <= 0) return

    const stored = await host.store.get(storeKey)
    if (stored !== undefined && !await adoptState(host, path(folder), stored)) {
      run.skipped.add(session)
      continue
    }

    await deleteMovedKey(host, run, storeKey)
  }
}

async function moveLedger(host: Host, run: Run, session: string, storeKey: string | undefined) {
  if (!storeKey || run.deletesLeftInSlice <= 0) return

  if (await adoptLedger(host, session, await host.store.get(storeKey))) {
    await deleteMovedKey(host, run, storeKey)
  } else {
    run.skipped.add(session)
  }
}

async function moveRows(host: Host, run: Run, session: string, rows: SessionKeys['rows']) {
  // Adding rows rewrites the last segment of the rows log, so a slice's rows go in one write.
  const moving = rows.slice(0, run.deletesLeftInSlice)
  const shownRows: [row: string, shown: ShownRow][] = []

  for (const { storeKey, row } of moving) {
    const shown = shownRowOf(await host.store.get(storeKey))
    // A row the rows log can't hold is not one this plugin stored; its key is deleted uncopied.
    if (shown !== undefined && !/[\t\n]/.test(row)) {
      shownRows.push([row, shown])
    }
  }

  if (shownRows.length) await adoptShownRows(host, session, shownRows)

  for (const { storeKey } of moving) {
    await deleteMovedKey(host, run, storeKey)
  }
}

async function deleteMovedKey(host: Host, run: Run, storeKey: string) {
  await deleteStoreKey(host, storeKey)
  run.deletesLeftInSlice--
}

function shownRowOf(stored: unknown): ShownRow | undefined {
  if (typeof stored === 'string') {
    return stored && !/[\t\n]/.test(stored) ? stored : undefined
  }

  if (typeof stored === 'object' && stored !== null && 'echo' in stored && stored.echo === true) {
    return { echo: true }
  }

  return undefined
}
