/**
 * The `/delta` command and its dedicated forms: parsing, the menu, and running each action.
 */
import { activate, noticeSession, sessionBegun } from './activation'
import { setProgress, showUpdateProgress } from '../band/band'
import { type CommandForm, orgCommand, threadStatus } from '../cli/delta-cli'
import {
  CLAIM_UNVERIFIED_NOTICE, claimRefused, claimUnverified, holdsClaim, recordedElsewhereNotice, recorderElsewhere, retryClaim,
} from '../core/claims'
import { chooseDeltaAction, type MenuStart } from './delta-menu'
import { InstallationUpdates, type UpdateHost } from '../cli/install-update'
import { claudeInteraction, offerToStopWaiting, setupEnv } from './interaction'
import { startJoin } from '../sharing/join'
import { recordDirectory, removeDirectory } from '../sharing/checkout'
import { isAbsolutePath, lexicalPath } from '../core/paths'
import { isOneOf } from '../core/json'
import { hasInteractiveSurface, sessionSurfaces } from '../sharing/lifecycle'
import { currentOrganizationId, listOrganizations } from './organizations'
import { pluginUpdateCommand } from '../plugin-update/updates'
import { activation, recoveryCommand, requests, stateFor } from '../core/session-state'
import type { Host } from '../core/host'
import {
  DASHBOARD_URL, emailsIn, HEADLESS_REFUSAL, InteractionDismissedError, InteractionUnavailableError, membersUrl,
  openMembersPage, type Organization, runSetupWizard,
} from './setup'
import { pauseSession, type SessionPause, shareFailureText, startCommandShare } from '../sharing/share'
import { unshare } from '../sharing/unshare'
import { errorText } from '../core/text'

/** Run `/delta setup` for the active session and answer with what it did. */
async function setupCommand(host: Host): Promise<string> {
  if (!hasInteractiveSurface(await sessionSurfaces(host))) return HEADLESS_REFUSAL
  // The wizard stops once its session is no longer the activated one, so it needs one that is, even
  // after a hot reload or before the first prompt.
  try { await activateForCommand(host, await host.session.id()) }
  catch (error) { return `Delta couldn't start setup: ${errorText(error)}` }
  const outcome = await runSetupWizard(setupEnv(host), claudeInteraction(host))
  return outcome.text
}

/**
 * Make `session` the activated one for a command that needs it. The start the command's notice began
 * activates the session too, so the command waits for it and activates only what it left inactive.
 */
async function activateForCommand(host: Host, session: string) {
  await sessionBegun(session)
  if (session !== activation.session || !stateFor(session).binding || claimRefused(session)) {
    await activate(host, session)
  } else {
    retryClaim(session)
  }
  // A share or a join starts a recording, so the session is claimed before anything is created for it.
  await holdsClaim(host, session)
}

/** Every `/delta` action, for a surface that can't show the menu and for an action it doesn't know. */
export const DELTA_USAGE = 'Usage: /delta share [<email>…] | /delta unshare | /delta pause | /delta add <path> | /delta remove <path> | /delta join <shared-link-or-thread> | /delta setup | /delta update | /delta plugin-update [check | notifications on|off] | /delta org list | /delta org current | /delta org switch <ID> | /delta org invite <email>… | /delta org manage'
/** `/delta-join` typed without its link. */
export const JOIN_USAGE = 'Usage: /delta-join <link>. Paste the Delta link someone shared with you, such as /delta-join https://delta.dev/join/…, or a thread ID.'
/** `/delta-org` typed without an action. */
export const ORG_USAGE = 'Usage: /delta-org list (your teams), /delta-org current (the selected one), /delta-org switch <ID>, /delta-org invite <email>… (invite people to the selected one), or /delta-org manage (open the selected one on the dashboard).'

/** Add `/delta`, and a command of its own for each of its actions, to Claude's slash-command menu. */
export async function registerCommands(host: Host) {
  await host.command.register({ name: 'delta', description: 'Share, unshare, or join a Delta session, pause it, add or remove its checkouts, set up syncing, choose a team, or update Delta', argumentHint: 'share [<email>…] | unshare | pause | add <path> | remove <path> | join <shared-link-or-thread> | setup | update | plugin-update | org list | org current | org switch <ID> | org manage' })
  // Plugin commands cannot declare subcommands, so each `/delta` action is also its own command and
  // appears in the slash-command menu.
  await host.command.register({ name: 'delta-share', description: 'Delta: sync this session and its code to DeltaDB, and choose who sees it', argumentHint: '[<email>…]' })
  await host.command.register({ name: 'delta-unshare', description: 'Delta: make this thread private; invited people retain access and syncing continues' })
  // Claude's menu shows a command's description but not its argument hint, so the description carries the format.
  await host.command.register({ name: 'delta-join', description: 'Delta: join a shared conversation. Needs its link: /delta-join <link>', argumentHint: '<shared-link-or-thread>' })
  await host.command.register({ name: 'delta-setup', description: 'Delta: choose which sessions in this repository sync to DeltaDB' })
  await host.command.register({ name: 'delta-update', description: 'Delta: update the installed Delta app and CLI' })
  await host.command.register({ name: 'delta-plugin-update', description: 'Delta: update this Claude Code plugin and apply it when supported', argumentHint: 'check | notifications on|off' })
  await host.command.register({ name: 'delta-org', description: 'Delta: manage your team. /delta-org list, current, switch <ID>, invite <email>, or manage', argumentHint: 'list | current | switch <ID> | invite <email>… | manage' })
}

/**
 * Answer a command typed without what it needs, such as bare `/delta`, with a menu of its actions,
 * and run the chosen one. A surface that can't ask gets `usage` instead, and choosing nothing adds
 * nothing to the transcript.
 */
export async function deltaMenu(host: Host, start: MenuStart, usage: string, form: CommandForm): Promise<{ text?: string }> {
  if (!hasInteractiveSurface(await sessionSurfaces(host))) return { text: usage }
  let action: string | undefined
  try { action = await chooseDeltaAction(claudeInteraction(host), start) }
  catch (error) {
    if (error instanceof InteractionDismissedError) return {}
    if (error instanceof InteractionUnavailableError) return { text: usage }
    throw error
  }
  return action ? runDeltaCommand(host, action, form) : {}
}

/** Open the selected organization's members page on the dashboard; a headless session gets the link. */
async function manageOrganization(host: Host): Promise<string> {
  let organization: Organization | undefined
  try { organization = (await listOrganizations(host)).find((known) => known.current) }
  catch (error) { return `Delta couldn't read your current team (${errorText(error)}). Manage your teams here: ${DASHBOARD_URL}` }
  if (!organization) return `Delta has no team selected. Manage your teams here: ${DASHBOARD_URL}`
  const interactive = hasInteractiveSurface(await sessionSurfaces(host))
  return openMembersPage({ openLink: async (url) => interactive && setupEnv(host).openLink(url) }, organization)
}

export function installUpdateHost(host: Host): UpdateHost {
  return {
    run: (argv, init) => host.process.run(argv, init),
    spawn: (init) => host.process.spawn(init),
    windows: async () => await host.env.os() === 'Windows_NT',
    exists: (path) => host.fs.exists(path),
    after: (milliseconds, callback) => host.clock.after(milliseconds, callback),
    log: async (text, to) => { await host.ui.log(text, { to }) },
    progress: (text) => showUpdateProgress(host, text),
  }
}

/** Run one `/delta` action, such as `share` or `join <link>`, from `/delta` or its menu command. */
export async function runDeltaCommand(
  host: Host, action: string, form: CommandForm, options: { keepSession?: boolean } = {},
): Promise<{ text?: string }> {
  await noticeSession(host)
  if (action === 'plugin-update' || action.startsWith('plugin-update '))
    return pluginUpdateCommand(host, action.slice('plugin-update'.length).trim())
  if (action === 'update') return { text: await installationUpdates.update(installUpdateHost(host), form) }
  if (action === 'org manage') return { text: await manageOrganization(host) }
  if (action === 'pause') {
    const session = await host.session.id()
    await sessionBegun(session)
    return { text: pauseText(await pauseSession(host, session)) }
  }
  // A share, join, or setup started now would sign in again beside the wait, so it asks about that instead.
  if (/^(?:setup|share|join)\b/.test(action) && await offerToStopWaiting(host)) return {}
  // The setup wizard only writes the checkout's policy; it needs no session binding.
  if (action === 'setup') return { text: await setupCommand(host) }
  const locator = /^join\s+(\S+)$/.exec(action)?.[1]
  const organization = /^org\s+(?:(list|current)|(switch)\s+(\S+))$/.exec(action)
  const invite = /^org\s+invite\b\s*(.*)$/.exec(action)?.[1]
  // `/delta share` asks who should see the session; addresses typed after it answer that up front.
  const shareArguments = /^share(?:\s+(.*))?$/.exec(action)?.[1] ?? ''
  const shareEmails = emailsIn(shareArguments)
  const shareAction = /^share\b/.test(action) && (!shareArguments.trim() || shareEmails.length > 0)
  const added = /^add(?:\s+(.*))?$/.exec(action)
  const removed = /^remove(?:\s+(.*))?$/.exec(action)
  if (action !== 'unshare' && !shareAction && !locator && !organization && invite === undefined &&
      !added && !removed)
    return { text: DELTA_USAGE }
  if (requests.join) return { text: 'A Delta join is already in progress. Wait for its result.' }
  if (requests.share) return { text: 'A Delta share is already in progress. Wait for its result.' }
  if (added) return { text: await addCommand(host, added[1]?.trim() ?? '') }
  if (removed) return { text: await removeCommand(host, removed[1]?.trim() ?? '') }
  if (action === 'unshare') {
    try { return { text: await unshare(host, form) } }
    catch (error) { return { text: `Delta could not confirm this thread is private: ${errorText(error)}. Check its visibility in Delta and retry /delta-unshare.` } }
  }
  if (organization)
    return orgCommand(host, isOneOf(organization[1], ['list', 'current']) ? organization[1] : { switch: organization[3]! })
  if (invite !== undefined) {
    const emails = emailsIn(invite)
    if (!emails.length) {
      // The current organization is known once anything has listed them; otherwise link the dashboard itself.
      const members = currentOrganizationId ? membersUrl(currentOrganizationId) : DASHBOARD_URL
      return { text: `Usage: /delta-org invite <email> [<email>…]. Invites people to your current Delta team. To invite many people at once, use the dashboard: ${members}` }
    }
    return orgCommand(host, { invite: emails })
  }
  const session = await host.session.id()
  try {
    await activateForCommand(host, session)
    const recorder = recorderElsewhere(session)
    if (recorder) {
      // The other process is sharing or joining it, whatever was saved when this session opened.
      stateFor(session).recordedElsewhere = true
      host.ui.invalidate()
      return { text: recordedElsewhereNotice(recorder) }
    }
    if (claimUnverified(session)) return { text: CLAIM_UNVERIFIED_NOTICE }
    // Sharing and joining report through the band and ask through dialogs, which only these surfaces have.
    const surfaces = await sessionSurfaces(host)
    if (!hasInteractiveSurface(surfaces))
      return { text: `${locator ? '/delta-join' : '/delta-share'} needs an interactive Claude Code terminal or Desktop Code tab. Print mode, SDK sessions, and cloud runners aren't supported.` }
    if (locator) {
      if (stateFor(session).currentTurnId || stateFor(session).promptEntering)
        return { text: 'Wait for the current Claude turn to finish before joining.' }
      startJoin(host, { session, cwd: await host.session.cwd(), locator, form, keepSession: options.keepSession })
      // Progress belongs to the band; a command with no text adds no transcript row.
      return {}
    }
    if (stateFor(session).currentTurnId)
      return { text: 'Wait for the current Claude turn to finish before sharing.' }
    return await startCommandShare(host, { session, cwd: await host.session.cwd(), form }, shareEmails, {
      desktop: surfaces.includes('desktop'),
    })
  }
  catch (error) {
    // Failures after the share or join starts in the background are reported in the band.
    const text = shareFailureText(error, locator ? `/delta-join ${locator}` : recoveryCommand(stateFor(session).binding))
    setProgress(host, text, 'error')
    return { text }
  }
}

/** `/delta add` typed without its path. */
const ADD_USAGE = "Usage: /delta add <path>. Adds the Git checkout at <path> to this session's Delta thread and syncs its files."

/**
 * Run `/delta add <path>`: attach the Git checkout `path` lies in to this session's thread, as an
 * accepted `/add-dir` does, without changing which directories Claude can use.
 */
async function addCommand(host: Host, path: string): Promise<string> {
  if (!path) return ADD_USAGE
  const session = await host.session.id()
  await sessionBegun(session)
  const directory = await absoluteDirectory(host, path)
  const outcome = await recordDirectory(host, session, directory)
  switch (outcome.kind) {
    case 'not recording': return "Delta isn't syncing this session. Run /delta-share first, then /delta add to add checkouts to its thread."
    case 'present': return `Delta already syncs ${outcome.directory} in this session's thread.`
    case 'added': return `Delta is recording files in ${outcome.directory}.`
    case 'failed': return `Delta could not record files in ${directory}: ${outcome.reason}.`
    default: {
      const unreachable: never = outcome
      return unreachable
    }
  }
}

/** `/delta remove` typed without its path. */
const REMOVE_USAGE = "Usage: /delta remove <path>. Stops syncing the checkout at <path>, added with /delta add or /add-dir, and removes it from this session's Delta thread. Its files stay as they are."

/** Run `/delta remove <path>`: detach a checkout added to this session's thread, leaving its files alone. */
async function removeCommand(host: Host, path: string): Promise<string> {
  if (!path) return REMOVE_USAGE
  const session = await host.session.id()
  await sessionBegun(session)
  const directory = await absoluteDirectory(host, path)
  const outcome = await removeDirectory(host, session, directory)
  switch (outcome.kind) {
    case 'not recording': return "Delta isn't syncing this session, so there's nothing to remove."
    case 'absent': return `${directory} isn't a checkout added to this session's Delta thread.`
    case 'own': return `${outcome.directory} is a checkout this session works in, so Delta keeps syncing it while the session syncs.`
    case 'removed': return `Delta stopped syncing ${outcome.directory} and removed it from this session's thread. Its files are unchanged.`
    case 'failed': return `Delta could not remove ${directory} from this session's thread: ${outcome.reason}.`
    default: {
      const unreachable: never = outcome
      return unreachable
    }
  }
}

/**
 * `path` made absolute, under the home directory for `~` and Claude's directory when relative, with `.` and `..`
 * resolved.
 */
async function absoluteDirectory(host: Host, path: string): Promise<string> {
  // Read through its own name: the type guard leaves `path` as `never` past a match.
  const typed: string = path
  if (isAbsolutePath(typed)) return lexicalPath(typed)
  const home = path === '~' || /^~[\\/]/.test(path) ? await host.env.home() : undefined
  // `..` resolves here, so `../other` names a sibling and not a folder inside the session's checkout.
  if (home) return lexicalPath(`${home}/${path.slice(1)}`)
  return lexicalPath(`${await host.session.cwd()}/${path}`)
}

/** What `/delta pause` answers. */
function pauseText(outcome: SessionPause): string {
  if (outcome.kind === 'none') return "Delta isn't syncing this session, so there's nothing to pause."
  if (outcome.kind === 'already paused') return 'Delta is already paused for this session. Run /delta-share to sync it again.'
  if (outcome.kind === 'refused') return `Delta can't pause this session: ${outcome.reason}.`
  const queued = !outcome.queued ? ''
    : outcome.queued === 1 ? " 1 recorded row hadn't reached Delta yet; it's sent when the session syncs again."
    : ` ${outcome.queued} recorded rows hadn't reached Delta yet; they're sent when the session syncs again.`
  return "Delta is paused for this session: it doesn't record this conversation or sync this checkout, including after you resume it. " +
    `Run /delta-share to sync it again; what you say meanwhile is added to the thread then.${queued}`
}

export const installationUpdates = new InstallationUpdates()

/**
 * Join the subthread `thread` in this terminal by its link, keeping the current conversation open as a
 * background session the agent view switches back to.
 */
export async function openSubthread(host: Host, thread: string) {
  const session = await host.session.id()
  let locator = thread
  try { locator = (await threadStatus(host, thread, session)).url ?? thread }
  catch { /* the join reports a thread it cannot reach */ }
  const { text } = await runDeltaCommand(host, `join ${locator}`, 'delta_subcommand', { keepSession: true })
  if (text) await host.ui.log(text, { to: 'transcript' })
}
