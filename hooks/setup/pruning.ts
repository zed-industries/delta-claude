/**
 * Removing what ended sessions left behind: their folders, the records they staged in the outbox,
 * and the store keys of sessions an earlier version of the plugin saved.
 *
 * Every Claude process shares these and nothing locks them, so each session is read, checked and
 * removed in turn: a resume elsewhere can only be lost between that read and the removal.
 */
import { pendingCount } from '../core/binding'
import { claimedAmong, claimForUpkeep, pruneClaims, releaseUpkeepClaim } from '../core/claims'
import { removeFolders } from '../core/files'
import type { Host } from '../core/host'
import { isJsonObject } from '../core/json'
import { expectedTranscript } from '../core/transcript'
import {
  type Binding, bindingDamaged, drawnRowKey, key, ledgerKey, listStoreKeys, producerOf, savedSessions, sessionFolder, sessions,
  storedBinding,
} from '../core/session-state'
import { errorText } from '../core/text'
import { collectAcknowledgedOutbox } from '../recording/delivery'
import { type ChildBinding, childKey, childOutbox } from '../subagents/children'
import { storedChildBinding } from '../subagents/subagents'
import { outbox } from './activation'
import { deleteStoreKey } from './store-migration'

const DAY_MS = 24 * 60 * 60 * 1000

/** Claude Code's default for `cleanupPeriodDays`: how long it keeps a transcript after its last activity. */
const DEFAULT_RETENTION_DAYS = 30

/**
 * How long after a session ends the records Delta acknowledged stay in its outbox. A session removes
 * them itself a batch at a time, so the last batch is still there when it ends.
 */
const DELIVERED_HORIZON_MS = DAY_MS

/** A session's folder, and a producer's in the outbox, are named by an ID this plugin never changes. */
const FOLDER_NAME = /^[A-Za-z0-9_-]+$/

/** What a pass reads once and judges every session by. */
type Pass = {
  storeKeys: readonly string[]
  now: number
  /** How long Claude Code keeps a transcript, which is how long a session can still be resumed. */
  retentionMs: number
  /** The sessions Claude Code holds a transcript of; undefined when that can't be told. */
  transcripts: Set<string> | undefined
}

/**
 * Remove the saved state of sessions Claude Code can no longer resume: unused for as long as it keeps
 * a transcript, with the transcript gone and nothing left to deliver. Also remove the delivered
 * records of sessions that ended a day ago. A session open here or claimed elsewhere is left alone,
 * and one that is removed is claimed first.
 */
export async function pruneSessions(host: Host) {
  await pruneClaims(host, await listStoreKeys(host))
  const pass: Pass = {
    storeKeys: await listStoreKeys(host),
    now: await host.clock.now(),
    retentionMs: await retentionDays(host) * DAY_MS,
    transcripts: await sessionsWithTranscripts(host),
  }

  for (const session of await savedSessions(host)) {
    if (!FOLDER_NAME.test(session) || sessions.has(session) || claimedAmong(pass.storeKeys, session)) continue

    try {
      if (!await removalOf(host, pass, session)) continue
      if (await claimForUpkeep(host, session) !== 'held') continue

      try {
        // A process that opened the session before the claim was written has saved since.
        const remove = await removalOf(host, pass, session)
        if (remove) await remove()
      } finally {
        await releaseUpkeepClaim(host, session)
      }
    } catch (error) {
      host.ui.log(`Delta could not clean up the saved state of session ${session}: ${errorText(error)}`, { to: 'debug' })
    }
  }
}

async function retentionDays(host: Host): Promise<number> {
  try {
    const read = await host.settings.cleanupPeriodDays()
    // Claude Code 2.1.303 answers every setting, and a later version the one asked for.
    const days = isJsonObject(read) ? read.cleanupPeriodDays : read
    return typeof days === 'number' && days > 0 ? days : DEFAULT_RETENTION_DAYS
  } catch {
    return DEFAULT_RETENTION_DAYS
  }
}

/**
 * Every session Claude Code holds a transcript of. Claude says where this session's own is, which
 * shows where it keeps them all: `<project>/<session>.jsonl` under one folder. Undefined when the
 * path is not of that shape or a folder can't be listed, so that nothing is taken to be gone.
 */
async function sessionsWithTranscripts(host: Host): Promise<Set<string> | undefined> {
  try {
    const own = /^(.+)[\\/][^\\/]+[\\/]([^\\/]+)\.jsonl$/.exec(await ownTranscript(host) ?? '')
    if (!own || own[2] !== await host.session.id()) return

    const found = new Set<string>()
    for (const project of await host.fs.list(`${own[1]}`)) {
      if (project.kind !== 'dir') continue

      for (const entry of await host.fs.list(`${own[1]}/${project.name}`)) {
        if (entry.name.endsWith('.jsonl')) found.add(entry.name.slice(0, -'.jsonl'.length))
      }
    }
    return found
  } catch {
    return
  }
}

async function ownTranscript(host: Host): Promise<string | undefined> {
  try {
    return (await host.session.info()).transcriptPath
  } catch {
    // Claude Code before 2.1.304 at the earliest has no `$.session.info`, so the path is worked out.
    return expectedTranscript(host, await host.session.id())
  }
}

/**
 * Whether `session` can still be resumed: it was used within the time Claude Code keeps a transcript,
 * or its transcript is still there. Undefined when that can't be told, which keeps the session.
 *
 * Both are asked so that neither alone removes a session: were Claude Code to keep transcripts
 * somewhere else, none would be found, and a session would still be kept for the whole period.
 */
async function resumable(
  host: Host, pass: Pass, session: string, lastUsed: number | undefined, transcript: string | undefined,
): Promise<boolean | undefined> {
  if (lastUsed === undefined || !pass.transcripts) return
  if (lastUsed > pass.now - pass.retentionMs) return true
  if (pass.transcripts.has(session)) return true
  return transcript !== undefined && await host.fs.exists(transcript)
}

/** When anything in `session`'s folder was last written; undefined when it has none. */
async function folderWritten(host: Host, session: string): Promise<number | undefined> {
  const folder = await sessionFolder(host, session)
  if (!folder || !await host.fs.exists(folder)) return

  const entries = await host.fs.list(folder)
  return Math.max(-Infinity, ...entries.map((entry) => entry.mtimeMs))
}

/**
 * How to remove everything `session` saved, when it is to be removed. A session that stays has the
 * records Delta acknowledged removed here.
 */
async function removalOf(host: Host, pass: Pass, session: string): Promise<(() => Promise<void>) | undefined> {
  const binding = await storedBinding(host, session)
  if (binding) return boundRemoval(host, pass, binding)

  // Records only this binding could deliver, should it ever be repaired.
  if (await bindingDamaged(host, session) && await holdsRecordsAfter(host, session, 0)) return
  if (await resumable(host, pass, session, await folderWritten(host, session), undefined) !== false) return

  // What a session that stopped recording left behind.
  return async () => removeFolders(host, [`${await sessionFolder(host, session)}`])
}

async function boundRemoval(host: Host, pass: Pass, binding: Binding): Promise<(() => Promise<void>) | undefined> {
  const session = binding.session
  const children: ChildBinding[] = []
  const unreadable: string[] = []
  for (const agentId of binding.children ?? []) {
    const child = await storedChildBinding(host, session, agentId)
    if (child) {
      children.push(child)
    } else {
      unreadable.push(agentId)
    }
  }

  // A conversation that continued in another session left it the outbox and the records in it, once
  // that session saved a binding of its own for them. Until then this binding is the only one that
  // can deliver them.
  const continuation = binding.continuedIn ? await storedBinding(host, binding.continuedIn) : undefined
  const handedOver = continuation !== undefined && producerOf(continuation) === producerOf(binding)
  const ownOutbox = handedOver ? undefined : producerOf(binding)
  const childOutboxes = (binding.children ?? []).map((agentId) => childOutbox(session, agentId))

  let undelivered = children.some((child) => pendingCount(child) > 0)
  if (ownOutbox !== undefined) {
    // A continued binding's count stopped when it handed over, so its outbox is looked at.
    undelivered ||= binding.continuedIn ? await holdsRecordsAfter(host, ownOutbox, binding.acknowledged) : pendingCount(binding) > 0
  }
  // A subagent whose binding can't be read may have records only that binding could deliver.
  for (const agentId of unreadable) {
    undelivered ||= await holdsRecordsAfter(host, childOutbox(session, agentId), 0)
  }
  const settled = !undelivered && !binding.captureFailure && !binding.joinTransition && !binding.pendingActivation
  // A session with no end mark was killed, or is open in a process of an earlier version, which saves
  // to the store: its folder then says when it was last used, and one without a folder is kept.
  const lastUsed = binding.endedAt ?? await folderWritten(host, session)

  if (!settled || await resumable(host, pass, session, lastUsed, binding.transcript) !== false) {
    if (binding.endedAt === undefined || binding.endedAt > pass.now - DELIVERED_HORIZON_MS) return

    if (ownOutbox !== undefined && !binding.continuedIn) {
      await collectAcknowledgedOutbox(host, ownOutbox, binding.acknowledged)
    }
    for (const child of children) {
      await collectAcknowledgedOutbox(host, childOutbox(session, child.agentId), child.acknowledged)
    }
    return
  }

  return async () => {
    // The binding goes last: a removal that stops part-way is then finished by the next one.
    const outboxes = [...(ownOutbox === undefined ? [] : [ownOutbox]), ...childOutboxes]
    await removeFolders(host, outboxes.filter((name) => FOLDER_NAME.test(name)).map((name) => `${outbox}/${name}`))

    for (const agentId of binding.children ?? []) await deleteStoredKey(host, pass.storeKeys, childKey(session, agentId))
    for (const storeKey of pass.storeKeys) {
      if (storeKey.startsWith(drawnRowKey(session, ''))) await deleteStoreKey(host, storeKey)
    }
    await deleteStoredKey(host, pass.storeKeys, ledgerKey(session))
    await deleteStoredKey(host, pass.storeKeys, key(session))

    const folder = await sessionFolder(host, session)
    if (folder) await removeFolders(host, [folder])
  }
}

/** Whether the outbox folder `name` holds a record after `acknowledged`. One that can't be read may. */
async function holdsRecordsAfter(host: Host, name: string, acknowledged: number): Promise<boolean> {
  if (!FOLDER_NAME.test(name)) return true

  const folder = `${outbox}/${name}`
  if (!await host.fs.exists(folder)) return false

  return (await host.fs.list(folder)).some((entry) => {
    const sequence = /^([1-9][0-9]*)-[0-9]+\.json$/.exec(entry.name)?.[1]
    return sequence !== undefined && Number(sequence) > acknowledged
  })
}

async function deleteStoredKey(host: Host, storeKeys: readonly string[], storeKey: string) {
  if (storeKeys.includes(storeKey)) await deleteStoreKey(host, storeKey)
}
