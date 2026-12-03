/**
 * Each Claude session's state in this process and its binding in its folder of saved state: which
 * session is recorded now, the join and share in flight, checkout pauses, and loading and saving
 * bindings one at a time.
 */
import type { EventName, HookFor, MatchedHook, Timer } from 'claude-code'
import { type Execution, restoreBinding, withAcknowledged } from './binding'
import { isJsonObject } from './json'
import {
  CLAIM_UNVERIFIED_NOTICE, claimHeld, claimRefused, holdsClaim, recordedElsewhereNotice, recorderElsewhere, releaseClaim,
} from './claims'
import type { Update } from '../recording/content'
import type { Handoff } from '../sharing/handoff'
import type { JoinPlan, JoinRequest } from '../sharing/join'
import { DrawnRows } from '../watch/row-delivery'
import type { ShareRequest } from '../sharing/share'
import type { ShareAudience } from '../sharing/share-audience'
import { loadStateFile, type SavedState, saveStateFile } from './state-file'
import type { SavedLedger } from '../watch/ledger'
import type { ShownRows } from '../watch/shown-rows'
import { errorText } from './text'
import { claudeConfigDir } from './transcript'
import { DeltaSendError, type ThreadMount, type ThreadUpload } from '../cli/thread-commands'
import { ToolRecords } from '../recording/tool-records'
import type { Host } from './host'

/** The hook registered for event `E` with matcher `M`, for a handler body that lives in a feature module. */
type HookOf<E extends EventName, M> = [M] extends [undefined] ? HookFor<E> : MatchedHook<E, M>
/** The event a hook on `E`, registered with matcher `M`, receives. */
export type HookEvent<E extends EventName, M = undefined> = Parameters<HookOf<E, M>>[1]
/** The `next` a hook on `E`, registered with matcher `M`, receives. */
export type HookNext<E extends EventName, M = undefined> = Parameters<HookOf<E, M>>[2]
/** The upload a repository's policy asks an automatic session for. */
export type AutoUpload = { mode: 'private' | 'organization'; organization: string }
export type Binding = {
  session: string
  thread?: string
  /** Created during automatic setup, but not ready for delivery until its checkout mounts. */
  pendingActivation?: { thread: string; refusal?: { band: string; transcript: string } }
  /** The pasted locator remains resolvable after restarting with an empty local Delta cache. */
  locator?: string
  /** A session working in mounted copies of a thread's worktrees, not a checkout attached by this session. */
  joined?: true
  /** A fresh session awaiting its verified directory transition; recording stays disabled. */
  joinTransition?: JoinPlan
  /** Last confirmed location of a shared session's attached checkout, not proof that the thread still owns it. */
  checkout?: string
  checkoutReference?: string
  /**
   * The checkout this session left for a worktree Claude made with EnterWorktree. `checkout` is that
   * worktree until ExitWorktree, which attaches this one to the thread again.
   */
  worktreeReturn?: { checkout: string; checkoutReference: string }
  /** User checkouts added to the thread, separate from Delta's joined mounts. */
  additionalCheckouts?: { directory: string; reference: string }[]
  /**
   * The directory outside any Git checkout a session was shared from. Such a session has no checkout
   * of its own: it syncs the conversation, and only the checkouts added to it in `additionalCheckouts`.
   */
  neutralDirectory?: string
  /** Local identity saved before membership, so a lost attach receipt cannot create another worktree. */
  pendingWorktree?: { directory: string; reference: string }
  /**
   * A joined session's mount owner: its Claude session ID, or for a session that took over a
   * Desktop hand-off, the owner the offering tab mounted under.
   */
  owner?: string
  /**
   * The directory a joined session works in: its thread's first worktree's checkout, or in Claude
   * Code Desktop the checkout or thread folder Desktop started it in.
   */
  directory?: string
  /** Every worktree of a joined session's thread, as the last `thread mount` placed them. */
  mounts?: ThreadMount[]
  url?: string
  /**
   * Paused with `/delta pause`, at this point in the conversation: nothing it says is recorded and
   * `snapshot` is cleared, but its thread, producer and sequence stay, so `/delta share` resumes the same
   * thread and adds what was said since.
   */
  stopped?: StopPoint
  /** The audience Delta reports for the thread, shown apart from the link. */
  visibility?: 'private' | 'organization' | 'unlisted'
  /** Delta's background upload of this thread, as status last reported it. */
  upload?: ThreadUpload
  /**
   * Delta confirmed this automatic session's first background upload. Recorded so the first-upload
   * operation stays over even if a later per-turn sync reports `uploading` again.
   */
  uploaded?: true
  /**
   * Set on a session that Delta's background uploader syncs: one this plugin created from the
   * repository's policy, or one shared with "Just me". Such a session may participate while its
   * thread is still local-only.
   */
  autoUpload?: AutoUpload
  /**
   * The organization a shared session's thread was created under: the repository's saved team, or for
   * "Just me" without one, the organization selected in Delta.
   */
  organization?: string
  /**
   * When the session really ended, from the engine clock. Absent while it may still be live, so a
   * session in another process is never pruned; pruned sessions can no longer resume into their thread.
   */
  endedAt?: number
  snapshot: boolean
  captureFailure?: string
  next: number
  /** The last sequence Delta acknowledged; the records after it, before `next`, wait in the outbox. */
  acknowledged: number
  execution?: Execution
  lastTurnSequence?: number
  /** The last session title recorded for the thread, so each change is recorded once. */
  title?: string
  /** The agent IDs of the subagents this session records, each with a binding of its own. */
  children?: string[]
  /**
   * The session started in a checkout Delta manages for `thread`, and chose how to work there: in a
   * subthread of its own, joined in place in a checkout of the same worktrees mounted for it, or
   * without syncing. Either choice is final for the session; a resume does not ask again.
   */
  managedCheckout?: { thread: string; choice: 'subthread' | 'off' }
  /**
   * The Delta producer this conversation records as, and its outbox folder: the session that
   * started recording. A session that took the conversation over keeps it, so the thread sees one
   * participant whose sequence continues. Absent means this session's own ID.
   */
  producer?: string
  /** Where Claude last reported this session's transcript; a `/cd` can move it. */
  transcript?: string
  /**
   * Where each batch a share or resume exported ended, oldest first. Exported records are named by
   * their place in the batch rather than by transcript row, so a fork of this session finds the
   * last one through the row the batch ended at.
   */
  exports?: ExportEnd[]
  /**
   * The thread whose conversation, through its fork into this session's thread, Claude copied into
   * this session's transcript. The watch treats that inherited history as already in Claude's context.
   */
  forkedFrom?: string
  /**
   * The session Claude Code continued this conversation in, as backgrounding does. That session
   * owns the binding, its outbox, and its mounts from then on; this one records nothing more.
   */
  continuedIn?: string
}

/**
 * Where a conversation stood when Delta was paused: a digest of Claude's last reply, absent before
 * its first, and the sequence the thread had reached.
 */
export type StopPoint = { reply?: string; sequence: number }

/** The last transcript row an exported batch covered, and the id of its last record. */
export type ExportEnd = { throughRow: string; lastRecord: string }

/** The producer a binding records as; see {@link Binding.producer}. */
export function producerOf(binding: { session: string; producer?: string }): string {
  return binding.producer ?? binding.session
}

/**
 * The session this process records: `session` is the one activation last made current, `epoch`
 * counts activations and session ends so work begun under an earlier one can tell it is stale, and
 * `activating` names the session an activation is underway for.
 */
export const activation = { session: '', epoch: 0, activating: '' }

/**
 * A check that `session` is still the recorded session, under the activation current when the check
 * was made: it turns false once the session ends, another is recorded, or this one is activated again.
 */
export function stillActive(session: string): () => boolean {
  const epoch = activation.epoch
  return () => activation.session === session && activation.epoch === epoch
}
let queue: Promise<unknown> = Promise.resolve()
/**
 * The join and the share running now, and a share asked for while its session's turn ran, with whom;
 * that one starts when the turn ends.
 */
export const requests: { join?: JoinRequest; share?: ShareRequest; shareAfterTurn?: { session: string; audience?: ShareAudience } } = {}
/**
 * `watcher`: observation is not live; the next live watch connection lifts it.
 * `verification`: a checkout check failed; a passing check lifts it.
 * `checkout`: Delta reports the session's own checkout unavailable; a passing check lifts it. Unlike
 * `verification`, it stops delivery but not Claude in a session that records offline.
 * `delivery`: Delta refused a record or the thread; only explicit share/join recovery lifts it.
 * `move`: the session's checkout is moving into or out of a worktree of Claude's, detached from the
 * thread meanwhile; the move lifts it when it ends.
 */
type CheckoutPause = 'watcher' | 'verification' | 'checkout' | 'delivery' | 'move'
/** One row waiting for its turn's start record, with the tool identity it later attributes. */
export type HeldRow = { update: Update; toolId?: string; turnId?: string }
export type SessionState = {
  binding?: Binding
  /** The first prompt of an unbound session looked again for a conversation it continues. */
  continuationRechecked?: true
  /** The recording sessions this one may continue, read once for every look; see `continuedFrom`. */
  recordingsInReach?: Promise<string[]>
  forkRechecked?: true
  captureFailure?: string
  /** Why checkout sharing is paused; each reason is lifted only by its own recovery. */
  pauses: Map<CheckoutPause, string | undefined>
  /** Delivery retry bookkeeping; see failDelivery. */
  retryAttempts: number
  retryTimer?: Timer
  deliveryNotice?: string
  /** Why sending is being retried, for the band while the retry waits. */
  retryReason?: string
  /** The next status read while Delta's background upload has not yet published the link; see followUpload. */
  uploadRefresh?: Timer
  uploadRefreshAttempts?: number
  unsaved: { updates: Update[]; turnSequence?: number }[]
  tools: ToolRecords
  cleanupTask?: Promise<void>
  cleanupError?: string
  /** The outbox folder and the sequence the next removal of delivered records goes through. */
  cleanupPlan?: { folder: string; acknowledged: number }
  cleanedThrough?: number
  nativeTurns: Map<string, number>
  aborting: Set<string>
  /** Turns that lost the shared thread, so their late output keeps its turn instead of waiting. */
  lostTurns: Set<string>
  /** Items whose command output row this session drew, so a retried model row draws nothing twice. */
  drawn: DrawnRows
  currentTurnId?: string
  /** A partial session transition must not silently become an unshared executing session. */
  joinFailure?: string
  /** A local prompt is entering, so remote rows wait until it is dropped or its turn completes. */
  promptEntering?: boolean
  /**
   * Rows held until `turn.start` fixes the turn they belong to: a composer prompt and any output
   * that reached a hook before its turn's scoped start was written. Recording them earlier would
   * name the turn before theirs, and Delta fences output naming a turn that no longer owns it.
   */
  heldRows?: HeldRow[]
  /** A joined session's mounts were confirmed in this process, and Claude was put in their directory. */
  mounted?: true
  /** A hand-off this Desktop tab offered, until a new session claims it or it expires. */
  offered?: Handoff
  /** A session that started in a hand-off's folder, joining it before its first prompt. */
  handoffClaim?: Promise<void>
  /** The session is moving into its subthread of the managed checkout it started in; prompts wait. */
  enteringSubthread?: true
  /** The session's ledger for the thread it records into, opened once for everything here that reads or saves it. */
  ledger?: { thread: string; opening: Promise<SavedLedger> }
  /** What each row the plugin added to the session's transcript draws. */
  shownRows?: ShownRows
  /** Another Claude process was found recording this session's thread; the band says so while it does. */
  recordedElsewhere?: true
  /**
   * Where the conversation stood when this process first could not confirm its claim on the session,
   * so that what is said until it can is added to the thread then.
   */
  unrecordedSince?: { reply?: string; empty: boolean; turns: number }
  /** The automatic recording a new session would have started, had its claim been confirmed. */
  automaticAfterClaim?: { root: string; upload: AutoUpload; turns: number }
  claimRetry?: Timer
  claimRetries?: number
  /**
   * The hand-off's opening line, turned into a one-word turn that is left out of the thread:
   * entering until its turn starts, then that turn's ID.
   */
  localTurn?: { turnId?: string }
  /**
   * Mounts are being restored for a resumed session; prompts wait. Separate from `mounted`, not a phase
   * of it: a restore mounts first and keeps prompts waiting until the watch has started.
   */
  restoring?: true
  /** A saved checkout's mount is being restored while prompts proceed and record locally. */
  restoringCheckout?: true
  /** The session is moving back from a worktree removed without ExitWorktree; later callers wait for it. */
  leavingRemovedWorktree?: Promise<'retry' | undefined>
  /**
   * The last failure a background checkout restore reported in the transcript, cleared when one
   * succeeds. The watcher retries the restore on each reconnect, and the same failure is said once.
   */
  restoreFailure?: string
  /**
   * The transcript said syncing was interrupted: the watch dropped, or Delta stopped syncing the
   * checkout. It says syncing resumed once both are back, and the band shows the session reconnecting.
   */
  interrupted?: true
  /**
   * For a checkout Delta stopped syncing without naming who holds it: `mounted` once a restore in the
   * current pause mounted it again, and `conflict` once a check after that still found it stopped, so
   * it was reported as another thread's and is no longer mounted again.
   */
  unownedRemount?: 'mounted' | 'conflict'
  /**
   * Why Delta refused to restore the saved checkout's mount for good, such as a folder it manages for
   * another thread. Prompts keep recording locally, and nothing restores the checkout again until an
   * explicit /delta-share or the session resumes.
   */
  checkoutRefusal?: string
  /**
   * Where Claude has to be between turns, and the checkouts it has to add, because the thread's
   * worktrees changed.
   */
  moveTo?: { workingDirectory: string; additionalDirectories: string[] }
  /**
   * A move is running. It outlasts `moveTo`, which a move clears before telling Claude where it went,
   * so a target that arrives meanwhile waits for the next turn's end rather than starting a second move.
   */
  moving?: true
  /** The latest handling of a `worktrees` event; the next one waits for it. */
  mountRefresh?: Promise<void>
  /** Added directories (`/add-dir`, `/delta-attach`), removals and restores of them run in order. */
  addingDirectories?: Promise<void>
  /** Last Desktop flag-layer directory grants; the first read is only a baseline. */
  desktopDirectoryGrants?: string[]
  /** Context rows for Claude that wait for a turn to end. */
  notes: string[]
  /**
   * Delta refused this offline session's recorded changes; the band offers Fork & Restore or
   * Discard, and prompts keep retrying delivery until the person resolves it or an append succeeds.
   */
  refusedOffline?: boolean
}
export const sessions = new Map<string, SessionState>()

export function stateFor(session: string): SessionState {
  let state = sessions.get(session)
  if (!state) {
    state = {
      notes: [], unsaved: [], pauses: new Map(), retryAttempts: 0, tools: new ToolRecords(), nativeTurns: new Map(),
      aborting: new Set(), lostTurns: new Set(), drawn: new DrawnRows(),
    }
    sessions.set(session, state)
  }
  return state
}

/** `notice` tells the person what to do, and is shown when a prompt is refused because of this pause. */
export function pauseCheckout(state: SessionState, reason: CheckoutPause, notice?: string) {
  state.pauses.set(reason, notice)
}

export function resumeCheckout(state: SessionState, reason: CheckoutPause) {
  state.pauses.delete(reason)
}

export function isPaused(state: SessionState) {
  return state.pauses.size > 0
}

export function pauseNotice(state: SessionState) {
  return [...state.pauses.values()].find((notice) => notice !== undefined)
    ?? `checkout sharing is paused; ${recoveryAdvice(state.binding)}`
}

export function serial<T>(task: () => Promise<T>): Promise<T> {
  const running = queue.then(task, task)
  queue = running.catch(() => {})
  return running
}

export function key(session: string) { return `session:${session}` }
export function ledgerKey(session: string) { return `appended:${session}` }
export function drawnRowKey(session: string, row: string) { return `drawn:${session}:${row}` }

export function recoveryCommand(binding?: Binding) {
  const locator = binding?.joinTransition?.locator ?? (binding?.joined ? binding.locator ?? binding.thread : undefined)
  return locator ? `/delta-join ${locator}` : '/delta-share'
}

/**
 * What to tell a person to do next when Delta is not ready. A session this plugin created itself
 * recovers on its own, so its advice never names `/delta share`, which stays the explicit publish
 * action for a manual session.
 */
export function recoveryAdvice(binding?: Binding): string {
  return binding?.autoUpload ? 'automatic recording retries on your next prompt' : `run ${recoveryCommand(binding)}`
}

/**
 * How to keep working without Delta when it can't recover a session on its own: `/delta pause`, offered
 * after an error text. A joined session works in a folder Delta mounted for it and can't be paused.
 */
export function pauseSessionHint(binding?: Binding): string {
  return binding?.joined || binding?.joinTransition ? '' : ' Run /delta pause to keep working without Delta in this session.'
}

/** The transcript path Claude last reported for each session in this process. */
const transcriptPaths = new Map<string, string>()

/** The transcript path Claude last reported for a session in this process. */
export function transcriptPathOf(session: string): string | undefined {
  return transcriptPaths.get(session)
}

/** Remember the transcript path Claude reported for a session, which its next save stores; whether it changed. */
export function rememberTranscriptPath(session: string, transcript: string): boolean {
  if (transcriptPaths.get(session) === transcript) return false
  transcriptPaths.set(session, transcript)
  return true
}

/** An ended session's transcript path is forgotten; a later save keeps the path it stored. */
export function forgetTranscriptPath(session: string) {
  transcriptPaths.delete(session)
}

/**
 * The folder holding `session`'s saved state, under the plugin's folder that every Claude process on
 * the machine shares. Undefined when Claude's configuration folder cannot be found.
 */
export async function sessionFolder(host: Host, session: string): Promise<string | undefined> {
  const root = await sessionsRoot(host)
  return root ? `${root}/${session}` : undefined
}

/** The folder of every session's saved state, once found: a process's environment does not change. */
let sessionsFolder: string | undefined

/** The folder holding each session's folder. Undefined when Claude's configuration folder cannot be found. */
export async function sessionsRoot(host: Host): Promise<string | undefined> {
  if (!sessionsFolder) {
    const config = await claudeConfigDir(host)
    if (config) sessionsFolder = `${config}/delta-plugin/sessions`
  }
  return sessionsFolder
}

/** The save running or waiting for each state file, by its path. */
const stateSaves = new Map<string, Promise<void>>()

/**
 * Save `value` as the state file at `path`, after any save of that file this process began earlier:
 * two saves of one file that overlap would share the file each is first written to.
 */
export function saveState(host: Host, path: string, value: unknown): Promise<void> {
  return afterSaves(path, () => saveStateFile(host, path, value))
}

function afterSaves<Result>(path: string, run: () => Promise<Result>): Promise<Result> {
  const running = (stateSaves.get(path) ?? Promise.resolve()).then(run)
  // What the next save waits behind: this one having finished, whether or not it failed. Its own
  // caller hears of a failure from `running`.
  const settled = running.then(() => {}, () => {})
  stateSaves.set(path, settled)
  // Nothing is kept for a file once its last save has finished.
  void settled.then(() => {
    if (stateSaves.get(path) === settled) stateSaves.delete(path)
  })
  return running
}

/**
 * Save `value` as the state file at `path` unless a whole value is saved there already, and report
 * whether the file now holds one. `value` is what an earlier version of the plugin kept in the
 * store: anything saved since is newer than it, and it replaces a file that is damaged.
 */
export function adoptState(host: Host, path: string, value: unknown): Promise<boolean> {
  return afterSaves(path, async () => {
    const saved = await loadStateFile(host, path)
    if (saved.kind === 'value') return true
    await saveStateFile(host, path, value)
    const written = await loadStateFile(host, path)
    return written.kind === 'value' && JSON.stringify(written.value) === JSON.stringify(value)
  })
}

/**
 * The state file at `path`, or what an earlier version of the plugin left under `storeKey` where the
 * file holds no whole value.
 */
export async function loadStateOrStored(
  host: Host, path: string | undefined, storeKey: string,
): Promise<SavedState | { kind: 'stored'; value: unknown }> {
  const saved: SavedState = path ? await loadStateFile(host, path) : { kind: 'empty' }
  if (saved.kind === 'value') return saved

  const stored = await host.store.get(storeKey)
  if (stored !== undefined && stored !== null) return { kind: 'stored', value: stored }

  // A key is deleted once its file holds its value, which may have happened since the file was read.
  return path ? loadStateFile(host, path) : saved
}

/**
 * Save the binding of a session this process records. A session another Claude process records is
 * refused: two writers of one binding would hand out the same sequences.
 */
export async function save(host: Host, value: Binding, isCurrent = () => true) {
  if (!await holdsClaim(host, value.session)) {
    const recorder = recorderElsewhere(value.session)
    throw new Error(recorder ? recordedElsewhereNotice(recorder) : CLAIM_UNVERIFIED_NOTICE)
  }
  // A recording session keeps its transcript's latest path, so a continuation can find the record
  // Claude Code appends there.
  const transcript = transcriptPathOf(value.session)
  if (transcript && value.thread && value.transcript !== transcript) value = { ...value, transcript }
  await writeBinding(host, value)
  // A session already ended and pruned must not be recreated by a late write.
  const state = sessions.get(value.session)
  if (state && isCurrent()) state.binding = value
}

async function writeBinding(host: Host, value: Binding) {
  const folder = await sessionFolder(host, value.session)
  if (!folder) throw new Error('Cannot locate Claude configuration; set CLAUDE_CONFIG_DIR.')
  await saveState(host, `${folder}/binding`, value)
}

/**
 * Tell the process recording `parent` that its conversation continues in `session`, which records it
 * from now on. That process may still be saving its binding, so the mark is a file of its own beside
 * the binding, which every read of the binding takes in. A binding an earlier version of the plugin
 * left in the store is marked there, where that version reads it.
 */
export async function markContinued(host: Host, parent: Binding, session: string) {
  const folder = await sessionFolder(host, parent.session)
  if (folder && (await loadStateFile(host, `${folder}/binding`)).kind === 'value')
    await host.fs.write(`${folder}/continued-in`, `${session}\n`)
  else {
    // Marked as that version saved it, which is the shape it reads.
    const stored = await host.store.get(key(parent.session))
    if (isJsonObject(stored)) await host.store.set(key(parent.session), { ...stored, continuedIn: session })
  }
}

/** The session a `markContinued` named for the conversation saved in `folder`, once written whole. */
async function continuationMark(host: Host, folder: string): Promise<string | undefined> {
  let text: string
  try { text = await host.fs.read(`${folder}/continued-in`) }
  catch { return }
  return text.endsWith('\n') && text.trim() ? text.trim() : undefined
}

/**
 * A session's saved binding: `damaged` when its file is not one this saved, and undefined when it was
 * never saved. A session an earlier version of the plugin saved has its binding in the store until
 * its first save here.
 */
async function savedBinding(host: Host, session: string): Promise<Binding | 'damaged' | undefined> {
  const folder = await sessionFolder(host, session)
  const saved = await loadStateOrStored(host, folder && `${folder}/binding`, key(session))
  // Only this plugin writes its store, so the value is taken to have a binding's shape. A key still
  // there stands in for a damaged file as well as for one never written.
  if (saved.kind === 'stored') return withAcknowledged(saved.value as Binding)
  if (saved.kind === 'damaged') return 'damaged'
  if (saved.kind === 'empty') return
  // A binding that `clearBinding` removed.
  if (saved.value === null) return
  // Only this plugin writes binding files, so the value is taken to have a binding's shape;
  // `restoreBinding` checks the fields delivery needs.
  const binding = withAcknowledged(saved.value as Binding)
  const continuedIn = binding.continuedIn ?? await continuationMark(host, `${folder}`)
  return continuedIn ? { ...binding, continuedIn } : binding
}

/** The binding saved for `session`, as this plugin wrote it, whoever holds its claim. */
export async function storedBinding(host: Host, session: string): Promise<Binding | undefined> {
  const saved = await savedBinding(host, session)
  return saved === 'damaged' ? undefined : saved
}

/** Whether `session` has saved state none of which can be read, as after a power cut mid-save. */
export async function bindingDamaged(host: Host, session: string): Promise<boolean> {
  return await savedBinding(host, session) === 'damaged'
}

/**
 * Every session with a saved binding: those with a folder of their own, and those an earlier version
 * of the plugin left in the store.
 */
export async function savedSessions(host: Host): Promise<string[]> {
  const keys = await listStoreKeys(host)
  const root = await sessionsRoot(host)
  let folders: string[] = []
  if (root) {
    try { folders = (await host.fs.list(root)).flatMap((entry) => entry.kind === 'dir' ? [entry.name] : []) }
    catch { /* no session has saved state yet */ }
  }
  return [...new Set([...folders, ...keys.flatMap((storeKey) => storeKey.startsWith('session:') ? [storeKey.slice('session:'.length)] : [])])]
}

/**
 * Make `session` unbound again, as if it had never been recorded. Its state file is saved as holding
 * nothing, not removed: with no file, a binding an earlier version left in the store would be read
 * in its place if the process stopped before that key was deleted.
 */
export async function clearBinding(host: Host, session: string) {
  const folder = await sessionFolder(host, session)
  if (folder) await saveState(host, `${folder}/binding`, null)
  // Only a session an earlier version saved has a key, and a store write is only made for one.
  if (await host.store.get(key(session)) !== undefined) await host.store.delete(key(session))
}

export async function listStoreKeys(host: Host): Promise<string[]> {
  try { return await host.store.keys() }
  catch (error) { throw new Error(`Couldn't list saved session state: ${errorText(error)}`, { cause: error }) }
}

/**
 * The binding of a session this process records. A session another Claude process records reads as
 * unbound here, so nothing in this process records, delivers or shares it.
 */
export async function load(host: Host, session: string): Promise<Binding> {
  let previous = await storedBinding(host, session)
  if (!previous || previous.session !== session) return unbound(session)

  if (!claimHeld(session)) {
    if (!await holdsClaim(host, session)) return unbound(session)

    // The process that recorded the session until now may have saved since the binding was read.
    previous = await storedBinding(host, session)
    if (!previous || previous.session !== session) return unbound(session)
  }

  return restoreBinding(previous)
}

/**
 * A session's saved binding whoever holds its claim. Only for the session a conversation moved here
 * from: Claude Code's own record names this session as its continuation.
 */
export async function loadUnclaimed(host: Host, session: string): Promise<Binding> {
  const previous = await storedBinding(host, session)
  if (!previous || previous.session !== session) return unbound(session)
  return restoreBinding(previous)
}

function unbound(session: string): Binding {
  return { session, snapshot: false, next: 1, acknowledged: 0 }
}

/** The directory a binding's records are checked against, or undefined while setup is incomplete. */
export function boundDirectory(binding?: Binding): string | undefined {
  if (!binding?.thread) return
  return binding.joined ? binding.directory : binding.checkout ?? binding.neutralDirectory
}

export async function report(host: Host, error: unknown) {
  // A delivery failure was already shown, with its retry or pause, where it was classified.
  if (error instanceof DeltaSendError) return
  const advice = recoveryAdvice(sessions.get(activation.session)?.binding)
  const text = `Delta sharing paused: ${errorText(error).replace(/\.$/, '')}. ${advice[0]!.toUpperCase()}${advice.slice(1)}.`
  await host.ui.status(text)
  await host.ui.log(text)
}

/**
 * A session that ended cancels the share it ran and a share it asked for after its turn, and the
 * join it ran, unless the end is that join's own `/clear` of the session it joins from.
 */
export function cancelRequestsOf(session: string, reason: string) {
  if (requests.share?.session === session) {
    requests.share.cancelled = true
    requests.share = undefined
  }
  if (requests.shareAfterTurn?.session === session) requests.shareAfterTurn = undefined
  if (requests.join && session === (requests.join.fresh ?? requests.join.session) &&
      !(requests.join.clearing && reason === 'clear' && session === requests.join.session)) {
    requests.join.cancelled = true
    requests.join = undefined
  }
}

/** A session that ended is no longer recorded here, and an activation underway for it is stale. */
export function endActivationOf(session: string) {
  if (activation.activating === session) {
    activation.epoch++
    activation.activating = ''
  }
  if (activation.session === session) activation.session = ''
}

/** Drop what an ended session held for its turns, mounts and timers; its binding and unsaved rows stay. */
export function resetRuntime(runtime: SessionState) {
  runtime.mounted = undefined
  runtime.restoring = undefined
  runtime.restoringCheckout = undefined
  runtime.restoreFailure = undefined
  runtime.interrupted = undefined
  runtime.unownedRemount = undefined
  runtime.checkoutRefusal = undefined
  runtime.moveTo = undefined
  runtime.notes = []
  runtime.nativeTurns.clear()
  runtime.tools.clear()
  runtime.lostTurns.clear()
  runtime.heldRows = undefined
  runtime.retryTimer?.cancel()
  runtime.retryTimer = undefined
  // Another process may record the session and add to both before it resumes here.
  runtime.ledger = undefined
  runtime.shownRows = undefined
  runtime.claimRetry?.cancel()
  runtime.claimRetry = undefined
  runtime.claimRetries = undefined
  runtime.unrecordedSince = undefined
  runtime.automaticAfterClaim = undefined
  runtime.uploadRefresh?.cancel()
  runtime.uploadRefresh = undefined
  runtime.uploadRefreshAttempts = 0
  runtime.currentTurnId = undefined
  runtime.promptEntering = false
}

/** Forget an ended session's state, unless rows not yet saved or a running outbox cleanup still need it. */
export function forgetRuntime(session: string, runtime: SessionState) {
  if (!runtime.unsaved.length && !runtime.cleanupTask && sessions.get(session) === runtime)
    sessions.delete(session)
}

/**
 * Mark when a session stopped here, on every end, a clear or a switch included: only a marked binding
 * can be pruned, since an unmarked one may be live in another Claude process.
 */
export async function markEnded(host: Host, session: string) {
  // The process that records the session marks its end; for any other, the session is still live.
  if (claimRefused(session)) return
  try {
    const stored = await storedBinding(host, session)
    if (stored?.session === session && stored.endedAt === undefined)
      await writeBinding(host, { ...stored, endedAt: await host.clock.now() })
  } catch { /* a session that cannot record its end is simply never pruned */ }
}

/** Let another Claude process record a session that ended here. */
export async function releaseSession(host: Host, session: string) {
  // A claim that can't be removed now is removed once this process is gone.
  try { await releaseClaim(host, session) } catch {}
}
