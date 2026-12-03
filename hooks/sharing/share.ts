/**
 * `/delta share`: creating or attaching the session's thread, exporting the conversation so far, and
 * publishing it to the chosen audience.
 */
import type { ApiMessage } from 'claude-code'
import { AccessRequiredError, requireAuthentication } from '../cli/auth'
import { clearProgress, finishProgress, setProgress, threadOrganization } from '../band/band'
import { messageUpdates, recordedToolResults } from '../recording/content'
import {
  drain, flushUnsaved, recordsOffline, recordsPlans, rememberToolResults, runningUpdate, stageRecord, verifyCheckout,
} from '../recording/delivery'
import {
  type CommandForm, requireContract, resolveCli, stopWorktreeMount, threadCreate, threadInvite, threadShare,
  threadStatus,
} from '../cli/delta-cli'
import { worktreeHistory } from '../cli/command-outcomes'
import {
  attachmentText, attachWorktree, detachRemovedCheckout, managedCheckoutRefusal, mountCheckout, recordDirectory,
  requireCheckoutOrganization, restoreAdditionalCheckouts,
} from './checkout'
import {
  finishSubthread, managedCheckoutOf, shareInManagedCheckout, stopUnfinishedSubthread, withoutUnsentRecords,
} from './managed-checkout'
import { followTranscript } from '../setup/activation'
import { activeBackgroundAgents } from './lifecycle'
import { authenticationHost, claudeInteraction, setupEnv } from '../setup/interaction'
import {
  currentOrganizationId, isPersonalOrganizationId, loadOrganizationDirectory, organizationName, savedOrganization,
} from '../setup/organizations'
import { pendingCount } from '../core/binding'
import { samePath } from '../core/paths'
import {
  activation, type Binding, boundDirectory, isPaused, load, pauseCheckout, recoveryCommand, report, requests, resetRuntime,
  save, savedSessions, serial, stateFor, type StopPoint, storedBinding, transcriptPathOf,
} from '../core/session-state'
import type { Host } from '../core/host'
import { expectedTranscript } from '../core/transcript'
import { lastRowId } from './transcript-rows'
import {
  chooseTeam, InteractionDismissedError, InteractionUnavailableError, invitationSummary, isPersonalOrganization,
  type Organization, remoteRefusal, TYPE_SOMETHING,
} from '../setup/setup'
import { type AudienceAnswer, chooseShareAudience, type ShareAudience } from './share-audience'
import { snapshotMessages } from '../recording/snapshot'
import { children, deliverChild, forgetSubagents, recordsChildren } from '../subagents/subagents'
import { digest, errorText } from '../core/text'
import { classifyCommandFailure, validateThreadFrontier } from '../cli/thread-commands'
import { adoptExistingChildren, releaseThreadMounts, restoreChildren } from '../subagents/thread-runs'
import { startConversation, stopConversation, stopWatching } from '../watch/watch'

/**
 * A share to run. Setup supplies an audience; the band's control defaults to the organization.
 */
export type ShareRequest = {
  session: string; cwd: string; cancelled?: boolean; form?: CommandForm; audience?: ShareAudience
  attach?: string
}
/**
 * What a share's snapshot holds back: while `gate` is raised, new rows wait for the snapshot to be
 * read; `inFlight` counts the rows already being appended, and `quiet` resolves once the last ends.
 */
const snapshotBarrier: { gate?: Promise<void>; inFlight: number; quiet?: () => void } = { inFlight: 0 }

/** Wait while a share reads its snapshot. */
export async function waitForSnapshot() {
  if (snapshotBarrier.gate) await snapshotBarrier.gate
}

/** Count a row being appended, once any snapshot being read has been. */
export async function beginAppend() {
  // Counted in the same tick when no snapshot is being read, so a share starting now waits for it.
  if (snapshotBarrier.gate) await snapshotBarrier.gate
  snapshotBarrier.inFlight++
}

/** A row's append ended; the last one lets a waiting snapshot start. */
export function endAppend() {
  snapshotBarrier.inFlight--
  if (!snapshotBarrier.inFlight && snapshotBarrier.quiet) {
    snapshotBarrier.quiet()
    snapshotBarrier.quiet = undefined
  }
}

export async function checkoutRoot(host: Host): Promise<string> {
  const result = await host.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd: await host.session.cwd() })
  if (result.exitCode !== 0 || result.isStdoutTruncated)
    throw new Error('current directory is not inside a Git checkout; open a checkout first')
  return result.stdout.trim()
}

/**
 * Where a share records from: the Git checkout Claude works in, or for a session outside every
 * checkout, that directory, which has no checkout of its own (`neutral`). A session already attached to
 * a checkout keeps sharing from one, so it is refused outside it as before, unless that checkout's folder
 * is gone: the share then forgets it.
 */
type SharePlace = { root: string; neutral: boolean }

async function sharePlace(host: Host, binding: Binding): Promise<SharePlace> {
  if (binding.neutralDirectory) return { root: binding.neutralDirectory, neutral: true }
  const cwd = await host.session.cwd()
  // Untranslated, so Git's answer that no checkout holds the directory can be told from its other failures.
  const result = await host.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd, env: { LC_ALL: 'C' } })
  if (result.exitCode === 0 && !result.isStdoutTruncated) return { root: result.stdout.trim(), neutral: false }
  // Only that answer shares the directory alone: Git missing, or refusing a checkout it found, would otherwise
  // sync a repository's session without its code, and keep it that way after Git works again.
  const outside = result.exitCode !== 0 && /not a git repository/i.test(result.stderr)
  if (!outside) {
    const reason = result.stderr.trim().split('\n')[0]?.replace(/^fatal:\s*/, '').replace(/[.\s]+$/, '')
    throw new Error(`Git could not find this directory's Git checkout${reason ? ` (${reason})` : ''}`)
  }
  return { root: cwd, neutral: true }
}

async function checkCheckoutReplacement(host: Host, binding: Binding, { root, neutral }: SharePlace) {
  const sameCheckout = !neutral && binding.checkout !== undefined && samePath(binding.checkout, root)
  if (binding.checkout && !sameCheckout && await host.fs.exists(binding.checkout))
    throw new ShareRefusalError(`this session syncs the checkout ${binding.checkout}. Run /cd ${binding.checkout}, then /delta-share`)
  if (!neutral && binding.thread && (!sameCheckout || !binding.checkoutReference))
    await requireCheckoutOrganization(host, binding, root)
}

async function assertShareSession(host: Host, request: ShareRequest) {
  const session = await host.session.id()
  const cwd = await host.session.cwd()
  if (request.cancelled || requests.share !== request || session !== request.session || !samePath(cwd, request.cwd))
    throw new Error('The Claude session or folder changed during share; the obsolete share was stopped')
}

/**
 * Whether a session already syncs: it is on the server, or handed to Delta's background uploader. Such
 * a session keeps its audience when it reconnects; `/delta unshare` can make it private.
 */
export function sessionSyncs(binding: Binding | undefined): boolean {
  return !!binding?.url || !!binding?.autoUpload
}

/** How long `/delta pause` waits for recorded rows to reach Delta before it pauses the session anyway. */
const PAUSE_DRAIN_MS = 5_000

/**
 * What pausing a session did: `none` when it wasn't syncing, `already paused`, `paused` with how many recorded
 * rows hadn't reached Delta yet and wait for it to sync again, or `refused` with why it keeps syncing.
 */
export type SessionPause =
  | { kind: 'none' } | { kind: 'already paused' } | { kind: 'paused'; queued: number } | { kind: 'refused'; reason: string }

/**
 * Pause Delta for a session, for `/delta pause`: send what it recorded, then mark its binding `stopped`
 * and clear `snapshot`, which every recording path and the band's `Syncing` read. The binding keeps its
 * thread, producer and sequence, and where the conversation stood, so `/delta share` resumes the same
 * thread and adds what was said meanwhile. Its watch, checkout mount and subagents' mounts stop; the
 * checkout's files stay as they are. A joined session, a turn underway, or a share or join in flight is
 * refused, since stopping under any of them would cut a live transition. A running subagent goes
 * unrecorded from here and keeps any mount it works in until the session ends.
 */
export async function pauseSession(host: Host, session: string): Promise<SessionPause> {
  const runtime = stateFor(session)
  const binding = runtime.binding
  if (binding?.stopped) return { kind: 'already paused' }
  // Read from storage: a session that started moving into its subthread never activated a binding.
  const stored = await serial(() => load(host, session))
  if (stored.managedCheckout?.choice === 'subthread' && !stored.joined && !stored.joinTransition) {
    const refusal = await stopUnfinishedSubthread(host, session, stored)
    if (refusal) return { kind: 'refused', reason: refusal }
    if (!requests.join && !requests.share) clearProgress(host)
    return { kind: 'paused', queued: 0 }
  }
  if (!binding?.snapshot) return { kind: 'none' }
  if (binding.joined || binding.joinTransition)
    return { kind: 'refused', reason: "it joined a shared thread and works in that thread's folder, which it leaves when the session ends" }
  if (requests.share?.session === session || requests.join)
    return { kind: 'refused', reason: 'a share or join is still running; try again when it finishes' }
  if (runtime.currentTurnId)
    return { kind: 'refused', reason: 'a turn is running; try again when it finishes' }
  // Send what was recorded first, but never wait long: Delta may be unreachable, which is often why it
  // is being paused. What is left stays queued with its sequence and is sent when the session syncs again.
  const cancelled = new AbortController()
  try {
    if (runtime.unsaved.length) await flushUnsaved(host, session)
    if (binding.thread)
      await Promise.race([drain(host, session), host.clock.sleep(PAUSE_DRAIN_MS, { signal: cancelled.signal })])
  } catch { /* whatever didn't reach Delta stays queued and is counted below */ }
  finally { cancelled.abort() }
  const reply = await lastReply(host)
  // Saved before anything stops, so a checkout restore still running sees the session is paused rather
  // than reporting the mount stopped under it. An automatic session whose thread isn't created yet keeps
  // its staged setup the same way, and finishes it when it syncs again.
  const stopped = await serial(async () => {
    const current = await load(host, session)
    await save(host, { ...current, snapshot: false, stopped: { reply, sequence: current.next } })
    return current
  })
  // Work begun under this activation, such as an automatic activation or a send still running, sees it is
  // stale. The session stays the current one.
  activation.epoch++
  forgetSubagents(session)
  await stopWatching(session)
  // Stop the user's checkouts, but not the mounts that Claude's subagents still use.
  for (const directory of [stopped.checkout, ...(stopped.additionalCheckouts ?? []).map((tree) => tree.directory)]) {
    if (!directory) continue
    try { await stopWorktreeMount(session, directory) }
    catch (error) { await host.ui.log(`Delta mount process did not stop: ${String(error)}`, { to: 'debug' }) }
  }
  runtime.pauses.clear()
  // A failure that held every prompt, such as a CLI too old to record with, no longer applies.
  runtime.joinFailure = undefined
  resetRuntime(runtime)
  // A running subagent may be working in a mount of its own, which stays until the session ends.
  const running = new Set((await host.agent.list()).filter((agent) => activeBackgroundAgents([agent])).map((agent) => agent.id))
  await releaseThreadMounts(host, session, (stopped.children ?? []).filter((agentId) => !running.has(agentId)))
  // A share or join running for another session keeps its progress in the band.
  if (!requests.join && !requests.share) clearProgress(host)
  return { kind: 'paused', queued: pendingCount(stopped) + runtime.unsaved.length }
}

/** A digest of Claude's last reply in the conversation, or undefined before its first. */
async function lastReply(host: Host): Promise<string | undefined> {
  const reply = (await host.session.apiMessages()).findLast((message) => message.role === 'assistant')
  return reply && digest(JSON.stringify(reply))
}

/**
 * The messages after Claude's reply that `point` names, or undefined when the conversation no longer
 * holds it, as after a compaction rewrote it. A reply is the anchor, not a position: the conversation
 * Claude reads keeps only its newest messages, and merges a prompt into the user message before it,
 * but leaves a reply as it was. What followed the reply before Delta was paused, such as a
 * cancelled turn's note, comes again with the prompt merged into it.
 */
async function messagesSince(host: Host, point: StopPoint): Promise<ApiMessage[] | undefined> {
  if (!point.reply) return
  const messages = await host.session.apiMessages()
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === 'assistant' && await digest(JSON.stringify(message)) === point.reply)
      return messages.slice(index + 1)
  }
}

/**
 * What a finished share reports: the thread's link, which a private share may not have until Delta's
 * background upload registers it, and what the band and transcript say. No `band` means nothing was
 * shared, because the person chose not to.
 */
type ShareOutcome = { url?: string; band?: string; notice?: string }
type PreparedShare = { run: () => Promise<ShareOutcome> } | { text?: string }

async function prepareShare(host: Host, request: ShareRequest, emails?: string[]): Promise<PreparedShare> {
  const { session } = request
  const check = () => assertShareSession(host, request)
  await assertShareSession(host, request)
  const runtime = stateFor(session)
  if (runtime.leavingRemovedWorktree) {
    await runtime.leavingRemovedWorktree
    await check()
  }
  if (runtime.currentTurnId) throw new Error('Wait for the current Claude turn to finish before sharing or reattaching')
  if (runtime.enteringSubthread)
    throw new ShareRefusalError('this session is still moving into its subthread; wait for the band to say it is recording')
  let binding = await serial(() => load(host, session))
  if (binding.managedCheckout?.choice === 'subthread') {
    if (binding.joined)
      throw new ShareRefusalError(`this session already records in its subthread; run ${recoveryCommand(binding)} if it stopped syncing`)
    // A move into the subthread that stopped partway finishes from where it stopped.
    const thread = binding.managedCheckout.thread
    return { run: () => finishSubthread(host, session, thread) }
  }
  if (binding.joined || binding.joinTransition)
    throw new Error(`This session joined an already shared thread. Retry ${recoveryCommand(binding)} to reconnect; joining never attaches or republishes a checkout.`)
  if (runtime.unsaved.length) await flushUnsaved(host, session)
  binding = await serial(() => load(host, session))
  if (runtime.captureFailure || binding.captureFailure)
    throw new Error(`a stored Claude row could not be saved locally (${runtime.captureFailure ?? binding.captureFailure}); sharing is paused to avoid an incomplete transcript`)
  const place = await sharePlace(host, binding)
  await checkCheckoutReplacement(host, binding, place)
  // A repository Delta can't identify fails at the attach, after everything else; say so before asking.
  const unidentified = !place.neutral && remoteRefusal(await gitRemotes(host, place.root), '/delta-share')
  if (unidentified) throw new ShareRefusalError(unidentified)
  // Refuse a CLI this plugin cannot record against before its snapshot fills the local outbox.
  await resolveCli(host, (text) => setProgress(host, text, 'active'))
  await assertShareSession(host, request)
  await requireContract(host, session)
  await assertShareSession(host, request)
  // A checkout Delta manages for a thread belongs to it, so the session continues as its subthread.
  // A paused session keeps the thread it was recording to; one paused before it had a thread sent
  // nothing, and starts its subthread with the whole conversation.
  if (!binding.thread && !place.neutral) {
    const root = place.root
    const managed = await managedCheckoutOf(host, root)
    await assertShareSession(host, request)
    if (managed) return { run: () => shareInManagedCheckout(host, session, managed, {
      emails: emails ?? [], check,
      // Claude moves out of `root` once the history is staged, so later checks ignore the folder.
      stage: async () => {
        if (binding.stopped) await serial(async () => save(host, withoutUnsentRecords(await load(host, session))))
        if (!binding.snapshot || binding.stopped) await exportHistory(host, request, root)
      },
    }) }
  }
  // Outside a checkout no repository's settings name a team, so the person picks one when there's a choice.
  let organization: string | undefined
  if (place.neutral && !binding.thread && emails && !emails.length) {
    const team = await chooseNeutralTeam(host)
    if ('reason' in team) return team.reason ? { text: team.reason } : {}
    organization = team.organization
  }
  // Asked before anything is staged, so declining leaves the session exactly as it was.
  const audience = emails
    ? await chooseAudience(host, request, emails, place, organization) : request.audience ?? { kind: 'organization' }
  if (audience.kind === 'none') return audience.reason ? { text: audience.reason } : {}
  return { run: () => share(host, request, binding, place, audience, organization) }
}

/**
 * The team a session shared from outside a checkout syncs to. An account with several teams is asked,
 * as `/delta setup` asks for a repository; otherwise, or when the teams can't be listed, the team is
 * left to Delta's selected one, as in a repository without settings. `reason` when nothing is shared.
 */
async function chooseNeutralTeam(host: Host): Promise<{ organization?: string } | { reason: string }> {
  const env = setupEnv(host)
  let organizations: Organization[]
  try { organizations = await env.organizations() }
  catch { return {} }
  const login = await env.login().catch(() => undefined)
  if (organizations.filter((org) => !isPersonalOrganization(org, login)).length < 2) return {}
  try {
    const team = await chooseTeam(env, claudeInteraction(host), organizations, login,
      'Which team should this session sync to? Only you see it until you share it. ' +
      `To create a new team, select ${TYPE_SOMETHING} and enter its name.`)
    if ('status' in team) return { reason: team.status === 'cancelled' ? '' : team.text }
    return { organization: team.id }
  } catch (error) {
    if (error instanceof InteractionDismissedError) return { reason: '' }
    if (error instanceof InteractionUnavailableError)
      return { reason: "This Claude build cannot show /delta-share's question. Update Claude Code, or type the email addresses to invite after /delta-share." }
    throw error
  }
}

async function share(
  host: Host, request: ShareRequest, binding: Binding, approved: SharePlace, audience: ShareAudience,
  chosenOrganization?: string,
): Promise<ShareOutcome> {
  const { session } = request
  const check = () => assertShareSession(host, request)
  const runtime = stateFor(session)
  await assertShareSession(host, request)
  if (runtime.currentTurnId) throw new Error('Wait for the current Claude turn to finish before sharing or reattaching')
  await requireAuthentication(await authenticationHost(host), await resolveCli(host), check, async (text) => {
    await check()
    setProgress(host, 'Waiting for Delta sign-in…', 'active')
    await host.ui.log(text, { to: 'transcript' })
  })
  await check()
  // Every recorded path is shown relative to the checkout this share attaches, or the directory it shares from.
  const { root, neutral } = await sharePlace(host, binding)
  await assertShareSession(host, request)
  // The person was asked about what `approved` shares: a checkout that appeared or went away since would
  // share code they agreed to keep out, or leave out code they agreed to share.
  if (neutral !== approved.neutral || !samePath(root, approved.root))
    throw new ShareRefusalError('the Git checkout holding this directory changed while you were choosing; retry /delta-share')
  await checkCheckoutReplacement(host, binding, { root, neutral })
  // Refused before the snapshot, so a refusal leaves no thread or staged records behind.
  const joined = await joinedBindingAt(host, root)
  if (joined) throw new ShareRefusalError(joinedCheckoutRefusal(root, joined))
  await assertShareSession(host, request)
  // A session paused with /delta pause already holds its thread and everything it recorded before:
  // sharing resumes it there, once its checkout mounts, rather than exporting the conversation again.
  const stoppedAt = binding.stopped
  if (!binding.snapshot && !stoppedAt) await exportHistory(host, request, root)
  // Reattachment is the explicit recovery: it lifts every pause but the watcher's, which going live lifts.
  runtime.pauses.clear()
  runtime.checkoutRefusal = undefined
  runtime.deliveryNotice = undefined
  binding = await serial(() => load(host, session))
  await assertShareSession(host, request)
  // A private share hands the thread to Delta's background uploader, as Private sync does, so it needs
  // an organization to upload to even in a repository with no saved team.
  const privateUpload = audience.kind === 'private' && !binding.autoUpload
  if (!binding.thread || privateUpload) {
    // The repository's saved team decides where its sessions go, rather than the organization selected
    // in Delta: creating the thread under it makes the later `thread share` or invitation publish there too.
    // Asking who should see the session read the organization list, so the selected one is known.
    const organization = (binding.thread ? threadOrganization(binding) : undefined) ?? chosenOrganization ??
      (neutral ? undefined : await savedOrganization(host, root)) ?? (privateUpload ? currentOrganizationId : undefined)
    if (privateUpload && !organization)
      throw new Error('Delta has no organization to sync this session to; check /delta-org list')
    // Creation is idempotent: for a thread that already exists, it only records the private upload.
    const created = await threadCreate(host, {
      externalId: session, organization: organization ? { id: organization, visibility: 'private' } : undefined, check,
    })
    const knownThread = binding.thread ?? binding.pendingActivation?.thread
    if (knownThread && created.thread_id !== knownThread)
      throw new Error('Delta returned a different thread for this session; the existing binding was preserved')
    if (!knownThread && !created.created) {
      const status = await threadStatus(host, created.thread_id, session)
      validateThreadFrontier(status, { session, thread: created.thread_id, next: binding.next, acknowledged: binding.acknowledged })
      // A durable identity always precedes append. A staged plan alone may have
      // been regenerated after losing the binding, so it cannot prove lineage.
      if (status.producer!.next_sequence !== 1)
        throw new Error('This Delta producer already contains records, but its local thread identity and receipts are missing. Restore the matching producer state or start a new Claude session; do not reset or reuse sequence numbers. The existing Delta conversation was preserved.')
    }
    // Persist identity before further fallible commands; creation is idempotent if this write fails.
    await serial(async () => save(host, {
      ...await load(host, session), thread: created.thread_id, pendingActivation: undefined,
      ...organization ? { organization } : {},
      ...privateUpload ? { autoUpload: { mode: 'private' as const, organization: organization! } } : {},
    }))
    binding = await serial(() => load(host, session))
  }
  // The thread exists from here on: it was bound already, or the creation above saved it.
  const thread = binding.thread
  if (!thread) throw new Error('Delta returned no thread for this session; the existing binding was preserved')
  await assertShareSession(host, request)
  await stopConversation()
  await assertShareSession(host, request)
  // Only now that the watcher is stopped is its pause true; the restarted watch lifts it once live.
  // A session that records offline does not wait for the watcher and takes no such pause.
  if (!recordsOffline(session, binding)) pauseCheckout(runtime, 'watcher')
  const replaced = binding.checkout && (neutral || !samePath(binding.checkout, root)) ? binding.checkout : undefined
  if (replaced) await detachRemovedCheckout(host, binding, check)
  if (neutral) {
    // Nothing to attach: the conversation syncs alone, and `/delta-attach` attaches checkouts to it.
    await serial(async () => save(host, {
      ...await load(host, session), neutralDirectory: root, checkout: undefined, checkoutReference: undefined,
      worktreeReturn: undefined, pendingWorktree: undefined,
    }))
  } else {
    setProgress(host, 'Attaching the checkout…', 'active', [3, 5])
    let reference: string
    // A checkout the thread already knows keeps its reference: the session's own, one added to the thread,
    // or the one EnterWorktree left.
    const returnTo = binding.worktreeReturn
    const added = binding.additionalCheckouts?.find((checkout) => samePath(checkout.directory, root))
    const known = (replaced ? undefined : binding.checkoutReference) ?? added?.reference ??
      (returnTo && samePath(returnTo.checkout, root) ? returnTo.checkoutReference : undefined)
    try { reference = await attachWorktree(host, root, thread, known, check, session) }
    catch (error) { throw managedCheckoutRefusal(error, root) }
    await serial(async () => {
      const current = await load(host, session)
      if ((current.checkout && !samePath(current.checkout, replaced ?? root)) ||
          (current.checkoutReference !== undefined && worktreeHistory(current.checkoutReference) !== worktreeHistory(reference)))
        throw new Error('Delta returned a different checkout reference or directory; the existing binding was preserved')
      await save(host, {
        ...current, checkout: root, checkoutReference: reference, pendingWorktree: undefined,
        worktreeReturn: replaced ? undefined : current.worktreeReturn,
        additionalCheckouts: current.additionalCheckouts?.filter((checkout) => !samePath(checkout.directory, root)),
      })
    })
    try { await mountCheckout(host, { session, checkout: root, checkoutReference: reference }, check) }
    catch (error) { throw managedCheckoutRefusal(error, root) }
  }
  // Only a share that got this far syncs a paused session again. One that fails before leaves it paused,
  // and so stops the mount it just started rather than syncing a paused session.
  if (stoppedAt) {
    try { await resumeAfterOff(host, request, root, stoppedAt) }
    catch (error) {
      if (!neutral) await stopWorktreeMount(session, root).catch(() => {})
      throw error
    }
  }
  await restoreAdditionalCheckouts(host, await serial(() => load(host, session)), check)
  await assertShareSession(host, request)
  let outcome: ShareOutcome = { band: audience.kind === 'unchanged' ? 'Reconnected' : 'Synced privately' }
  if (audience.kind === 'unchanged' && !sessionSyncs(binding))
    throw new Error('This session has not been shared yet; run /delta-share and choose who should see it')
  // Keeping a thread Delta last reported as shared with its organization publishes it again, which is
  // idempotent and restores access the server has since lost.
  if (audience.kind === 'organization' || (audience.kind === 'unchanged' && binding.visibility === 'organization')) {
    setProgress(host, 'Publishing the thread…', 'active', [4, 5])
    const shared = await threadShare(host, thread, { form: request.form, check })
    await serial(async () => save(host, { ...await load(host, session), url: shared.url }))
    outcome = { url: shared.url, band: 'Shared' }
  } else if (audience.kind === 'invite') {
    // Inviting uploads a thread that is not on the server yet privately, so only the people invited see it.
    setProgress(host, 'Sending invitations…', 'active', [4, 5])
    const { url, results } = await threadInvite(host, thread, audience.emails, { form: request.form, check })
    await serial(async () => save(host, { ...await load(host, session), url }))
    const invited = results.filter((result) => result.invited).length
    outcome = {
      url, notice: `${invitationSummary(results, 'this session')} Link: ${url}`,
      band: invited ? `Invited ${invited === 1 ? '1 person' : `${invited} people`}` : 'Synced privately; nobody was invited',
    }
  }
  await assertShareSession(host, request)
  await startConversation(host, session)
  await assertShareSession(host, request)
  setProgress(host, 'Syncing files…', 'active', [5, 5])
  // Claude named the session before it was shared, and polling for a title starts only with a turn, so
  // the title is staged now and delivered with the snapshot. Not before: delivering a record checks the
  // thread is published, and a failed check pauses sharing. A title that cannot be read fails nothing.
  await followTranscript(host, session).catch((error) =>
    host.ui.log(`Couldn't look for this session's title: ${String(error)}`, { to: 'debug' }))
  await drain(host, session)
  for (const child of children.values()) if (child.session === session) void deliverChild(host, child)
  if (isPaused(runtime))
    throw new Error('checkout sharing is paused; saved messages remain queued until reattachment succeeds')
  if (runtime.captureFailure || runtime.unsaved.length)
    throw new Error('a live row could not be saved locally; fix the outbox error and retry /delta-share')
  await verifyCheckout(host, await load(host, session))
  await assertShareSession(host, request)
  runtime.joinFailure = undefined
  return { ...outcome, url: outcome.url ?? (await serial(() => load(host, session))).url }
}

/**
 * Stage `messages` as records of the session's thread, then save the binding as `finish` makes it, in
 * one write: until it succeeds, neither a retry nor a CLI invocation can see a partial import. Each
 * message's tool results keep their structured form, read from the transcript's summaries.
 *
 * Once a thread has had a turn, Delta drops what Claude said outside one. So `asTurns` stages each
 * prompt and what answered it as a turn that has already ended; a first share's history needs none.
 */
async function stageMessages(
  host: Host, staging: { session: string; check: () => Promise<void> }, root: string, messages: readonly ApiMessage[],
  id: (index: number) => string, finish: (state: Binding, lastRecord: string | undefined) => Binding, asTurns = false,
) {
  const { session, check } = staging
  const runtime = stateFor(session)
  const summaries = await host.session.messages()
  await check()
  const results = recordedToolResults(summaries, root)
  await serial(async () => {
    let state = await load(host, session)
    await check()
    const plans = recordsPlans(session)
    let lastRecord: string | undefined
    let turn: number | undefined
    const endTurn = async () => {
      if (turn === undefined) return
      state = await stageRecord(host, state, { turnSequence: turn, update: { sessionUpdate: 'state_update', state: 'idle' } })
    }

    for (const [index, message] of messages.entries()) {
      if (asTurns && (turn === undefined || isPrompt(message))) {
        await endTurn()
        turn = state.next
        state = await stageRecord(host, state, { turnSequence: turn, update: await runningUpdate(host) })
        state.lastTurnSequence = turn
      }

      rememberToolResults(runtime.tools, message, plans)
      const updates = messageUpdates(message, id(index), results,
        { root, omitted: runtime.tools.omitted, plans })
      for (const update of updates) {
        state = await stageRecord(host, state, turn === undefined ? { update } : { update, turnSequence: turn })
        const recordId = update.messageId ?? update.toolCallId
        if (typeof recordId === 'string') lastRecord = recordId
      }
    }
    await endTurn()
    await save(host, finish(state, lastRecord))
  })
}

/** Whether `message` is something a person said, as against the results of Claude's tool calls. */
function isPrompt(message: ApiMessage): boolean {
  return message.role === 'user' && message.content.some((block) => block.type !== 'tool_result')
}

/**
 * The id of the last row in the session's transcript, which an export about to stage the conversation
 * so far ends at. Undefined when the transcript cannot be read, which leaves the export unmarked.
 */
async function transcriptEnd(host: Host, session: string): Promise<string | undefined> {
  try {
    const path = transcriptPathOf(session) ?? await expectedTranscript(host, session)
    return path && await host.fs.exists(path) ? await lastRowId(host, path) : undefined
  } catch { return }
}

/** `binding` with an export that ended at `throughRow` with `lastRecord` added, when both are known. */
function withExport(binding: Binding, throughRow: string | undefined, lastRecord: string | undefined): Binding {
  if (!throughRow || !lastRecord) return binding
  return { ...binding, exports: [...binding.exports ?? [], { throughRow, lastRecord }] }
}

/** Drop the bulk tool results an export staged; nothing records while one runs, so they are all its own. */
function forgetStagedTools(session: string) {
  const { tools } = stateFor(session)
  tools.structuredResults.clear()
  tools.toolResults.clear()
  tools.omitted.clear()
}

/**
 * Bring a session paused with /delta pause back into its thread: add what was said since, as a first
 * share exports the conversation, and record again from here, subagents included. A conversation
 * compacted since then no longer holds those messages as they were said, so they are left out, and the
 * transcript says so at once, whatever the rest of the share does.
 */
async function resumeAfterOff(host: Host, request: ShareRequest, root: string, stoppedAt: StopPoint) {
  const { session } = request
  const placed = await stageSince(host, shareStaging(host, request), root, stoppedAt, (state) => {
    const resumed: Binding = { ...state, snapshot: true }
    delete resumed.stopped
    return resumed
  })
  const resumed = await serial(() => load(host, session))
  stateFor(session).binding = resumed
  // Pausing forgot this session's subagents; they record again as an activation would restore them.
  void restoreChildren(host, session, resumed).catch((error) => report(host, error))
  if (!placed) {
    await host.ui.log("Claude compacted this conversation while Delta was paused, so what was said then isn't in the Delta thread.",
      { to: 'transcript' })
  }
}

/**
 * Stage what was said since `point` as records of the session's thread, and save its binding as
 * `resume` makes it. False when the conversation no longer holds `point`, and then nothing said since
 * is staged.
 */
async function stageSince(
  host: Host, staging: { session: string; check: () => Promise<void> }, root: string, point: ConversationPoint,
  resume: (state: Binding) => Binding,
): Promise<boolean> {
  await staging.check()
  // With nothing said at `point` there is no reply to count from, and the whole conversation is new.
  const since = point.empty ? await host.session.apiMessages() : await messagesSince(host, point)
  await staging.check()
  const throughRow = await transcriptEnd(host, staging.session)
  try {
    // Named by the sequence the thread had reached, so a later pause never reuses an ID.
    await stageMessages(host, staging, root, snapshotMessages(since ?? []), (index) => `paused:${point.sequence}:${index}`,
      (state, lastRecord) => withExport(resume(state), throughRow, lastRecord), true)
  } finally {
    forgetStagedTools(staging.session)
  }
  return since !== undefined
}

function shareStaging(host: Host, request: ShareRequest) {
  return { session: request.session, check: () => assertShareSession(host, request) }
}

/** What a session's thread is missing after a spell in which this process could not record it. */
export const UNRECORDED_NOTICE = "What was said while Delta couldn't record this session isn't in the Delta thread."

/** A stop point, or one taken before anything was said, when everything said since is new. */
type ConversationPoint = StopPoint & { empty?: boolean }

/** Where the conversation stands now, for {@link recordSince}. */
export async function conversationPoint(host: Host): Promise<{ reply?: string; empty: boolean }> {
  const messages = await host.session.apiMessages()
  const reply = messages.findLast((message) => message.role === 'assistant')
  return { reply: reply && await digest(JSON.stringify(reply)), empty: !messages.length }
}

/**
 * Add to a recording session's thread what was said since `point`, while this process could not
 * record: as a share after /delta pause adds what was said since the pause. `owns` says whether the
 * session is still the one this was asked for.
 */
export async function recordSince(
  host: Host, session: string, point: { reply?: string; empty: boolean }, owns: () => boolean,
) {
  const binding = await serial(() => load(host, session))
  const check = async () => {
    if (!owns()) throw new Error('The Claude session changed before its earlier messages were recorded')
  }
  const root = boundDirectory(binding) ?? await checkoutRoot(host)
  // A prompt or reply that arrives meanwhile waits, and is recorded after what it follows.
  const placed = await whileRowsWait(async () => {
    const placed = await stageSince(host, { session, check }, root, { ...point, sequence: binding.next }, (state) => state)
    if (owns()) stateFor(session).binding = await serial(() => load(host, session))
    return placed
  })
  if (!placed) await host.ui.log(UNRECORDED_NOTICE, { to: 'transcript' })
}

/**
 * The joined session whose mounts include `directory`. A mount's path is unique to its thread and
 * owner, so a match means the directory is that thread's checkout, not one this session can share.
 */
export async function joinedBindingAt(host: Host, directory: string): Promise<Binding | undefined> {
  for (const session of await savedSessions(host)) {
    const binding = await storedBinding(host, session)
    if (!binding?.joined || !binding.thread) continue
    if (binding.mounts?.some((mount) => samePath(mount.directory, directory))) return binding
  }
}

/**
 * Stage the conversation so far as the session's first records, holding back rows appended meanwhile
 * until the snapshot is read, and record the subagents that already ran as child threads.
 */
async function exportHistory(host: Host, request: ShareRequest, root: string) {
  const { session } = request
  await whileRowsWait(async () => {
    await assertShareSession(host, request)
    // Appends begun after the gate cannot reach the transcript until the snapshot is read.
    setProgress(host, 'Exporting earlier messages…', 'active', [2, 5])
    const snapshot = snapshotMessages(await host.session.apiMessages())
    // Rows appended from now wait for the gate, so the transcript ends where the snapshot does.
    const throughRow = await transcriptEnd(host, session)
    await assertShareSession(host, request)
    setProgress(host, `Exporting ${snapshot.length} earlier messages…`, 'active', [2, 5])
    // Snapshot only the normalized, post-compaction main conversation.
    await stageMessages(host, shareStaging(host, request), root, snapshot, (index) => `snapshot:${index}`,
      (state, lastRecord) => withExport({ ...state, snapshot: true }, throughRow, lastRecord))
    stateFor(session).binding = await serial(() => load(host, session))
    // The agents that already ran become child threads too. A failure leaves them unrecorded
    // and never fails the share.
    if (recordsChildren(session)) {
      try { await adoptExistingChildren(host, session) }
      catch (error) { await host.ui.log(`Delta could not record this session's earlier subagents: ${errorText(error)}`, { to: 'transcript' }) }
    }
  }).finally(() => forgetStagedTools(session))
}

/**
 * Run `read`, which reads the conversation and stages it, while new rows wait to be appended: the
 * transcript then ends where the read does, and a row held meanwhile is recorded live once `read`
 * has saved the binding it is recorded under.
 */
async function whileRowsWait<Result>(read: () => Promise<Result>): Promise<Result> {
  let release!: () => void
  snapshotBarrier.gate = new Promise<void>((resolve) => { release = resolve })
  try {
    if (snapshotBarrier.inFlight) await new Promise<void>((resolve) => { snapshotBarrier.quiet = resolve })
    return await read()
  } finally {
    release()
    snapshotBarrier.gate = undefined
  }
}

/**
 * A share this session must not make, refused before anything was staged. Its message names the
 * step to take instead, so it is shown without the advice to retry the share.
 */
class ShareRefusalError extends Error {}

/** What a failed share tells the person: why, and what to retry. */
export function shareFailureText(error: unknown, retry: string): string {
  if (error instanceof ShareRefusalError) return `Delta didn't share this session: ${error.message}.`
  // The message alone, without the error's class name or a second full stop after its own.
  const reason = (errorText(error)).replace(/[.\s]+$/, '')
  if (classifyCommandFailure(error) === 'transient')
    return `Delta sharing failed: ${reason}. Retry ${retry} once Delta responds; saved records retain their sequence.`
  return `Delta sharing failed: ${reason}. Fix the issue and retry ${retry}; saved records retain their sequence.`
}

/** A checkout's Git remote names, or undefined when Git cannot list them. */
export async function gitRemotes(host: Host, root: string): Promise<string[] | undefined> {
  const result = await host.process.run(['git', 'remote'], { cwd: root }).catch(() => undefined)
  if (!result || result.exitCode !== 0 || result.isStdoutTruncated) return undefined
  return result.stdout.split('\n').map((name) => name.trim()).filter(Boolean)
}

function joinedCheckoutRefusal(root: string, joined: Binding): string {
  return `${root} is a worktree of the Delta thread ${joined.url ?? joined.thread}, mounted when a Claude session joined it. Sharing it would publish the same files as a separate thread; run /delta-join ${joined.locator ?? joined.thread} to record this conversation in that thread instead`
}

/**
 * Run the share in the background; the slash command only waits for preparation and the audience.
 * The band reports its progress, and once the share succeeds it keeps the link on hand, so nothing is
 * added to the transcript.
 */
function startShare(host: Host, request: ShareRequest, prepare = () => prepareShare(host, request)) {
  requests.share = request
  setProgress(host, 'Preparing to share…', 'active', [1, 5])
  host.clock.after(0, async () => {
    await runShare(host, request, prepare)
  })
}

/** Desktop needs the slash command to stay open until its audience picker is answered. */
export async function startCommandShare(
  host: Host, request: ShareRequest, emails: string[], { desktop }: { desktop: boolean },
): Promise<{ text?: string }> {
  if (requests.share) return { text: 'A Delta share is already in progress. Wait for its result.' }
  if (requests.join) return { text: 'A Delta join is already in progress. Wait for its result.' }
  const prepare = () => prepareShare(host, request, emails)
  // Terminal can ask in the background; an explicit audience needs no picker on either surface.
  if (!desktop || emails.length) {
    startShare(host, request, prepare)
    return {}
  }
  requests.share = request
  let scheduled = false
  try {
    const prepared = await prepare()
    if (!('run' in prepared)) {
      if (requests.share === request) clearProgress(host)
      return prepared
    }
    await assertShareSession(host, request)
    startShare(host, request, async () => prepared)
    scheduled = true
    return {}
  } finally {
    if (!scheduled && requests.share === request) requests.share = undefined
  }
}

async function runShare(host: Host, request: ShareRequest, prepare: () => Promise<PreparedShare>) {
  const { session } = request
  try {
    // The band's share control starts a share before it has read Claude's directory.
    request.cwd ||= await host.session.cwd()
    const ready = await prepare()
    await assertShareSession(host, request)
    const outcome: ShareOutcome = 'run' in ready ? await ready.run() : { notice: ready.text }
    if (outcome.band) finishProgress(host, outcome.band, 'done')
    else clearProgress(host)
    if (outcome.notice) await host.ui.log(outcome.notice, { to: 'transcript' })
    if (outcome.url) await host.ui.log(`Delta share link: ${outcome.url}`, { to: 'debug' })
    if (outcome.band && request.attach && requests.share === request && !request.cancelled) {
      const attached = await recordDirectory(host, session, request.attach, request)
      if (requests.share === request && !request.cancelled)
        await host.ui.log(attachmentText(attached, request.attach), { to: 'transcript' })
    }
  } catch (error) {
    if (request.cancelled || requests.share !== request) return
    const text = error instanceof AccessRequiredError ? error.message
      : shareFailureText(error, recoveryCommand(stateFor(session).binding))
    setProgress(host, text, 'error')
    await host.ui.log(text, { to: 'transcript' })
  } finally {
    if (requests.share === request) requests.share = undefined
  }
}

/**
 * Decide who a `/delta share` makes the session visible to: the addresses typed after the command, or
 * the person's answer to the question; `none` carries the command's answer when nothing is shared.
 */
async function chooseAudience(
  host: Host, request: ShareRequest, typed: string[], place: SharePlace, chosenOrganization: string | undefined,
): Promise<AudienceAnswer> {
  if (typed.length) return { kind: 'invite', emails: typed }
  const binding = stateFor(request.session).binding
  await loadOrganizationDirectory(host)
  const organization = (binding ? threadOrganization(binding) : undefined) ?? chosenOrganization ??
    (place.neutral ? undefined : await savedOrganization(host, place.root)) ?? currentOrganizationId
  // A personal organization has nobody to share with, and a thread already shared with its organization stays shared.
  const audienceOrganization = isPersonalOrganizationId(organization ?? '') || binding?.visibility === 'organization'
    ? undefined : organizationName(organization) ?? 'your Delta organization'
  try {
    return await chooseShareAudience(claudeInteraction(host), {
      organization: audienceOrganization, synced: sessionSyncs(binding), neutral: place.neutral,
      attach: request.attach && (place.neutral || !samePath(place.root, request.attach)) ? request.attach : undefined,
    })
  } catch (error) {
    if (error instanceof InteractionDismissedError) return { kind: 'none', reason: '' }
    if (error instanceof InteractionUnavailableError)
      return { kind: 'none', reason: "This Claude build cannot show /delta-share's question. Update Claude Code, or type the email addresses to invite after /delta-share." }
    throw error
  }
}

/** Begin the same publication flow `/delta share` runs, for the band's share control. */
export function beginShare(host: Host, session: string, audience?: ShareAudience): boolean {
  if (requests.share) return false
  if (stateFor(session).currentTurnId) {
    requests.shareAfterTurn = { session, ...audience ? { audience } : {} }
    host.ui.invalidate()
    return true
  }
  startShare(host, { session, cwd: '', ...audience ? { audience } : {} })
  return true
}
