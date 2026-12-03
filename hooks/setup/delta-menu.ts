/**
 * The menu bare `/delta` opens: which Delta action to run.
 *
 * Claude Code's command menu can't list a plugin command's subcommands, so `/delta` with nothing
 * after it asks instead. Each answer becomes the `/delta` action its dedicated command runs, so the
 * menu is another way in, not another flow. The questions are decided here, against an injected
 * interaction; `commands.ts` runs the chosen action.
 */

import { emailsIn, type Interaction, TYPE_SOMETHING } from './setup'

const HEADER = 'Delta'
const SHARE = 'Share this session'
const UNSHARE = 'Make this session private'
const JOIN = 'Join a shared session'
const SETUP = 'Set up this repository'
const MORE = 'More actions'
const ORGANIZATION = 'Manage your organization'
const UPDATES = 'Update Delta'
const PLUGIN_UPDATE = 'Update Claude Code plugin'
const APP_UPDATE = 'Update Delta app and CLI'
const INVITE = 'Invite people'
const LIST = 'List my Delta organizations'
const MANAGE = 'Manage organization in browser'
const BACK = 'Back to the menu'
const CANCEL = 'Cancel'

/** Where the menu opens: its first question, or joining, organization management, or updates. */
export type MenuStart = 'menu' | 'join' | 'organization' | 'more' | 'updates'

/**
 * Ask which Delta action to run and answer it as a `/delta` action, such as `share` or `join <link>`.
 * Opened at `join` or `organization`, going back leads to the full menu. Undefined when the person chose
 * nothing. Rejects with the interaction's `InteractionDismissedError` or `InteractionUnavailableError`.
 */
export async function chooseDeltaAction(interaction: Interaction, start: MenuStart = 'menu'): Promise<string | undefined> {
  for (let step = start; ; step = 'menu') {
    if (step === 'menu') {
      const answer = await interaction.ask('What would you like to do with Delta?', {
        options: [SHARE, JOIN, SETUP, MORE], header: HEADER,
        descriptions: { [JOIN]: 'Needs the link someone shared with you', [MORE]: 'Make a thread private, manage your Delta organization, or update Delta' },
      })
      if (answer === SHARE) return 'share'
      if (answer === SETUP) return 'setup'
      if (answer === JOIN) step = 'join'
      else if (answer === MORE) step = 'more'
      // Anything typed in place of a choice decides nothing.
      else return undefined
    }
    if (step === 'more') {
      const answer = await interaction.ask('Which Delta action?', {
        options: [UNSHARE, ORGANIZATION, UPDATES, BACK], header: HEADER,
        descriptions: { [UNSHARE]: 'Keeps syncing; invited people retain access' },
      })
      if (answer === UNSHARE) return 'unshare'
      if (answer === BACK) continue
      if (answer === ORGANIZATION) step = 'organization'
      else if (answer === UPDATES) step = 'updates'
      else return undefined
    }
    if (step === 'updates') {
      const answer = await interaction.ask('What would you like to update?', {
        options: [PLUGIN_UPDATE, APP_UPDATE, BACK], header: HEADER,
      })
      if (answer === PLUGIN_UPDATE) return 'plugin-update'
      if (answer === APP_UPDATE) return 'update'
      if (answer === BACK) continue
      return undefined
    }
    const chosen = step === 'join' ? await chooseThread(interaction) : await chooseOrganizationAction(interaction)
    if (chosen !== BACK) return chosen
  }
}

/** Ask for the link of the thread to join: a `join` action, `BACK`, or undefined. */
async function chooseThread(interaction: Interaction): Promise<string | undefined> {
  const answer = await interaction.ask(`Which shared session? Select ${TYPE_SOMETHING} and paste its link.`,
    { options: [BACK, CANCEL], header: HEADER })
  if (answer === BACK) return BACK
  const link = answer.trim()
  // A typed slash command is not a link; nor is an answer with spaces in it.
  if (answer === CANCEL || !link || link.startsWith('/') || /\s/.test(link)) return undefined
  return `join ${link}`
}

/** Ask what to do with the organization: an `org` action, `BACK`, or undefined. */
async function chooseOrganizationAction(interaction: Interaction): Promise<string | undefined> {
  const answer = await interaction.ask('What would you like to do with your Delta organization?',
    { options: [INVITE, MANAGE, LIST, BACK], header: HEADER })
  if (answer === LIST) return 'org list'
  if (answer === MANAGE) return 'org manage'
  if (answer === BACK) return BACK
  if (answer !== INVITE) return undefined
  const invited = await interaction.ask(
    `Who should join your Delta organization? Select ${TYPE_SOMETHING} and enter their email addresses, separated by commas.`,
    { options: [BACK, CANCEL], header: HEADER })
  if (invited === BACK) return BACK
  if (invited === CANCEL) return undefined
  // Text with no address still runs the invite, which explains what it needs.
  return `org invite ${emailsIn(invited).join(' ')}`.trim()
}
