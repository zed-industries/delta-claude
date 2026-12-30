/**
 * Recording a Claude conversation forked from a recorded one, as `/fork` and `/branch` make it. The fork
 * records into a subthread of the parent's thread that holds the parent's conversation through the fork
 * point. A fork that starts in the parent's checkout shares its worktrees; one Claude Desktop started in
 * a Git worktree of its own attaches that checkout instead.
 */
import type { ApiMessage } from 'claude-code'
import { requireContract, threadCreate } from '../cli/delta-cli'
import { DeltaCommandError, FORK_CONTRACT_VERSION } from '../cli/thread-commands'
import { isJsonObject } from '../core/json'
import { samePath } from '../core/paths'
import {
  type Binding, boundDirectory, type ExportEnd, load, producerOf, save, savedSessions, serial, storedBinding,
  transcriptPathOf,
} from '../core/session-state'
import type { Host } from '../core/host'
import { expectedTranscript } from '../core/transcript'
import { messageUpdates } from '../recording/content'
import { stageRecord } from '../recording/delivery'
import { snapshotMessages } from '../recording/snapshot'
import { attachWorktree } from './checkout'
import { checkoutRoot } from './share'
import { readRows } from './transcript-rows'

/**
 * How many of the fork's last shared rows are tried as its fork point, one request each. A row the parent
 * never recorded, such as a slash command's or one drawn from Delta, is skipped for the one before it.
 */
const MAX_FORK_POINTS = 32
/**
 * How much of a transcript's start, and then its end, is read to tell whether it is a fork. `/fork`
 * writes its `derived-from` row among the first rows and `/branch` marks the first rows it copies,
 * while Claude Desktop writes `derived-from` after its copy, which a starting fork's file ends with.
 */
const FORK_WINDOW_BYTES = 64 * 1024

/**
 * The `derived-from` sources that copied a conversation. Others only name a related session, such as
 * `launch` for the session whose `claude --bg` started this one.
 */
const COPIED_VIA = new Set(['fork', 'background', 'branch'])

/** The session a forked transcript was copied from, and the name Claude gave the fork. */
export type ForkOrigin = { parent: string; name?: string }

/**
 * Where this session was forked from, ignoring markers inherited in the copied transcript.
 * `/fork` writes a `derived-from` row; `/branch` stamps its copied rows with `forkedFrom`.
 */
export function forkOriginOf(rows: readonly unknown[], session: string): ForkOrigin | undefined {
  let parent: string | undefined
  let name: string | undefined
  for (const row of rows) {
    if (!isJsonObject(row) || row.sessionId !== session) continue
    if (row.type === 'agent-name' && typeof row.agentName === 'string' && row.agentName.trim()) name = row.agentName
    if (parent) continue
    if (row.type === 'derived-from' && Array.isArray(row.sessions)) {
      // Desktop lists inherited sources first, then appends the immediate parent.
      const source = row.sessions.findLast((entry) => isJsonObject(entry) && entry.type === 'claude_code_session' &&
        typeof entry.id === 'string' && entry.id !== session && typeof entry.via === 'string' && COPIED_VIA.has(entry.via))
      if (isJsonObject(source) && typeof source.id === 'string') parent = source.id
    } else if (isJsonObject(row.forkedFrom) && typeof row.forkedFrom.sessionId === 'string') {
      parent = row.forkedFrom.sessionId
    }
  }
  return parent ? { parent, ...name ? { name } : {} } : undefined
}

/**
 * The ids a fork point can be named by, latest first: for each message row the fork shares with its
 * parent, the id of the last record recording made of it, and where a batch the parent exported ended,
 * that batch's last record. SDK forks name copied rows with the immediate parent's ids in `forkedFrom`.
 */
export function forkPoints(
  rows: readonly unknown[], parentRows: ReadonlySet<string>, exports: readonly ExportEnd[] = [], parentSession?: string,
): string[] {
  const points: string[] = []
  for (const row of rows) {
    if (!isJsonObject(row) || typeof row.uuid !== 'string') continue
    const parentId = parentRowId(row, parentSession)
    if (!parentRows.has(parentId)) continue
    const entry = messageRow(row)
    const last = entry && messageUpdates(entry.message, parentId).at(-1)
    const id = last?.messageId ?? last?.toolCallId
    if (typeof id === 'string') points.push(id)
    // An exported batch ends after every row it covered, so its last record is the later fork point.
    for (const end of exports) if (end.throughRow === parentId) points.push(end.lastRecord)
  }
  return [...new Set(points.reverse())]
}

/**
 * Desktop can fork at the last reply without copying the share command. Move an export's bookmark
 * back over Claude's bookkeeping, but never past a conversation row or an unknown boundary.
 */
export function exportForkPoints(parentRows: readonly unknown[], exports: readonly ExportEnd[]): ExportEnd[] {
  const byId = new Map(parentRows.flatMap((row) =>
    isJsonObject(row) && typeof row.uuid === 'string' ? [[row.uuid, row] as const] : []))
  return exports.map((end) => {
    let id = end.throughRow
    const visited = new Set<string>()
    while (!visited.has(id)) {
      visited.add(id)
      const row = byId.get(id)
      if (!row) break
      const entry = messageRow(row)
      if (entry && snapshotMessages([entry.message]).length) return { ...end, throughRow: id }
      const bookkeeping = row.type === 'attachment' ||
        row.type === 'system' && row.subtype === 'stop_hook_summary' ||
        row.type === 'user' && (row.isMeta === true || entry !== undefined)
      if (!bookkeeping || typeof row.parentUuid !== 'string') break
      id = row.parentUuid
    }
    return end
  })
}

/**
 * The messages the fork added after the history it shares with its parent, each with its row's id, by
 * which live recording names its records too.
 */
export function forkedMessages(rows: readonly unknown[], parentRows: ReadonlySet<string>, parentSession?: string): MessageRow[] {
  return rows.flatMap((row) => {
    const entry = messageRow(row)
    if (!entry || !isJsonObject(row) || parentRows.has(parentRowId(row, parentSession))) return []
    // Framing a person never wrote, such as a command's echo, is left out as a share's export leaves it.
    const [kept] = snapshotMessages([entry.message])
    return kept ? [{ uuid: entry.uuid, message: kept }] : []
  })
}

function parentRowId(row: Record<string, unknown>, parentSession?: string): string {
  const source = row.forkedFrom
  return parentSession && isJsonObject(source) && source.sessionId === parentSession && typeof source.messageUuid === 'string'
    ? source.messageUuid : row.uuid as string
}

/** A transcript row holding a message of the conversation, and the row's id. */
type MessageRow = { uuid: string; message: ApiMessage }

function messageRow(row: unknown): MessageRow | undefined {
  if (!isJsonObject(row) || typeof row.uuid !== 'string' || row.isMeta === true) return
  if (row.type !== 'user' && row.type !== 'assistant') return
  const message = row.message
  if (!isJsonObject(message)) return
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
  if (!Array.isArray(content)) return
  // Transcript rows hold the Messages API content that recording converts.
  return { uuid: row.uuid, message: { role: row.type, content } as ApiMessage }
}

/** Whether Claude forked `session` from a session that records into Delta. */
export async function isRecordedFork(host: Host, session: string): Promise<boolean> {
  return await recordedForkOf(host, session) !== undefined
}

/**
 * Record `session` into a fork of the thread its parent records, when Claude forked it from a recorded
 * session. The fork is a subthread holding the parent's conversation through the last row both share,
 * and the session records into it as a producer of its own, from the start.
 */
export async function adoptFork(host: Host, session: string, isCurrent: () => boolean): Promise<Binding | undefined> {
  const fork = await recordedForkOf(host, session)
  if (!fork || !isCurrent()) return
  const { transcript, origin, parent } = fork
  const ownCheckout = await forkCheckout(host, parent)
  if (!isCurrent()) return
  const rows = await readRows(host, transcript)
  const parentTranscript = await readRows(host, parent.transcript)
  const parentRows = new Set(parentTranscript.flatMap((row) =>
    isJsonObject(row) && typeof row.uuid === 'string' ? [row.uuid] : []))
  const points = forkPoints(rows, parentRows,
    parent.exports?.length ? exportForkPoints(parentTranscript, parent.exports) : [], origin.parent)
  let created: Awaited<ReturnType<typeof threadCreate>> | undefined
  for (const after of points.slice(0, MAX_FORK_POINTS)) {
    if (!isCurrent()) return
    try {
      created = await threadCreate(host, {
        externalId: session,
        parent: {
          reference: parent.locator ?? parent.thread, name: origin.name,
          fork: { externalId: producerOf(parent), after, withoutWorktrees: forksWithoutWorktrees(parent, ownCheckout) },
        },
      })
      break
    } catch (error) {
      // The parent recorded nothing of this row, so the fork point is an earlier one.
      if (!(error instanceof DeltaCommandError && error.code === 'invalid_reference')) throw error
    }
  }
  if (!created) throw new Error(`Delta has no record of where this conversation was forked from session ${origin.parent}`)
  const thread = created.thread_id
  const locator = typeof created.reference === 'string' ? created.reference : undefined
  // Until the attach succeeds nothing is bound, so a later start retries it on the same subthread.
  const checkout = ownCheckout
    ? { checkout: ownCheckout, checkoutReference: await attachWorktree(host, ownCheckout, thread, undefined, undefined, session) }
    : { checkout: parent.checkout, checkoutReference: parent.checkoutReference }
  return serial(async () => {
    const current = await load(host, session)
    if (current.thread || !isCurrent()) return
    let forked: Binding = {
      ...current, thread, ...locator ? { locator } : {}, snapshot: true, transcript, forkedFrom: parent.thread,
      ...checkout.checkout ? { checkout: checkout.checkout } : {},
      ...checkout.checkoutReference ? { checkoutReference: checkout.checkoutReference } : {},
      // A fork of a session shared outside Git shares from the same directory, as its parent did.
      ...!checkout.checkout && parent.neutralDirectory ? { neutralDirectory: parent.neutralDirectory } : {},
      ...parent.autoUpload ? { autoUpload: parent.autoUpload } : {},
      ...parent.organization ? { organization: parent.organization } : {},
      ...parent.visibility ? { visibility: parent.visibility } : {},
    }
    // What the fork said before it recorded, read last so a row stored after this records live.
    for (const { uuid, message } of forkedMessages(await readRows(host, transcript), parentRows, origin.parent)) {
      for (const update of messageUpdates(message, uuid, undefined, { root: boundDirectory(forked) }))
        forked = await stageRecord(host, forked, { update })
    }
    await save(host, forked)
    return forked
  })
}

/**
 * Whether a fork's thread starts without its parent's worktrees: when the fork works in a checkout of its
 * own, and when the parent was shared outside Git. Such a fork mounts none of the checkouts added to its
 * parent, so it would list worktrees nothing syncs while its edits reached the parent's thread.
 */
export function forksWithoutWorktrees(
  parent: Pick<Binding, 'checkout' | 'neutralDirectory'>, ownCheckout: string | undefined,
): boolean {
  return !!ownCheckout || (!parent.checkout && !!parent.neutralDirectory)
}

/**
 * The checkout a fork works in when it is not its parent's, such as the Git worktree Claude Desktop
 * gives a fork of a worktree session; undefined when the fork shares the parent's checkout. A fork
 * outside any Git checkout fails, which leaves it unrecorded.
 */
async function forkCheckout(host: Host, parent: Binding): Promise<string | undefined> {
  if (!parent.checkout) return
  const root = await checkoutRoot(host)
  return samePath(root, parent.checkout) ? undefined : root
}

/** Whether a session other than `session` records in a way a fork of it could be adopted. */
async function anyForkParent(host: Host, session: string): Promise<boolean> {
  for (const other of await savedSessions(host)) {
    if (other === session) continue
    const binding = await storedBinding(host, other)
    if (binding && canParentFork(binding)) return true
  }
  return false
}

/**
 * Whether a fork of the session bound by `binding` can record into a fork of its thread. A joined
 * session works in Delta's mounts rather than a checkout the fork starts in.
 */
function canParentFork(binding: Binding): binding is Binding & { thread: string; transcript: string } {
  return !!binding.thread && !!binding.snapshot && !binding.joined && !!binding.transcript
}

/** A fork of a recorded session: its transcript, where Claude forked it from, and that session's binding. */
type RecordedFork = { transcript: string; origin: ForkOrigin; parent: Binding & { thread: string; transcript: string } }

/** The fork `session` is of a recorded session; a transcript that is missing or unreadable is no fork. */
async function recordedForkOf(host: Host, session: string): Promise<RecordedFork | undefined> {
  let transcript: string | undefined
  let origin: ForkOrigin | undefined
  try {
    // Only a fork of a recorded session is adopted, so without one the transcript isn't read.
    if (!await anyForkParent(host, session)) return
    transcript = transcriptPathOf(session) ?? await expectedTranscript(host, session)
    if (!transcript || !await host.fs.exists(transcript)) return
    origin = forkOriginOf(await readRows(host, transcript, { limit: FORK_WINDOW_BYTES }), session)
    const size = origin ? 0 : (await host.fs.stat(transcript)).size
    if (size > FORK_WINDOW_BYTES) {
      origin = forkOriginOf(await readRows(host, transcript, { offset: size - FORK_WINDOW_BYTES }), session)
    }
  } catch { return }
  if (!origin) return
  const parent = await storedBinding(host, origin.parent)
  if (!parent || !canParentFork(parent)) return
  // An older Delta cannot fork a thread at a recorded point, so the fork goes unrecorded.
  try { if (await requireContract(host, session) < FORK_CONTRACT_VERSION) return }
  catch { return }
  return { transcript, origin, parent }
}
