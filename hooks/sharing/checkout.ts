/**
 * A shared session's own checkout in Delta: the local worktree that identifies it, its membership in
 * the session's thread, and the `worktree mount` that keeps it synchronized while the session runs,
 * restored when the session resumes, and moved to a worktree Claude makes with EnterWorktree and back.
 */
import { clearProgress, finishProgress, setProgress, threadOrganization } from '../band/band'
import {
  checkoutSyncing, hasWorktreeMount, requireContract, stopWorktreeMount, threadStatus, worktreeAttach, worktreeCreate,
  worktreeDetach, worktreeList, worktreeMount,
} from '../cli/delta-cli'
import { classifyCommandFailure, DeltaCommandError } from '../cli/thread-commands'
import { isJsonObject } from '../core/json'
import { isAbsolutePath, isWithin, pathKey, samePath } from '../core/paths'
import {
  activation, type Binding, type HookEvent, load, pauseCheckout, pauseSessionHint, producerOf, recoveryCommand,
  report, requests, resumeCheckout, save, serial, sessions, stateFor, stillActive,
} from '../core/session-state'
import type { Host } from '../core/host'
import { errorText } from '../core/text'
import { drain, recordsOffline } from '../recording/delivery'
import { autoActivating, finishRestoredActivation } from '../setup/activation'
import { organizationName, savedOrganization } from '../setup/organizations'
import { startParticipation } from './join'

/**
 * How long to wait for Delta to stop syncing a checkout after its mount ends. Delta bounds the final
 * upload at 5 seconds, then stops watching the directory.
 */
const RELEASE_BUDGET_MS = 6_000
/** How often a checkout whose mount ended is checked for Delta's release. */
const RELEASE_POLL_MS = 100
/**
 * How long one of those checks may take. It is its own allowance rather than what is left of
 * `RELEASE_BUDGET_MS`, so a slow `worktree list` late in the budget can still see the release.
 */
const RELEASE_CHECK_TIMEOUT_MS = 5_000
/** How long a move into or out of a worktree waits for the new checkout's mount; see `mountWithin`. */
const MOUNT_BUDGET_MS = 10_000

/** Reuse a checkout already bound on this machine, or create a new local worktree identity. */
export async function checkoutReference(
  host: Host, directory: string, check?: () => Promise<void>, session?: string,
): Promise<string> {
  const pending = session && await serial(() => load(host, session)).then((binding) => binding.pendingWorktree)
  if (pending && samePath(pending.directory, directory)) return pending.reference
  const matches = await worktreeList(host, directory, check)
  if (matches.length > 1)
    throw new Error(`${directory} has several local worktree identities; select the intended one in Delta before retrying`)
  if (matches.length) return matches[0]!
  const created = await worktreeCreate(host, directory, check)
  if (session) await serial(async () => {
    const binding = await load(host, session)
    await save(host, { ...binding, pendingWorktree: { directory, reference: created.reference } })
  })
  return created.reference
}

/**
 * Make the checkout `directory` a member of `thread`, without importing it or starting
 * synchronization, and return the reference Delta gave it. `known` is a reference already bound.
 */
export async function attachWorktree(
  host: Host, directory: string, thread: string, known?: string, check?: () => Promise<void>, session?: string,
): Promise<string> {
  const reference = known ?? await checkoutReference(host, directory, check, session)
  return (await worktreeAttach(host, reference, thread, check)).reference
}

/** Keep an existing user checkout synchronized until the Claude session ends. */
export async function mountCheckout(
  host: Host, binding: { session: string; checkout?: string; checkoutReference?: string },
  check?: () => Promise<void>,
): Promise<{ reference: string; directory: string }> {
  const { session, checkout, checkoutReference: reference } = binding
  if (!checkout || !reference) throw new Error('This session has no attached checkout to mount')
  return worktreeMount(host, { session, reference, directory: checkout, check })
}

/** Observe grants Desktop sends through flag settings instead of raising `DirectoryAdded`. */
export async function observeDesktopDirectories(host: Host, event: HookEvent<'settings.read'>) {
  // Older Claude Code versions raise settings.read without exposing its layers.
  if (event.source !== undefined || !('layers' in event) || !Array.isArray(event.layers) ||
      await host.env.entrypoint() !== 'claude-desktop') return
  const session = await host.session.id()
  const runtime = stateFor(session)
  const { granted, added } = desktopGrantChanges(event.layers, runtime.desktopDirectoryGrants)
  runtime.desktopDirectoryGrants = granted
  if (!added.length || activation.session !== session) return
  // Return the settings before doing any Delta I/O; Claude is still applying the permission update.
  host.clock.after(0, () => {
    if (sessions.get(session) !== runtime) return
    const current = runtime.desktopDirectoryGrants ?? []
    for (const path of added)
      if (current.some((grant) => samePath(grant, path))) void addDirectory(host, session, path)
  })
}

/** Only changes to the host's flag layer count; the first snapshot is a baseline. */
export function desktopGrantChanges(layers: readonly unknown[], previous?: readonly string[]) {
  const flag = layers.find((layer) => isJsonObject(layer) && layer.source === 'flag')
  const settings = isJsonObject(flag) ? flag.settings : undefined
  const permissions = isJsonObject(settings) ? settings.permissions : undefined
  const directories = isJsonObject(permissions) ? permissions.additionalDirectories : undefined
  const granted = Array.isArray(directories) ? directories.filter(isAbsolutePath) : []
  const added = previous ? granted.filter((path) => !previous.some((existing) => samePath(existing, path))) : []
  return { granted, added }
}

/**
 * What adding a directory to a session's recording did: nothing while the session isn't recording,
 * nothing more for a checkout the thread already syncs here, attached its checkout, or why it couldn't.
 */
export type DirectoryOutcome =
  | { kind: 'not recording' } | { kind: 'present'; directory: string } | { kind: 'added'; directory: string }
  | { kind: 'failed'; reason: string }

/** Add a directory Claude accepted without changing its permissions or the primary checkout. */
export async function addDirectory(host: Host, session: string, added: string) {
  const active = stillActive(session)
  const outcome = await recordDirectory(host, session, added)
  if (!active()) return
  if (outcome.kind === 'added')
    await host.ui.log(checkoutAddedText(outcome.directory), { to: 'transcript' })
  if (outcome.kind === 'failed') {
    try { await host.ui.log(directoryFailureText(added, outcome.reason), { to: 'transcript' }) }
    catch { /* a closed surface may refuse the notice; later adds still need to run */ }
  }
}

/** Confirm an explicit add or a checkout added through Claude's `/add-dir`. */
export function checkoutAddedText(directory: string): string {
  return `Added ${directory} to this Delta thread.`
}

/** What an explicit attachment reports, after the share if one was needed. */
export function attachmentText(outcome: DirectoryOutcome, directory: string): string {
  switch (outcome.kind) {
    case 'not recording': return `Delta couldn't attach ${directory} because this session isn't syncing.`
    case 'present': return `Delta already syncs ${outcome.directory} in this session's thread.`
    case 'added': return checkoutAddedText(outcome.directory)
    case 'failed': return `Delta could not record files in ${directory}: ${outcome.reason}.`
  }
}

/**
 * Attach the Git checkout `added` lies in to the session's recording and keep it synchronized, after
 * any directory being added before it. A checkout whose Delta settings name another team than the
 * thread's is refused, so one team's code never syncs into another's thread.
 */
export async function recordDirectory(
  host: Host, session: string, added: string, sharing?: NonNullable<typeof requests.share>,
): Promise<DirectoryOutcome> {
  const runtime = sessions.get(session)
  if (!runtime || activation.session !== session) return { kind: 'not recording' }
  const active = stillActive(session)
  return inDirectoryOrder(runtime, async (): Promise<DirectoryOutcome> => {
    await autoActivating.get(session)
    const binding = runtime.binding
    if (!active() || !binding?.snapshot || !binding.thread || binding.stopped || binding.continuedIn ||
        binding.joinTransition || requests.join || requests.share !== sharing || sharing?.cancelled)
      return { kind: 'not recording' }
    const thread = binding.thread
    const check = async () => {
      if (!active() || await host.session.id() !== session || !active() ||
          runtime.binding?.thread !== thread || !runtime.binding.snapshot || requests.join ||
          requests.share !== sharing || sharing?.cancelled)
        throw new Error('The Delta recording changed while the directory was being added')
    }
    const result = await host.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd: added })
    const directory = result.stdout.trim()
    if (result.exitCode !== 0 || result.isStdoutTruncated || !directory)
      throw new Error('It is not inside a Git checkout')
    await check()
    if ((binding.checkout && samePath(binding.checkout, directory)) ||
        binding.mounts?.some((tree) => samePath(tree.directory, directory))) return { kind: 'present', directory }
    await requireCheckoutOrganization(host, binding, directory)
    const existing = binding.additionalCheckouts?.find((tree) => samePath(tree.directory, directory))
    const worktrees = existing && (await threadStatus(host, thread, producerOf(binding))).worktrees
    const attached = worktrees?.status === 'available' &&
      worktrees.items.some((tree) => tree.reference === existing?.reference)
    if (attached && hasWorktreeMount(session, directory)) return { kind: 'present', directory }
    const reference = existing?.reference ?? await checkoutReference(host, directory, check)
    // Import before attaching so a failed mount doesn't advertise an empty worktree.
    await worktreeMount(host, { session, reference, directory, check })
    try {
      const attachedReference = attached ? reference : (await worktreeAttach(host, reference, thread, check)).reference
      await serial(async () => {
        const current = await load(host, session)
        await check()
        await save(host, {
          ...current,
          additionalCheckouts: [...(current.additionalCheckouts ?? []).filter((tree) =>
            !samePath(tree.directory, directory)), { directory, reference: attachedReference }],
        })
      })
    } catch (error) {
      await stopWorktreeMount(session, directory).catch(() => {})
      throw error
    }
    return { kind: 'added', directory }
  }).catch((error): DirectoryOutcome => ({ kind: 'failed', reason: directoryFailureReason(added, error) }))
}

/**
 * What removing a directory from a session's recording did: nothing while the session isn't recording,
 * nothing for a directory no added checkout holds, refused the session's own or its joined thread's
 * checkout (`gone` when it is the session's own and its folder no longer exists), detached an added
 * checkout, or why it couldn't.
 */
export type RemovedDirectory =
  | { kind: 'not recording' } | { kind: 'absent' } | { kind: 'own'; directory: string; gone: boolean }
  | { kind: 'removed'; directory: string } | { kind: 'failed'; reason: string }
  | { kind: 'ambiguous' | 'list'; directories: string[] }

/**
 * Stop syncing the added checkout `path` lies in, for `/delta-detach`: end its mount once Delta has taken
 * in its changes, detach it from the thread, and forget it so a resume doesn't mount it again. Its files
 * stay as they are. Runs after any directory being added, so it never races that checkout's attach.
 */
export async function removeDirectory(
  host: Host, session: string, target?: { path: string } | { name: string },
): Promise<RemovedDirectory> {
  const runtime = sessions.get(session)
  if (!runtime || activation.session !== session) return { kind: 'not recording' }
  const active = stillActive(session)
  return inDirectoryOrder(runtime, async (): Promise<RemovedDirectory> => {
    const binding = runtime.binding
    if (!active() || !binding?.snapshot || !binding.thread || binding.stopped || binding.continuedIn ||
        binding.joinTransition || requests.join || requests.share) return { kind: 'not recording' }
    const thread = binding.thread
    const protectedCheckouts = [...binding.checkout ? [{ directory: binding.checkout }] : [], ...binding.mounts ?? []]
    const additional = binding.additionalCheckouts ?? []
    if (!target) return { kind: 'list', directories: additional.map((tree) => tree.directory) }
    let path: string
    if ('path' in target) path = target.path
    else {
      const matches: string[] = []
      for (const { directory } of [...protectedCheckouts, ...additional]) {
        if (pathKey(directory).replace(/\/+$/, '').split('/').at(-1) === target.name &&
            !matches.some((match) => samePath(match, directory))) matches.push(directory)
      }
      if (!matches.length) return { kind: 'absent' }
      if (matches.length > 1) return { kind: 'ambiguous', directories: matches }
      path = matches[0]!
    }
    // Matched by path rather than Git, so a checkout deleted from disk can still be removed. The innermost
    // checkout holding `path` is the one meant, whether it was added or is the session's own.
    const own = innermost(protectedCheckouts.filter((tree) => isWithin(path, tree.directory)))
    const added = innermost(additional.filter((tree) => isWithin(path, tree.directory)))
    if (own && !(added && isWithin(added.directory, own.directory) && !samePath(added.directory, own.directory))) {
      const gone = !!binding.checkout && samePath(own.directory, binding.checkout) && !await host.fs.exists(own.directory)
      return { kind: 'own', directory: own.directory, gone }
    }
    if (!added) return { kind: 'absent' }
    try {
      await releaseCheckout(host, session, added.directory)
      if (!active()) throw new Error('The Delta recording changed while the directory was being removed')
      await worktreeDetach(host, added.reference, thread)
    } catch (error) {
      // The checkout is still in the thread, so it syncs again rather than sitting there unsynced until a
      // resume; another /delta-detach retries.
      const check = async () => {
        if (!active()) throw new Error('The Delta recording changed while the directory was being removed')
      }
      if (active()) {
        await worktreeMount(host, { session, reference: added.reference, directory: added.directory, check })
          .catch(() => { /* still saved, so a resume mounts it again */ })
      }
      throw error
    }
    await serial(async () => {
      const current = await load(host, session)
      await save(host, {
        ...current,
        additionalCheckouts: (current.additionalCheckouts ?? [])
          .filter((tree) => !samePath(tree.directory, added.directory)),
      })
    })
    return { kind: 'removed', directory: added.directory }
  }).catch((error): RemovedDirectory => ({ kind: 'failed', reason: errorText(error).replace(/[.\s]+$/, '') }))
}

/**
 * Run `work` after every add, remove and restore of the session's added checkouts queued before it, so
 * none of them sees another halfway through.
 */
async function inDirectoryOrder<T>(runtime: { addingDirectories?: Promise<void> }, work: () => Promise<T>): Promise<T> {
  const task = (runtime.addingDirectories ?? Promise.resolve()).then(work)
  const queued = task.then(() => {}, () => {})
  runtime.addingDirectories = queued
  try { return await task }
  finally { if (runtime.addingDirectories === queued) runtime.addingDirectories = undefined }
}

/** The checkout among `trees`, which all hold one path, that lies within all the others. */
function innermost<T extends { directory: string }>(trees: readonly T[]): T | undefined {
  return trees.reduce<T | undefined>((inner, tree) => !inner || isWithin(tree.directory, inner.directory) ? tree : inner, undefined)
}

function directoryFailureReason(directory: string, error: unknown): string {
  return errorText(managedCheckoutRefusal(error, directory)).replace(/[.\s]+$/, '')
}

function directoryFailureText(directory: string, reason: string): string {
  return `Delta could not record files in ${directory}: ${reason}. Claude can still use it.`
}

async function directoryFailure(host: Host, directory: string, error: unknown) {
  await host.ui.log(directoryFailureText(directory, directoryFailureReason(directory, error)), { to: 'transcript' })
}

/** Restore only this session's existing user checkouts; joined sessions get Delta's own mounts. */
export async function restoreAdditionalCheckouts(host: Host, binding: Binding, check: () => Promise<void>) {
  if (binding.joined) return
  const { session } = binding
  for (const checkout of binding.additionalCheckouts ?? []) {
    await check()
    // In order with /delta-attach and /delta-detach, and only while still saved, so a checkout removed
    // meanwhile stays removed.
    await inDirectoryOrder(stateFor(session), async () => {
      await check()
      const saved = (await serial(() => load(host, session))).additionalCheckouts
      if (!saved?.some((tree) => samePath(tree.directory, checkout.directory) && tree.reference === checkout.reference)) return
      try { await worktreeMount(host, { session, ...checkout, check }) }
      catch (error) {
        await check()
        await directoryFailure(host, checkout.directory, error)
      }
    })
  }
}

/** Whether `binding`'s saved user checkout has no mount command in this process. */
export function checkoutNeedsMount(session: string, binding: Binding): boolean {
  return !binding.joined && !!binding.checkout && !!binding.checkoutReference &&
    !hasWorktreeMount(session, binding.checkout)
}

/**
 * Reclaim a saved user checkout before resuming recording in its directory. A session that records
 * offline keeps taking prompts meanwhile: their records queue, and mounting the existing checkout
 * imports the edits they make. Delta waits for a connection before mounting a shared checkout, so
 * holding prompts for the mount would hold them for as long as the session is offline. A refusal
 * Delta marks permanent is reported once and not retried: another attempt would get the same answer.
 * A `quiet` restore, which reconnects after Delta stopped syncing, shows only a failure: the band
 * already says it is reconnecting.
 */
export function beginRestoreCheckout(host: Host, session: string, { quiet = false } = {}) {
  const runtime = stateFor(session)
  if (runtime.restoring || runtime.restoringCheckout || runtime.checkoutRefusal) return
  const background = recordsOffline(session, runtime.binding)
  if (background) runtime.restoringCheckout = true
  else runtime.restoring = true
  if (!quiet) setProgress(host, 'Restoring this checkout’s synchronization…', 'active')
  // /delta pause ends a restore still running, and stops a mount that comes up after it.
  const owns = () => activation.session === session && sessions.get(session) === runtime && !runtime.binding?.stopped
  host.clock.after(0, async () => {
    let mounted = false
    try {
      const binding: Binding = await serial(() => load(host, session))
      if (!owns()) return
      if (!binding.snapshot) await requireContract(host, session)
      if (!owns()) return
      const check = async () => {
        if (!owns()) throw new Error('The session ended while its checkout was being restored')
      }
      await mountCheckout(host, binding, check)
      mounted = true
      if (runtime.pauses.has('checkout')) runtime.unownedRemount = 'mounted'
      await restoreAdditionalCheckouts(host, binding, check)
      if (!owns()) return
      runtime.joinFailure = undefined
      if (binding.snapshot) {
        try { await startParticipation(host, session, binding, owns) }
        catch {
          // The watcher owns reconnects after a transient failure. Its first failed
          // attempt does not mean that restoring the checkout mount failed.
        }
      }
      if (!owns()) return
      // A quiet restore clears the failure an earlier attempt left on the band.
      if (!quiet) finishProgress(host, 'Restored checkout synchronization', 'done')
      else if (runtime.restoreFailure) clearProgress(host)
      runtime.restoreFailure = undefined
      await finishRestoredActivation(host, session, binding, owns)
    } catch (error) {
      if (!owns()) return
      // Prompts that record offline keep going, and the next one retries a restore that could still
      // succeed. Only Delta's own final answer to the mount stops that: steps after the mount, such as
      // delivery, fail for reasons of their own, and a share running meanwhile mounts the checkout itself.
      const permanent = background && !mounted && !requests.share && error instanceof DeltaCommandError &&
        classifyCommandFailure(error) === 'permanent'
      const refusal = managedCheckoutRefusal(error, runtime.binding?.checkout ?? 'this folder')
      const reason = errorText(refusal).replace(/[.\s]+$/, '')
      const text = permanent
        ? `Delta couldn't restore this checkout's synchronization and won't retry it in this session: ${reason}. Prompts still record locally.${pauseSessionHint(runtime.binding)}`
        : background
        ? `Delta couldn't restore this checkout's synchronization: ${errorText(error)}. Prompts still record locally, and Delta retries when it reconnects or on your next prompt.`
        : `Delta couldn't restore this checkout: ${errorText(error)}. Retry ${recoveryCommand(runtime.binding)}; the prompt was not submitted.${pauseSessionHint(runtime.binding)}`
      if (permanent) runtime.checkoutRefusal = text
      if (!background) runtime.joinFailure = text
      setProgress(host, text, 'error')
      const repeated = background && text === runtime.restoreFailure
      if (background) runtime.restoreFailure = text
      if (!repeated) await host.ui.log(text, { to: 'transcript' })
    } finally {
      if (background) runtime.restoringCheckout = undefined
      else runtime.restoring = undefined
    }
  })
}

/**
 * What a share or restore says when `root` is a checkout Delta manages for another thread that no
 * session here joined. Delta reports it from whichever step binds the folder; today that is the mount.
 */
export function managedCheckoutRefusal(error: unknown, root: string): unknown {
  // Delta builds before `checkout_in_use` publish this as `failed`; their reason can go once stable has the code.
  if (!(error instanceof DeltaCommandError
    && (error.code === 'checkout_in_use' || error.reason === 'worktree_directory_in_use'))) return error
  return new Error(`${root} is a checkout Delta manages for another thread, so it can't be shared as this one. Run /delta-join with that thread's link to work there (${error.message})`)
}

/**
 * Wait until Delta no longer syncs `directory`, checking until `RELEASE_BUDGET_MS` has passed and
 * once more after it.
 */
export async function awaitCheckoutReleased(host: Host, directory: string) {
  const deadline = await host.clock.now() + RELEASE_BUDGET_MS
  while (await checkoutSyncing(host, directory, RELEASE_CHECK_TIMEOUT_MS)) {
    const remaining = deadline - await host.clock.now()
    if (remaining <= 0)
      throw new Error(`Delta was still syncing ${directory} ${RELEASE_BUDGET_MS / 1000} seconds after its mount ended`)
    await host.clock.sleep(Math.min(RELEASE_POLL_MS, remaining))
  }
}

/**
 * Move a shared session's thread onto the worktree EnterWorktree moved the session into. A thread
 * holds one worktree per Git checkout, and Claude's worktree shares the session's checkout, so the
 * thread's worktree is swapped for Claude's. A failed move is reported and leaves Claude's answer as it is.
 */
export async function followEnterWorktree<R>(host: Host, run: () => Promise<R>): Promise<R> {
  const session = await host.session.id()
  const owns = stillActive(session)
  const result = await run()
  const directory = worktreePathOf(result)
  if (directory && owns())
    await holdingDelivery(host, session, () => moveCheckout(host, session, directory, owns).catch((error) => report(host, error)))
  return result
}

/**
 * Move a shared session's thread back onto the checkout it left with EnterWorktree once ExitWorktree
 * returns the session there. A failed move is reported and leaves Claude's answer as it is.
 */
export async function followExitWorktree<R>(host: Host, run: () => Promise<R>): Promise<R> {
  const session = await host.session.id()
  const owns = stillActive(session)
  const binding = await serial(() => load(host, session))
  const leaving = followsCheckout(binding) && binding.worktreeReturn
    ? { worktree: binding.checkout, to: binding.worktreeReturn } : undefined
  if (!leaving) return run()
  return holdingDelivery(host, session, async () => {
    // ExitWorktree may delete the worktree, so Delta takes in what was done there before Claude runs it.
    await releaseCheckout(host, session, leaving.worktree).catch((error) => report(host, error))
    const result = await run()
    if (!owns()) return result
    const answer: unknown = result
    // A refused ExitWorktree leaves the session where it was, so its checkout is mounted again.
    await (!isJsonObject(answer) || answer.isError === true || !('result' in answer)
      ? mountWithin(host, session)
      : moveCheckout(host, session, leaving.to.checkout, owns, leaving.to.checkoutReference)
    ).catch((error) => report(host, error))
    return result
  })
}

/**
 * Hold delivery while the session's checkout moves, since Delta reports it detached until the move
 * ends, then deliver what waited.
 */
async function holdingDelivery<T>(host: Host, session: string, move: () => Promise<T>): Promise<T> {
  const state = stateFor(session)
  pauseCheckout(state, 'move')
  try { return await move() }
  finally {
    resumeCheckout(state, 'move')
    void drain(host, session).catch((error) => report(host, error))
  }
}

/** The worktree an EnterWorktree call reports moving the session into, if it succeeded. */
function worktreePathOf(result: unknown): string | undefined {
  if (!isJsonObject(result) || result.isError === true || !isJsonObject(result.result)) return
  const path = result.result.worktreePath
  return typeof path === 'string' && path ? path : undefined
}

/** A recording session's binding with an attached checkout of its own. */
type CheckoutBinding = Binding & { thread: string; checkout: string; checkoutReference: string }

/** Whether `binding` records a checkout of the session's own, which follows the session between worktrees. */
function followsCheckout(binding: Binding): binding is CheckoutBinding {
  return !!binding.thread && binding.snapshot && !binding.joined && !binding.stopped &&
    !!binding.checkout && !!binding.checkoutReference
}

/**
 * End the session's mount of `directory` and wait until Delta has taken in what changed there. A folder
 * that no longer exists has nothing left to take in, so nothing waits for it.
 */
async function releaseCheckout(host: Host, session: string, directory: string) {
  if (await stopWorktreeMount(session, directory) && await host.fs.exists(directory))
    await awaitCheckoutReleased(host, directory)
}

/** Refuse `directory` as a checkout of `binding`'s thread when its Delta settings sync it to another organization. */
export async function requireCheckoutOrganization(host: Host, binding: Binding, directory: string) {
  const organization = await savedOrganization(host, directory)
  if (!organization) return
  const threadTeam = threadOrganization(binding)
  if (!threadTeam)
    throw new Error(`This checkout syncs to ${organizationName(organization) ?? organization}, but Delta could not confirm this thread's organization`)
  if (organization !== threadTeam)
    throw new Error(`Its Delta settings sync it to ${organizationName(organization) ?? organization}, not to this thread's team, ${organizationName(threadTeam) ?? threadTeam}`)
}

/** Record the detach receipt but keep the path and return target until a replacement is saved. */
export async function detachRemovedCheckout(host: Host, binding: Binding, check: () => Promise<void>) {
  const { session, thread, checkout, checkoutReference: reference } = binding
  if (!checkout || !thread) throw new Error('There is no checkout to replace')
  if (await host.fs.exists(checkout))
    throw new Error(`${checkout} still exists. Run /cd ${checkout}, then /delta-share`)
  if (!reference) return
  await releaseCheckout(host, session, checkout)
  await check()
  await worktreeDetach(host, reference, thread)
  await serial(async () => {
    const current = await load(host, session)
    if (current.thread !== thread || current.checkout !== checkout || current.checkoutReference !== reference)
      throw new Error('The session checkout changed while it was being detached')
    await save(host, { ...current, checkoutReference: undefined })
  })
}

/**
 * Return a session whose worktree was removed without ExitWorktree, as `git worktree remove` does, to the
 * checkout it left with EnterWorktree, as ExitWorktree would have, and say so. Nothing changes while the
 * worktree exists, or once the checkout it left is gone too: `/delta share` then attaches the folder the
 * session works in now. A failed move is reported, and the next prompt tries again.
 */
export async function leaveRemovedWorktree(host: Host, session: string) {
  const runtime = stateFor(session)
  runtime.leavingRemovedWorktree ??= returnFromRemovedWorktree(host, session)
    .finally(() => { runtime.leavingRemovedWorktree = undefined })
  return runtime.leavingRemovedWorktree
}

async function returnFromRemovedWorktree(host: Host, session: string): Promise<'retry' | undefined> {
  const owns = stillActive(session)
  const binding = await serial(() => load(host, session))
  if (requests.share || !binding.thread || !binding.snapshot || binding.joined || binding.stopped || binding.continuedIn ||
      !binding.checkout || !binding.worktreeReturn) return
  const { thread, checkout: removed, worktreeReturn: to } = binding
  if (await host.fs.exists(removed) || !await host.fs.exists(to.checkout) || !owns()) return
  const check = async () => {
    if (!owns()) throw new Error('The session changed while returning to its checkout')
  }
  const runtime = stateFor(session)
  try {
    await holdingDelivery(host, session, async () => {
      await requireContract(host, session)
      await requireCheckoutOrganization(host, binding, to.checkout)
      await check()
      await detachRemovedCheckout(host, binding, check)
      const reference = await attachWorktree(host, to.checkout, thread, to.checkoutReference, check, session)
      await check()
      await serial(async () => save(host, {
        ...await load(host, session), checkout: to.checkout, checkoutReference: reference,
        worktreeReturn: undefined, pendingWorktree: undefined,
      }, owns))
      runtime.checkoutRefusal = undefined
      runtime.restoreFailure = undefined
      runtime.joinFailure = undefined
      runtime.interrupted = undefined
      runtime.unownedRemount = undefined
      resumeCheckout(runtime, 'checkout')
      resumeCheckout(runtime, 'verification')
    })
  } catch (error) {
    if (owns()) await report(host, error)
    return 'retry'
  }
  if (!owns()) return
  finishProgress(host, 'Moved back to the checkout this session left', 'done')
  await host.ui.log(`${removed} was removed, so Delta moved this session back to ${to.checkout}.`, { to: 'transcript' })
}

/**
 * Move the thread's worktree from the session's checkout to `directory`: detach the checkout, attach
 * `directory` as the worktree `known`, or a new one, and mount it. Entering a worktree remembers the
 * checkout first left; returning with `known` forgets it. Each step is saved as it completes, so a move
 * that fails partway leaves `checkout` naming `directory`, which `/delta share` attaches.
 */
async function moveCheckout(
  host: Host, session: string, directory: string, owns: () => boolean, known?: string,
) {
  const binding = await serial(() => load(host, session))
  if (!followsCheckout(binding) || samePath(binding.checkout, directory)) return
  const { thread } = binding
  const left = { checkout: binding.checkout, checkoutReference: binding.checkoutReference }
  if (known !== undefined) await requireCheckoutOrganization(host, binding, directory)
  if (!owns()) return
  await releaseCheckout(host, session, left.checkout)
  if (!owns()) return
  await worktreeDetach(host, left.checkoutReference, thread)
  const worktreeReturn = known === undefined ? binding.worktreeReturn ?? left : undefined
  await serial(async () => save(host, {
    ...await load(host, session), checkout: directory, checkoutReference: undefined, worktreeReturn,
  }, owns))
  if (!owns()) return
  const reference = await attachWorktree(host, directory, thread, known, undefined, session)
  await serial(async () => save(host, {
    ...await load(host, session), checkoutReference: reference, pendingWorktree: undefined,
  }, owns))
  if (owns()) await mountWithin(host, session)
}

/**
 * Mount the session's checkout, waiting up to `MOUNT_BUDGET_MS` so Claude's next tools work in a
 * synchronized checkout. Delta mounts a shared checkout only once it is online, so a mount still
 * waiting then carries on without holding Claude, and reports its own failure.
 */
async function mountWithin(host: Host, session: string) {
  const binding = await serial(() => load(host, session))
  if (!followsCheckout(binding)) return
  const mounted = mountCheckout(host, binding)
  const expiry = new AbortController()
  const ready = await Promise.race([
    mounted.then(() => true),
    host.clock.sleep(MOUNT_BUDGET_MS, { signal: expiry.signal }).then(() => false, () => false),
  ])
  expiry.abort()
  if (!ready) void mounted.catch((error) => report(host, error))
}
