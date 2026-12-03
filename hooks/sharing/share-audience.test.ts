import { describe, expect, test } from 'claude-code/testing'
import { cliFixture } from '../testing/cli-fixtures'
import { type AudienceChoices, chooseShareAudience, threadInvitationsFrom } from './share-audience'
import type { Interaction } from '../setup/setup'

/** Answer the share question with `answer`, recording the options it offered. */
async function ask(choices: AudienceChoices, answer?: string) {
  const offered: string[][] = []
  const questions: string[] = []
  const interaction: Interaction = {
    async ask(question, options) {
      questions.push(question)
      offered.push([...(options as { options: string[] }).options])
      return answer ?? ''
    },
    async log() {},
  }
  return { result: await chooseShareAudience(interaction, choices), offered, questions }
}

describe('share audience', () => {
  test('the question explains which checkouts will sync before asking who should see the session', async () => {
    const cases = [
      [{ neutral: true }, 'This session is outside a Git repository, so Delta will sync only the conversation.\n\nYou can add a Git checkout with /delta-attach <path>.'],
      [{ neutral: true, attach: '/other' }, 'Delta will sync this conversation and the Git checkout at /other, including uncommitted changes.'],
      [{}, 'Delta will sync this conversation and the current Git checkout, including uncommitted changes.'],
      [{ attach: '/other' }, 'Delta will sync this conversation, the current Git checkout, and the checkout at /other, including uncommitted changes in both checkouts.'],
    ] as const
    for (const [choices, scope] of cases) {
      const { questions } = await ask({ synced: false, ...choices })
      expect(questions).toEqual([
        `${scope}\n\nWho should see this session? To invite people by email instead, select “Type something” and enter their addresses, separated by commas.`,
      ])
    }
  })

  test('each answer the question can get decides one audience, or none', async () => {
    const shareWithZed = 'Share with Zed'
    const justMe = 'Just me (sync privately)'
    const cases: { choices: AudienceChoices; answer?: string; result: unknown; offered: string[] }[] = [
      { choices: { organization: 'Zed', synced: false }, answer: shareWithZed, result: { kind: 'organization' }, offered: [shareWithZed, justMe] },
      { choices: { organization: 'Zed', synced: false }, answer: justMe, result: { kind: 'private' }, offered: [shareWithZed, justMe] },
      // A synced session can widen its audience or keep it, never become private again.
      { choices: { organization: 'Zed', synced: true }, answer: 'Keep current sharing', result: { kind: 'unchanged' }, offered: [shareWithZed, 'Keep current sharing'] },
      // Nobody else is in a personal organization, so "just me" is paired with Cancel.
      { choices: { synced: false }, answer: 'Cancel', result: { kind: 'none', reason: '' }, offered: [justMe, 'Cancel'] },
      { choices: { organization: 'Zed', synced: false }, answer: '[No preference]', result: { kind: 'none', reason: '' }, offered: [shareWithZed, justMe] },
      { choices: { organization: 'Zed', synced: false }, answer: 'ada@example.com, bo@example.com',
        result: { kind: 'invite', emails: ['ada@example.com', 'bo@example.com'] }, offered: [shareWithZed, justMe] },
      { choices: { organization: 'Zed', synced: false }, answer: 'ada', result: { kind: 'none', reason: expect.stringContaining('No email addresses') }, offered: [shareWithZed, justMe] },
    ]
    for (const { choices, answer, result, offered } of cases)
      expect(await ask(choices, answer)).toMatchObject({ result, offered: [offered] })
    expect(() => threadInvitationsFrom(cliFixture('invite'), 'other-thread')).toThrow('matching CLI and plugin builds')
  })
})
