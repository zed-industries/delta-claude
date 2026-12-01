import { describe, type Engine, expect, test as kitTest, tier } from 'claude-code/testing'
import {
  abovePrompt, CHECKOUT, CONFIG, drawBandText, fakeThreads, policy, POLICY, prompt, sessionEnd, sessionStart, shareCommand,
  testsWithHeldClockWait, turnComplete, turnStart, typedDelta, userText,
} from '../testing/fake-thread-commands'
import { ONBOARDING_DECLINED, ONBOARDING_QUESTION } from './setup'
import { DELETE_GAP_MS, KEYS_PER_SLICE } from './store-migration'
import { CLAIM_UNVERIFIED_NOTICE, claimKey } from '../core/claims'

tier('user')

const test = testsWithHeldClockWait(kitTest)
/** A registered thread's status cannot reach the server while Delta is offline. */
/** A state file's text, as `core/state-file.ts` saves it. */
const stateText = (value: unknown) => `${JSON.stringify(value)}\n`

const OFFLINE_STATUS = { operation: 'status', code: 'app_unavailable', message: 'Cannot reach Delta' } as const

/** The status band's drawn tree as text, for asserting what the person sees. */
/** The band as drawn when Claude gives it only `maxRows` rows. */
const drawnInRows = async ($: Engine, maxRows: number) =>
  JSON.stringify(await $.ui.render({ ...abovePrompt, props: { ...abovePrompt.props, maxRows } }))

/** Store a session that ended long ago, with its ledger; `overrides` change any binding field. */
function seedEnded(store: Map<string, unknown>, id: string, overrides: Record<string, unknown> = {}) {
  store.set(`session:${id}`, { session: id, snapshot: true, next: 1, pending: [], endedAt: -10 * 365 * 24 * 60 * 60 * 1000, ...overrides })
  store.set(`appended:${id}`, { thread: 't', items: {} })
}

/** Claude's reply `text`, as the conversation Claude reads holds it. */
function reply(text: string) {
  return { role: 'assistant' as const, content: [{ type: 'text' as const, text }] }
}

/** Store a recorded session for the fixture's session to resume; `overrides` change any binding field. */
function seedResumed(fake: ReturnType<typeof fakeThreads>, overrides: Record<string, unknown> = {}) {
  fake.setBinding(fake.session, { session: fake.session, snapshot: true, next: 1, pending: [], ...overrides })
}

function binding(fake: ReturnType<typeof fakeThreads>) {
  return fake.binding() as any
}

/** The row the `/clear` command leaves at the start of the session it makes. */
const clearRow = {
  door: 'command', origin: { kind: 'composer' }, uuid: 'clear-row',
  message: { type: 'user', role: 'user', content: [{ type: 'text', text: '<command-name>/clear</command-name>' }] },
} as const

/**
 * Start the fixture's session as Claude does from `source`: at launch with `session.start` and as many
 * prompts as a new or resumed session holds, and after `/clear` with nothing but the command's own row.
 */
async function startAuto($: Engine, fake: ReturnType<typeof fakeThreads>, source = 'startup') {
  if (source === 'clear') {
    // The session before it has history, so it records nothing; its `/clear` starts the new one.
    await $.session.start(sessionStart)
    await fake.advance(0)
    await $.session.end({ ...sessionEnd(fake.session), reason: 'clear' })
    fake.session = `${fake.session}-cleared`
    // Claude counts the command's rows as turns, so only the end of the session before says this one is new.
    await $.session.append(clearRow as never)
  } else {
    fake.turns = source === 'startup' ? 0 : 1
    await $.session.start(sessionStart)
  }
  await fake.settle()
  await fake.advance(0)
  await fake.settle()
}

/** Run `/delta <args>` and let the share it starts on the clock finish. */
async function runShare($: Engine, fake: ReturnType<typeof fakeThreads>, args: string) {
  await $.command.run(typedDelta(args))
  await fake.settle()
  await fake.advance(0)
  await fake.settle()
}

/** Make the server refuse the thread's recorded changes, as an append that keeps failing until resolved. */
function refuseChanges(fake: ReturnType<typeof fakeThreads>, fork?: string) {
  fake.refusedChanges = { fork }
}

describe('automatic activation', () => {
  test('a new session in a policy repository creates with its upload intent, attaches, and watches without sharing', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)

    expect(fake.server.thread).toBe(fake.threadId)
    expect(fake.server.upload).toEqual({ organization: 'org-1', visibility: 'private' })
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    expect(fake.operations()).toEqual(expect.arrayContaining(['create', 'attach']))
    // Private mode never publishes: activation must not run `thread share`.
    expect(fake.operations()).not.toContain('share')
    expect(fake.server.shared).toBe(false)
    expect(fake.live()?.ready).toBe(true)
    expect(binding(fake)).toMatchObject({ autoUpload: expect.anything(), snapshot: true, thread: fake.threadId, checkout: CHECKOUT })
    // The session is new, so nothing is exported.
    expect(fake.exports).toBe(0)
    fake.expectClean()
  })

  test('accepted /add-dir paths in one checkout attach it once without a Delta question', async ($, on) => {
    const fake = fakeThreads(on)
    on('classic.DirectoryAdded', () => ({}))
    fake.files.set(POLICY, policy('organization', 'org-1'))
    await startAuto($, fake)
    fake.server.registered = true

    const directory = '/work/secondary'
    fake.checkoutRoot = directory
    for (const child of ['src', 'tests'])
      await $.classic.DirectoryAdded({ session_id: fake.session, directory: `${directory}/${child}`, source: 'slash_command' })
    expect(binding(fake)).toMatchObject({
      checkout: CHECKOUT,
      additionalCheckouts: [{ directory, reference: expect.any(String) }],
    })
    expect(fake.activeCheckouts.has(directory)).toBe(true)
    expect(fake.operations().filter((operation) => operation === 'attach')).toHaveLength(2)
    expect(fake.questions).toHaveLength(0)
    fake.expectClean()
  })

  test('an accepted /add-dir outside Git warns without stopping the recording', async ($, on) => {
    const fake = fakeThreads(on)
    on('classic.DirectoryAdded', () => ({}))
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)

    fake.failGit = true
    await $.classic.DirectoryAdded({ session_id: fake.session, directory: '/notes', source: 'slash_command' })
    expect(binding(fake).additionalCheckouts).toBeUndefined()
    expect(fake.logs.join('\n')).toContain('Delta could not record files in /notes: It is not inside a Git checkout. Claude can still use it.')
    expect((await $.prompt.submit(prompt('still working'))).drop).toBeUndefined()
    expect(fake.operations().filter((operation) => operation === 'attach')).toHaveLength(1)
    fake.expectClean()
  })

  test('a failed joined-checkout lookup stops automatic recording but not Claude prompts', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    fake.storeKeysError = 'store file is malformed (the JSON is not an object)'
    await startAuto($, fake)

    expect(fake.operations()).not.toContain('create')
    expect(fake.logs.join('\n')).toContain(fake.storeKeysError)
    expect((await $.prompt.submit(prompt('still working'))).drop).toBeUndefined()
    fake.expectClean()
  })

  // Resume and fork take the same branch: only `startup` and `clear` start a new session.
  test('a resumed session never activates', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-1'))
    await startAuto($, fake, 'resume')
    expect(fake.server.thread).toBeUndefined()
    expect(fake.operations()).not.toContain('create')
    expect(binding(fake)).toBeUndefined()
    fake.expectClean()
  })

  test('a failed continuation lookup leaves Claude usable and reports the error once', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('manual', 'org-1'))
    const failure = 'could not read the store file'
    fake.storeKeysError = failure
    await startAuto($, fake, 'resume')

    expect((await $.prompt.submit(prompt('still working'))).drop).toBeUndefined()
    const notices = fake.logs.filter((line) => line.startsWith("Couldn't list saved session state"))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(failure)
    expect(fake.operations()).not.toContain('create')
    expect(binding(fake)).toBeUndefined()
    fake.expectClean()
  })

  test('a session Delta runs over ACP never activates, since Delta records it in its own thread', async ($, on) => {
    const fake = fakeThreads(on, { env: { DELTA_ACP_SESSION: '1' } })
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    expect(fake.server.thread).toBeUndefined()
    expect(fake.operations()).not.toContain('create')
    expect(binding(fake)).toBeUndefined()
    fake.expectClean()
  })

  /** Run one composer turn with `text`, as Claude does, and let its delivery finish. */
  async function turn($: Engine, fake: ReturnType<typeof fakeThreads>, id: string, text: string) {
    await $.prompt.submit(prompt(text))
    await $.session.append({
      door: 'prompt', origin: { kind: 'composer' }, uuid: `${id}-prompt`,
      message: { type: 'user', role: 'user', content: [{ type: 'text', text }] },
    } as never)
    await $.turn.start(turnStart(id, text))
    await fake.settle()
    await $.turn.complete(turnComplete(id))
    await fake.settle()
    await fake.advance(120_000)
    await fake.settle()
  }
  /** The messages the thread holds, in order, each as its kind and text. */
  const said = (fake: ReturnType<typeof fakeThreads>) => fake.updates().flatMap((record) =>
    ['user_message', 'agent_message'].includes(record.update?.sessionUpdate)
      ? [[record.update!.sessionUpdate, record.update!.content.map((part: { text: string }) => part.text).join('')]] : [])
  // Delta drops a reply that names no turn once the thread has had one.
  const repliesOutsideTurns = (fake: ReturnType<typeof fakeThreads>) => fake.updates().filter((record) =>
    record.update?.sessionUpdate === 'agent_message' &&
    !(fake.starts().includes(record.turnSequence!) && fake.finishes().includes(record.turnSequence!)))

  test('/delta pause holds through a resume and a failed /delta-share, and /delta-share adds what was said meanwhile', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    const thread = binding(fake).thread
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    await turn($, fake, 'native-before', 'before pausing')
    // The last message is the note a cancelled turn leaves, which the next prompt merges into.
    fake.messages = [userText('before pausing'), reply('answer before'), userText('[Request interrupted by user]')]
    await $.command.run(typedDelta('pause'))
    await fake.settle()
    expect(fake.live()).toBeUndefined()
    await turn($, fake, 'native-during', 'while paused')
    fake.messages = [...fake.messages.slice(0, -1), userText('[Request interrupted by user]\nwhile paused'), reply('reply while paused')]

    // A resumed session restores no checkout.
    await $.session.end(sessionEnd(fake.session))
    const mounted = mounts()
    await startAuto($, fake, 'resume')
    await turn($, fake, 'native-resumed', 'resumed while paused')
    fake.messages = [...fake.messages, userText('resumed while paused'), reply('second reply while paused')]
    expect(mounts()).toBe(mounted)

    // A /delta-share that fails at the mount leaves it paused, so the next prompt restores nothing either.
    fake.commandFault = {
      operation: 'worktree mount', code: 'checkout_in_use', reason: 'worktree_directory_in_use', retryable: false,
      message: 'Checkout is managed by another thread',
    }
    await runShare($, fake, 'share')
    fake.commandFault = undefined
    const attempted = mounts()
    await turn($, fake, 'native-still-paused', 'still paused')
    fake.messages = [...fake.messages, userText('still paused'), reply('third reply while paused')]
    expect(mounts()).toBe(attempted)
    expect(said(fake)).toEqual([['user_message', 'before pausing']])

    await runShare($, fake, 'share')
    await turn($, fake, 'native-after', 'after turning back on')
    expect(fake.server.thread).toBe(thread)
    const resumed = [
      ['user_message', 'before pausing'],
      ['user_message', '[Request interrupted by user]\nwhile paused'],
      ['agent_message', 'reply while paused'],
      ['user_message', 'resumed while paused'],
      ['agent_message', 'second reply while paused'],
      ['user_message', 'still paused'],
      ['agent_message', 'third reply while paused'],
      ['user_message', 'after turning back on'],
    ]
    expect(said(fake)).toEqual(resumed)
    expect(repliesOutsideTurns(fake)).toEqual([])

    // Paused again, then a compaction drops the reply it stopped at, so nothing said meanwhile can be placed.
    await $.command.run(typedDelta('pause'))
    await fake.settle()
    fake.messages = [userText('Compacted summary'), userText('said while paused'), reply('reply after compaction')]
    await runShare($, fake, 'share')
    expect(said(fake)).toEqual(resumed)
    expect(fake.logs.join('\n')).toContain('compacted this conversation while Delta was paused')
    fake.expectClean()
  })

  test("a session whose claim can't be confirmed records nothing until it can, then adds what was said meanwhile", async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    await turn($, fake, 'native-before', 'before')
    fake.messages = [userText('before'), reply('answer before')]
    await $.session.end(sessionEnd(fake.session))

    // The store can't be listed, so this process can't tell whether another one records the session.
    fake.storeKeysError = 'store file is unreadable'
    await startAuto($, fake, 'resume')
    expect(await drawBandText($)).toContain('Not syncing yet')
    const next = binding(fake).next
    fake.turns = 2
    await turn($, fake, 'native-during', 'said meanwhile')
    fake.messages = [...fake.messages, userText('said meanwhile'), reply('reply meanwhile')]
    expect(binding(fake).next).toBe(next)
    expect(said(fake)).toEqual([['user_message', 'before']])
    expect(fake.logs.join('\n')).not.toContain(fake.storeKeysError)

    // The catch-up is held as it reads the conversation, and a prompt arrives meanwhile.
    let release!: () => void
    fake.holdConversationRead = new Promise<void>((resolve) => { release = resolve })
    // The watcher the claim's activation starts is slow to go live, so the prompt's turn starts first.
    let goLive!: () => void
    fake.holdLive = new Promise<void>((resolve) => { goLive = resolve })
    fake.storeKeysError = undefined
    await fake.advance(30_000)
    expect(fake.holdConversationRead).toBeUndefined()
    const after = turn($, fake, 'native-after', 'after')
    await fake.settle()
    // Once the catch-up has saved, the binding is read again before its end mark is dropped. Rows
    // that wait for the catch-up are recorded meanwhile, and that later save must not undo them.
    let reads = 0
    let reread!: () => void
    const rereading = new Promise<void>((resolve) => { reread = resolve })
    fake.holdStoreGet = (storeKey) =>
      storeKey === `session:${fake.session}` && binding(fake).next > next && ++reads === 2 ? rereading : undefined
    release()
    await fake.settle()
    reread()
    await fake.settle()
    goLive()
    await after
    await fake.settle()
    fake.holdStoreGet = undefined
    expect(await drawBandText($)).not.toContain('Not syncing yet')
    expect(said(fake)).toEqual([
      ['user_message', 'before'],
      ['user_message', 'said meanwhile'],
      ['agent_message', 'reply meanwhile'],
      ['user_message', 'after'],
    ])
    expect(repliesOutsideTurns(fake)).toEqual([])
    expect(fake.aborts).toEqual([])
    fake.expectClean()
  })

  test('a session waits for another process to finish with its saved state, then records', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    await turn($, fake, 'native-before', 'before')
    await $.session.end(sessionEnd(fake.session))

    const other = { pid: 77, started: 'Tue Jan  2 00:00:00 2024' }
    fake.processes.push(other)
    const upkeep = `${claimKey(fake.session, other)}:upkeep`
    fake.store.set(upkeep, { ...other, upkeep: true })
    await startAuto($, fake, 'resume')
    expect(await drawBandText($)).toContain('Not syncing yet')
    // Nothing had been said when the wait began, so there is no reply to count from: all of it is new.
    expect(fake.messages).toEqual([])
    fake.turns = 2
    await turn($, fake, 'native-during', 'said meanwhile')
    fake.messages = [userText('said meanwhile'), reply('reply meanwhile')]

    fake.store.delete(upkeep)
    await fake.advance(30_000)
    await fake.settle()
    await turn($, fake, 'native-after', 'after')
    expect(said(fake)).toEqual([
      ['user_message', 'before'],
      ['user_message', 'said meanwhile'],
      ['agent_message', 'reply meanwhile'],
      ['user_message', 'after'],
    ])
    expect(fake.logs.join('\n')).not.toContain("isn't in the Delta thread")
    fake.expectClean()
  })

  test('a clear session activates and uploads to the organization', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-1'))
    await startAuto($, fake, 'clear')
    expect(fake.server.thread).toBe(fake.threadId)
    expect(fake.server.upload).toEqual({ organization: 'org-1', visibility: 'organization' })
    fake.expectClean()
  })

  test('a session that already holds a binding is never created again', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    // A saved binding may be an earlier share, a pending join, or a resume; activation never replaces it.
    fake.setBinding(fake.session, { session: fake.session, snapshot: true, next: 4, pending: [], thread: 'existing-thread' })
    await startAuto($, fake)
    expect(fake.server.thread).toBeUndefined()
    expect(fake.operations()).not.toContain('create')
    fake.expectClean()
  })

  test('a CLI this plugin cannot record against leaves auto mode off and says which to update', async ($, on) => {
    const fake = fakeThreads(on)
    fake.contractRange = { min: 1, max: 3 }
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    expect(fake.server.thread).toBeUndefined()
    expect(fake.logs.join('\n')).toContain("This session isn't syncing: This Delta is too old for this plugin. Update Delta to continue.")
    expect(binding(fake)).toBeUndefined()
    fake.expectClean()
  })

  test('holds the first prompt, row, and turn until the auto decision, so none is lost', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    let release!: () => void
    // Hold the contract check itself, not create/attach: this is the window before staging.
    fake.holdRun = (operation) => operation === 'contract'
      ? new Promise<void>((resolve) => { release = resolve }) : undefined
    fake.turns = 0
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    // The decision is still pending: nothing is staged, so an unfixed session would drop what follows.
    expect(fake.binding()).toBeUndefined()

    const submitted = $.prompt.submit(prompt('first'))
    const appended = $.session.append({
      door: 'prompt', origin: { kind: 'composer' }, uuid: 'first-prompt',
      message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'first' }] },
    } as never)
    const starting = $.turn.start(turnStart('native-first', 'first'))
    await fake.settle()
    expect(fake.aborts).toEqual([])

    release()
    expect((await submitted).drop).toBeUndefined()
    await appended
    await starting
    await fake.settle()
    await $.turn.complete(turnComplete('native-first'))
    await fake.settle()
    await fake.advance(120_000)
    await fake.settle()

    expect(fake.updates().some((record) => JSON.stringify(record.update).includes('first'))).toBe(true)
    expect(fake.finishes()).toEqual(fake.starts())
    fake.expectClean()
  })

  test("the plugin's own question draws a hint beside each option, and no other question changes", async ($, on) => {
    const fake = fakeThreads(on)
    let drawn: any
    // Stands in for Claude Code's dialog: records what it would draw, and answers with its own drawing.
    on('ui.render', { component: 'AskUserQuestion' }, ($, e) => { drawn = e.props; return { type: 'engine', ref: 0 } })
    fake.organizations = [{ id: 'org-1', name: 'Guild', current: false }, { id: 'org-2', name: 'Zed', current: true }]
    let answer!: (value: unknown) => void
    fake.answerQuestion = () => new Promise((resolve) => { answer = resolve })
    // A resumed session, so the setup offer stays out of the way.
    await startAuto($, fake, 'resume')
    const setup = $.command.run({ ...typedDelta('setup') } as never)
    await fake.settle()
    const team = fake.questions.find((question) => question.questions[0].header === 'Team')!
    const render = (questions: unknown[]) =>
      $.ui.render({ component: 'AskUserQuestion', requestId: 'call-1', surface: 'terminal', props: { tool: 'AskUserQuestion', questions } } as never)
    await render(team.questions)
    // Only the selected team carries a hint; every other option is drawn as asked.
    expect(drawn.questions[0].options.map((option: any) => [option.label, option.description || undefined])).toEqual([
      ['Zed', 'Current team'], ['Guild', undefined], ['Cancel', undefined],
    ])
    // Claude's own question, with the same labels, is drawn as asked.
    const theirs = [{ question: 'Which library?', header: 'Library', options: [{ label: 'Zed', description: '' }, { label: 'Guild', description: '' }] }]
    await render(theirs)
    expect(drawn.questions).toEqual(theirs)
    // Once answered, the plugin's question leaves no hints behind.
    answer({ result: { answers: { [team.questions[0].question]: 'Cancel' } } })
    await setup
    await render(team.questions)
    expect(drawn.questions[0].options.every((option: any) => !option.description)).toBe(true)
    fake.expectClean()
  })

  test('a new session without a policy never holds a prompt behind the open setup offer', async ($, on) => {
    const fake = fakeThreads(on)
    let answer!: (value: unknown) => void
    fake.answerQuestion = () => new Promise((resolve) => { answer = resolve })
    fake.turns = 0
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.questions).toHaveLength(1)
    let answered = false
    const submitted = $.prompt.submit(prompt('while the offer is open')).then((result) => { answered = true; return result })
    await fake.settle()
    expect(answered).toBe(true)
    answer({ result: { answers: { [fake.questions[0].questions[0].question]: 'Not now' } } })
    expect((await submitted).drop).toBeUndefined()
    await fake.settle()
    fake.expectClean()
  })

  test('quitting partway through setup offers it again', async ($, on) => {
    const fake = fakeThreads(on)
    const answers: ((value: unknown) => void)[] = []
    fake.answerQuestion = () => new Promise((resolve) => { answers.push(resolve) })
    await startAuto($, fake)
    answers[0]!({ result: { answers: { [fake.questions[0].questions[0].question]: 'Set up now' } } })
    await fake.settle()
    // The wizard's first question is open and never answered.
    expect(fake.questions).toHaveLength(2)
    const offered = [...fake.store.keys()].find((key) => key.startsWith('setup-offered:'))!
    expect(fake.store.get(offered)).toBe(true)
    await $.session.end({ ...sessionEnd(fake.session), reason: 'prompt_input_exit' })
    expect(fake.store.get(offered)).toBe(false)
  })

  test('a Manual session has no idle band but shows Syncing once shared and on resume', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('manual'))
    await startAuto($, fake)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'band' })).toBeUndefined()
    await $.command.run(shareCommand)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(await drawBandText($)).toContain('Syncing')
    await $.session.end(sessionEnd(fake.session))
    await startAuto($, fake, 'resume')
    expect(await drawBandText($)).toContain('Syncing')
  })

  test('a session that ends during attach starts no watcher and gives no share advice', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    let release!: () => void
    fake.holdRun = (operation) => operation === 'attach'
      ? new Promise<void>((resolve) => { release = resolve }) : undefined
    fake.turns = 0
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    // Attach is pending; the session ends, then attach completes.
    await $.session.end(sessionEnd(fake.session))
    release()
    await fake.settle()
    expect(fake.watches).toHaveLength(0)
    expect(fake.logs.join('\n')).not.toContain('/delta-share')
    fake.expectClean()
  })
})

describe('the band on an automatic session', () => {
  test('shows the link and its audience once Delta finishes the background upload, without a prompt or a share', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-1'))
    fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }]
    // `thread create` returns the upload intent before Delta registers the thread, so the first
    // status has no link. The upload is the band's operation, like a share's steps, so even a
    // one-row band shows it.
    await startAuto($, fake)
    expect(await drawnInRows($, 1)).toContain('Waiting to sync…')
    // Delta registers the thread: the URL appears, but the content upload is still running, so the
    // first-upload operation stays on the band's row instead of moving to a hidden second row.
    fake.server.registered = true
    await fake.advance(1_000)
    await fake.settle()
    await drawBandText($)
    await fake.settle()
    const registering = await drawnInRows($, 1)
    expect(registering).toContain('Syncing to DeltaDB…')
    expect(registering).not.toContain('Synced to DeltaDB')
    // Only Delta's confirmation of the content ends the first-upload operation.
    fake.server.confirmed = true
    await fake.advance(2_000)
    await fake.settle()
    await drawBandText($)
    await fake.settle()
    const finished = await drawBandText($)
    expect(finished).toContain('Synced to DeltaDB')
    expect(finished).toContain(`https://delta.dev/join/${fake.shareId}`)
    expect(finished).toContain('Shared with Zed')
    await fake.advance(5_000)
    await fake.settle()
    const band = await drawBandText($)
    expect(band).toContain(`https://delta.dev/join/${fake.shareId}`)
    expect(band).not.toContain('Synced to DeltaDB')
    // Organization mode reaches the organization through the upload, never through `thread share`.
    expect(fake.server.shared).toBe(false)
    fake.expectClean()
  })

  for (const mode of ['organization', 'private'] as const) {
    test(`a ${mode} thread in a personal organization is synced, never shared, and offers no share control`, async ($, on) => {
      const fake = fakeThreads(on)
      // The fake account's login is `tester`, so this is its personal organization by name.
      fake.files.set(POLICY, policy(mode, 'org-p'))
      fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }, { id: 'org-p', name: "tester's Organization", current: false }]
      fake.server.registered = true
      fake.server.confirmed = true
      await startAuto($, fake)
      await drawBandText($)
      await fake.settle()
      const band = await drawBandText($)
      expect(band).toContain("Private · tester's Organization")
      expect(band).not.toContain('Shared with')
      // A wide band has room for every control, so a share control would be drawn if offered.
      expect(JSON.stringify(await $.ui.render({ ...abovePrompt, props: { ...abovePrompt.props, bodyColumns: 200 } }))).not.toContain('Share with')
      fake.expectClean()
    })
  }

  test('a failed background upload shows its reason on the band', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    // Delta registered the thread but rejected the content upload, so the URL exists and the upload failed.
    fake.server.registered = true
    fake.server.uploadFailure = 'storage quota exceeded'
    await startAuto($, fake)
    await fake.advance(1_000)
    await fake.settle()
    await drawBandText($)
    await fake.settle()
    const band = await drawBandText($)
    expect(band).toContain('Sync failed: storage quota exceeded')
    expect(band).toContain(`https://delta.dev/join/${fake.shareId}`)
    expect(band).not.toContain('Synced to DeltaDB')
    fake.expectClean()
  })

  test('follows the upload after activation even when the watcher never becomes ready', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    fake.server.registered = true
    fake.server.confirmed = true
    // The watcher never emits readiness, so only a status read made on its own can report the link.
    fake.onWatch = () => {}
    await startAuto($, fake)
    expect(fake.live()?.ready).toBe(false)
    await fake.advance(2_000)
    await fake.settle()
    expect(await drawBandText($)).toContain(`https://delta.dev/join/${fake.shareId}`)
    fake.expectClean()
  })

  test('a private thread is labelled with its own organization and offers a share control that publishes the same thread', async ($, on) => {
    const fake = fakeThreads(on)
    // The setting names an organization other than the current one, and status names none, as real
    // CLIs have answered; the band still names the setting's.
    fake.files.set(POLICY, policy('private', 'org-2'))
    fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }, { id: 'org-2', name: 'Personal', current: false }]
    fake.server.reportsOrganization = false
    fake.server.registered = true
    fake.server.confirmed = true
    await startAuto($, fake)
    const thread = fake.server.thread
    // The first draw reads the organization directory; the next one names it.
    await drawBandText($)
    await fake.settle()
    expect(await drawBandText($)).toContain('Private · Personal')
    await fake.settle()
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await terminal.find({ type: 'Button', text: 'Share with Personal' })).toBeDefined()
    await terminal.press({ key: 'share' })
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    // The existing thread is published in place: no new thread, no re-export.
    expect(fake.server.thread).toBe(thread)
    expect(fake.operations().filter((operation) => operation === 'create')).toHaveLength(1)
    expect(fake.operations()).toContain('share')
    expect(fake.exports).toBe(0)
    fake.expectClean()
  })

  test('the share control pressed during a turn shares once the turn ends', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }]
    fake.server.registered = true
    fake.server.confirmed = true
    await startAuto($, fake)
    await $.prompt.submit(prompt('working'))
    await $.turn.start(turnStart('busy', 'working'))
    await fake.settle()
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await terminal.find({ type: 'Button', text: 'Share after this turn' })).toBeDefined()
    await terminal.press({ key: 'share' })
    await fake.settle()
    expect(fake.operations()).not.toContain('share')
    // A mounted drawing is not redrawn after its press; a fresh one shows the queued share.
    const queued = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await queued.find({ type: 'Button', text: 'Sharing after this turn' })).toBeDefined()
    await $.turn.complete(turnComplete('busy'))
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.operations()).toContain('share')
    fake.expectClean()
  })
})

describe('offline recording', () => {
  test('keeps a prompt and its turn while Delta is unreachable, then drains after reconnect', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)

    fake.commandFault = OFFLINE_STATUS
    fake.appendOffline = true
    expect((await $.prompt.submit(prompt('offline'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-offline', 'offline'))
    await fake.settle()
    // The watcher's absence does not stop Claude's turn.
    expect(fake.aborts).toEqual([])
    // Records are appended with local acknowledgment and stay queued.
    expect(fake.delta().some((argv) => argv.includes('--acknowledge') && argv.includes('local'))).toBe(true)
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    await $.turn.complete(turnComplete('native-offline'))
    await fake.settle()

    // Delta comes back; the retry drains everything without a replayed prompt.
    fake.commandFault = undefined
    fake.appendOffline = false
    await fake.advance(120_000)
    await fake.settle()
    expect(binding(fake).pending).toEqual([])
    expect(fake.finishes()).toEqual(fake.starts())
    expect(fake.entered).toHaveLength(1)
    fake.expectClean()
  })

  test('a /delta share session records offline like an automatic one', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    // A shared thread is registered, so Delta's background uploader pushes what it acknowledges
    // locally: delivery while Delta is unreachable neither blocks Claude nor drops the prompt.
    fake.commandFault = OFFLINE_STATUS
    fake.appendOffline = true
    expect((await $.prompt.submit(prompt('shared offline'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-shared', 'shared offline'))
    await fake.settle()
    expect(fake.aborts).toEqual([])
    expect(fake.delta().some((argv) => argv.includes('--acknowledge') && argv.includes('local'))).toBe(true)
    fake.commandFault = undefined
    fake.appendOffline = false
    await fake.advance(120_000)
    await fake.settle()
    expect(binding(fake).pending).toEqual([])
    fake.expectClean()
  })

  test('a non-retryable refusal pauses delivery but never drops a prompt or publishes', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    fake.commandFault = { operation: 'append', code: 'not_visible', message: 'thread deleted', retryable: false }
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-nonretry'))
    await fake.settle()
    expect((fake.binding() as any).pending.length).toBeGreaterThan(0)
    // A delivery pause stops delivery, not Claude: the next prompt retries and is accepted.
    expect((await $.prompt.submit(prompt('next'))).drop).toBeUndefined()
    await fake.settle()
    // The turn keeps running, and an automatic session never publishes as recovery.
    expect(fake.aborts).toEqual([])
    expect(fake.operations()).not.toContain('share')
    fake.expectClean()
  })

  test('a refused offline append pauses delivery, keeps prompts, and shows both controls until resolved', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    refuseChanges(fake)
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-refused', 'one'))
    await fake.settle()
    // The records stay queued and Claude keeps working: the pause stops delivery, not the turn.
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    expect(fake.aborts).toEqual([])
    expect(await drawBandText($)).toContain("Delta couldn't publish this thread's offline changes.")
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await terminal.find({ type: 'Button', text: 'Fork & Restore' })).toBeDefined()
    expect(await terminal.find({ type: 'Button', text: 'Discard' })).toBeDefined()
    // A further prompt is accepted and its records stay queued, not lost.
    expect((await $.prompt.submit(prompt('still here'))).drop).toBeUndefined()
    await fake.settle()
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    // Resolving it elsewhere lets the next append succeed, which clears the choice.
    fake.refusedChanges = undefined
    expect((await $.prompt.submit(prompt('resolved elsewhere'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-resolved', 'resolved elsewhere'))
    await fake.settle()
    expect(binding(fake).pending).toEqual([])
    expect(await drawBandText($)).not.toContain('Fork & Restore')
    fake.expectClean()
  })

  test('Fork & Restore forks the refused changes, discards the original, and drains the queued records', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    refuseChanges(fake, 'thread-fork-1')
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-fork', 'one'))
    await fake.settle()
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await terminal.find({ type: 'Button', text: 'Fork & Restore' })).toBeDefined()
    await terminal.press({ key: 'fork' })
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.operations()).toEqual(expect.arrayContaining(['fork', 'discard']))
    expect(binding(fake).pending).toEqual([])
    expect(fake.logs.filter((log) => log.includes('thread-fork-1'))).toHaveLength(1)
    expect(await drawBandText($)).not.toContain('Fork & Restore')
    fake.expectClean()
  })

  test('a failed discard after a fork stays paused with the controls and can fork again', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    refuseChanges(fake, 'thread-fork-2')
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-fork-failed', 'one'))
    await fake.settle()
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    // The discard fails after the fork, so the refusal stays and the person may try again.
    fake.commandFault = { operation: 'discard', code: 'failed', message: 'discard failed', retryable: false }
    expect(await terminal.find({ type: 'Button', text: 'Fork & Restore' })).toBeDefined()
    await terminal.press({ key: 'fork' })
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.operations()).toEqual(expect.arrayContaining(['fork', 'discard']))
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    expect(await drawBandText($)).toContain('Fork & Restore')
    fake.expectClean()
  })

  test('Discard drops the refused changes and drains the queued records', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await startAuto($, fake)
    refuseChanges(fake)
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-discard', 'one'))
    await fake.settle()
    expect(binding(fake).pending.length).toBeGreaterThan(0)
    const terminal = await $.ui.mount({ plugin: 'delta', surface: 'terminal', component: 'AbovePrompt', props: { ...abovePrompt.props } })
    expect(await terminal.find({ type: 'Button', text: 'Discard' })).toBeDefined()
    await terminal.press({ key: 'discard' })
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.operations()).toContain('discard')
    expect(binding(fake).pending).toEqual([])
    expect(await drawBandText($)).not.toContain('Discard')
    fake.expectClean()
  })

  // Create and attach leave the same staged binding until both finish, so holding attach covers
  // the window for either.
  test('a prompt and rows arriving during activation are accepted and drain once it completes', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-1'))
    let release!: () => void
    fake.holdRun = (operation) => operation === 'attach' ? new Promise<void>((resolve) => { release = resolve }) : undefined
    fake.turns = 0
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    // The thread exists but the checkout is not attached: a prompt must still be accepted, and its
    // turn must not be stopped, while activation is in flight.
    expect(binding(fake).thread).toBeUndefined()
    expect((await $.prompt.submit(prompt('during attach'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-attach'))
    await fake.settle()
    expect(fake.aborts).toEqual([])
    release()
    await fake.settle()
    await fake.advance(120_000)
    await fake.settle()
    expect(binding(fake)).toMatchObject({ thread: fake.threadId, checkout: CHECKOUT, pending: [] })
    expect(fake.operations()).not.toContain('share')
    fake.expectClean()
  })

  test('a session that ended before activation finished completes it on resume without dropping a prompt or stopping its turn', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    fake.commandFault = { operation: 'create', code: 'app_unavailable', message: 'Delta is unreachable', retryable: true }
    await startAuto($, fake)
    expect(binding(fake)).toMatchObject({ autoUpload: expect.anything(), snapshot: true })
    expect(binding(fake).thread).toBeUndefined()
    await $.session.end(sessionEnd(fake.session))
    expect(binding(fake).endedAt).toEqual(expect.any(Number))

    fake.commandFault = undefined
    await startAuto($, fake, 'resume')
    expect((await $.prompt.submit(prompt('after resume'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-resumed'))
    await fake.settle()
    expect(fake.aborts).toEqual([])
    await fake.advance(120_000)
    await fake.settle()
    expect(binding(fake)).toMatchObject({ thread: fake.threadId, checkout: CHECKOUT })
    expect(binding(fake).endedAt).toBeUndefined()
    expect(fake.server.upload).toEqual({ organization: 'org-1', visibility: 'private' })
    expect(fake.operations()).not.toContain('share')
    fake.expectClean()
  })

  test('a policy naming an organization the account is not in records nothing and explains once per repository', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-other'))
    const explained = () => fake.logs.filter((log) => log.includes("org-other, which your Delta account isn't a member of")).length
    await startAuto($, fake)
    // The membership check runs before staging, so nothing is created or queued.
    expect(fake.operations()).not.toContain('create')
    expect(binding(fake)).toBeUndefined()
    expect(await drawBandText($)).toContain("isn't in this repo's team")
    expect(explained()).toBe(1)
    expect((await $.prompt.submit(prompt('one'))).drop).toBeUndefined()
    await fake.settle()
    expect(fake.operations()).not.toContain('create')
    expect(binding(fake)).toBeUndefined()

    // The next new session in the repository keeps the band line without repeating the explanation.
    await startAuto($, fake, 'clear')
    expect(await drawBandText($)).toContain("isn't in this repo's team")
    expect(explained()).toBe(1)
    fake.expectClean()
  })

  for (const { operation, after } of [
    { operation: 'attach', after: false },
    { operation: 'attach', after: true },
    { operation: 'worktree mount', after: false },
  ]) {
    test(`a permanent ${operation} failure (${after ? 'lost receipt' : 'refusal'}) preserves partial setup for explicit recovery`, async ($, on) => {
      const fake = fakeThreads(on)
      fake.files.set(POLICY, policy('private', 'org-1'))
      fake.commandFault = {
        operation, code: 'checkout_in_use', reason: 'worktree_directory_in_use', retryable: false,
        message: 'Checkout is managed by another thread', after,
      }
      let release!: () => void
      fake.holdRun = (step) => step === 'attach' ? new Promise<void>((resolve) => { release = resolve }) : undefined
      await startAuto($, fake)
      expect((await $.prompt.submit(prompt('during attach'))).drop).toBeUndefined()
      await $.turn.start(turnStart('native-partial-setup', 'during attach'))
      await fake.settle()
      const queued = binding(fake).pending.flatMap((entry: any) => entry.files)
      expect(queued.length).toBeGreaterThan(0)
      const records = binding(fake).pending.map((entry: any) => ({
        sequence: entry.sequence, line: entry.files.map((path: string) => fake.files.get(path)).join(''),
      }))
      release()
      await fake.settle()
      expect(binding(fake).thread).toBeUndefined()
      expect(binding(fake).pendingActivation).toMatchObject({
        thread: fake.threadId, refusal: { transcript: expect.stringContaining('Checkout is managed by another thread') },
      })
      const reference = binding(fake).checkoutReference ?? `${binding(fake).pendingWorktree.reference}#t=0`
      if (operation !== 'attach' || after) expect(fake.server.mount!.reference).toBe(reference)
      expect(queued.every((path: string) => fake.files.has(path))).toBe(true)
      expect(fake.records()).toEqual([])
      const operations = fake.operations()

      // Prompts and resumes keep capturing locally but do not repeat a permanent refusal.
      expect((await $.prompt.submit(prompt('after refusal'))).drop).toBeUndefined()
      await $.turn.complete(turnComplete('native-partial-setup'))
      await fake.settle()
      await $.session.end(sessionEnd(fake.session))
      await startAuto($, fake, 'resume')
      expect(fake.operations()).toEqual(operations)
      expect(binding(fake).pendingActivation.refusal).toBeDefined()
      expect(queued.every((path: string) => fake.files.has(path))).toBe(true)

      fake.commandFault = undefined
      fake.holdRun = undefined
      await fake.share($)
      expect(fake.server.localWorktrees.size).toBe(1)
      expect(fake.server.mount!.reference).toBe(reference)
      expect(binding(fake)).toMatchObject({ thread: fake.threadId, checkoutReference: reference, pending: [] })
      expect(binding(fake).pendingActivation).toBeUndefined()
      for (const record of records)
        expect(fake.server.records.get(record.sequence)?.line + '\n').toBe(record.line)
      expect(fake.exports).toBe(0)
      fake.expectClean()
    })
  }

  test('a retryable mount failure automatically resumes the saved setup', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    fake.commandFault = {
      operation: 'worktree mount', code: 'app_unavailable', message: 'Delta is unreachable', retryable: true,
    }
    await startAuto($, fake)
    expect(binding(fake).pendingActivation).toEqual({ thread: fake.threadId })
    expect(binding(fake).thread).toBeUndefined()
    const reference = binding(fake).checkoutReference
    fake.commandFault = undefined
    expect((await $.prompt.submit(prompt('retry setup'))).drop).toBeUndefined()
    await fake.settle()
    expect(binding(fake)).toMatchObject({ thread: fake.threadId, checkoutReference: reference })
    expect(binding(fake).pendingActivation).toBeUndefined()
    expect(fake.server.localWorktrees.size).toBe(1)
    expect(fake.operations().filter((operation) => operation === 'create')).toHaveLength(1)
    fake.expectClean()
  })

  test('a permanent refusal during activation stops recording and removes what was queued', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    // Memberships aren't loaded, so only the create itself can refuse.
    fake.organizations = []
    fake.files.set(POLICY, policy('private', 'org-1'))
    // Delta builds before `organization_not_member` publish it as `not_visible`.
    fake.commandFault = { operation: 'create', code: 'not_visible', reason: 'organization_not_member', message: 'not a member of org-1', retryable: false }
    let release!: () => void
    fake.holdRun = (operation) => operation === 'create' ? new Promise<void>((resolve) => { release = resolve }) : undefined
    await startAuto($, fake)
    expect((await $.prompt.submit(prompt('during create'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-refused', 'during create'))
    await fake.settle()
    const queued = binding(fake).pending.flatMap((entry: any) => entry.files)
    expect(queued.length).toBeGreaterThan(0)

    release()
    await fake.settle()
    expect(binding(fake)).toBeUndefined()
    expect(queued.filter((path: string) => fake.files.has(path))).toEqual([])
    expect(await drawBandText($)).toContain("isn't in this repo's team")
    // Nothing retries: the next prompt is accepted without another create or a new queue.
    expect((await $.prompt.submit(prompt('after'))).drop).toBeUndefined()
    await fake.settle()
    expect(fake.operations().filter((operation) => operation === 'create')).toHaveLength(1)
    expect(binding(fake)).toBeUndefined()
    fake.expectClean()
  })
})

describe('setup command and policy problems', () => {
  test('a headless session refuses /delta setup and never offers onboarding', async ($, on) => {
    const fake = fakeThreads(on)
    fake.surfaces = []
    await startAuto($, fake)
    expect(fake.delta().some((argv) => argv.includes('org'))).toBe(false)
    const answer = await $.command.run({ ...typedDelta('setup') } as never)
    expect((answer as any).text).toContain('needs an interactive Claude Code terminal')
    expect(fake.files.has(POLICY)).toBe(false)
    expect(fake.authCalls).toEqual([])
    fake.expectClean()
  })

  test('a malformed policy is reported once and leaves the checkout recording manually', async ($, on) => {
    const fake = fakeThreads(on)
    const broken = '{ not json'
    fake.files.set(POLICY, broken)
    await startAuto($, fake)
    expect(fake.logs.join('\n')).toContain("couldn't be used")
    expect(fake.files.get(POLICY)).toBe(broken)
    expect(fake.server.thread).toBeUndefined()
    expect(fake.operations()).not.toContain('create')
    fake.expectClean()
  })
})

describe('store retention', () => {
  test('a failed cleanup is logged only to debug without interrupting an existing recording', async ($, on) => {
    const fake = fakeThreads(on)
    await startAuto($, fake)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    fake.storeKeysError = 'store file is unreadable'
    await startAuto($, fake, 'resume')

    expect(fake.debugLogs.join('\n')).toContain('Delta could not clean up old recordings')
    expect(fake.debugLogs.join('\n')).toContain(fake.storeKeysError)
    expect(fake.logs.join('\n')).not.toContain(fake.storeKeysError)
    expect((await $.prompt.submit(prompt('still recording'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('the store prunes a long-ended session through activation, and keeps every unsettled one', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'expired')
    seedEnded(store, 'marked-recent', { endedAt: 0 })
    seedEnded(store, 'keeper', { next: 5, pending: [{ sequence: 1, files: [], digest: 'x' }] })
    seedEnded(store, 'captured', { captureFailure: 'disk full' })
    seedEnded(store, 'joining', { joinTransition: { locator: 'x' } })
    seedEnded(store, 'partial-setup', { pendingActivation: { thread: 'created-thread' } })
    seedEnded(store, 'live', { endedAt: undefined })
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.advanceUntil(() => !store.has('appended:partial-setup'), DELETE_GAP_MS)
    await fake.settle()
    const keys = [...store.keys()]
    expect(keys).not.toContain('session:expired')
    expect(keys).not.toContain('appended:expired')
    expect(fake.binding('expired')).toBeUndefined()
    // Never a binding without an end marker, one within the horizon, or one something still needs.
    for (const id of ['live', 'marked-recent']) expect(keys).toContain(`session:${id}`)
    // One that ended long ago and is still needed leaves the store for its folder.
    for (const id of ['keeper', 'captured', 'joining', 'partial-setup']) {
      expect(keys).not.toContain(`session:${id}`)
      expect(fake.saved(id, 'binding')).toMatchObject({ session: id })
    }
    fake.expectClean()
  })

  test("an unused session's keys are moved to its folder, and one in use keeps them", async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    const week = 7 * 24 * 60 * 60 * 1000
    // Each is needed still, so pruning leaves it.
    const needed = { captureFailure: 'disk full' }
    seedEnded(store, 'idle', needed)
    store.set('child:idle:agent-1', { session: 'idle', agentId: 'agent-1', next: 3, pending: [] })
    store.set('appended:idle', { thread: 't', items: { 'item-a': 'shown-a', 'item-b': 'omitted' } })
    store.set('drawn:idle:row-1', 'item-a')
    store.set('drawn:idle:row-2', { echo: true })
    // Killed before its end was marked, with a transcript last written long ago.
    seedEnded(store, 'killed', { ...needed, endedAt: undefined, transcript: '/transcripts/killed.jsonl' })
    fake.files.set('/transcripts/killed.jsonl', '{}\n')
    fake.modified.set('/transcripts/killed.jsonl', -2 * week)
    seedEnded(store, 'written-lately', { ...needed, transcript: '/transcripts/lately.jsonl' })
    fake.files.set('/transcripts/lately.jsonl', '{}\n')
    fake.modified.set('/transcripts/lately.jsonl', 0)
    seedEnded(store, 'no-sign', { endedAt: undefined })
    const hour = 60 * 60 * 1000
    // An end mark is dropped by a resume, so a marked session needs only a short wait.
    seedEnded(store, 'ended-today', { endedAt: -2 * hour, transcript: '/transcripts/today.jsonl' })
    fake.files.set('/transcripts/today.jsonl', '{}\n')
    fake.modified.set('/transcripts/today.jsonl', -2 * hour)
    seedEnded(store, 'ending', { endedAt: -hour / 2 })
    // Without a mark it may be open in an earlier version's process, however long since its last write.
    seedEnded(store, 'unmarked-today', { endedAt: undefined, transcript: '/transcripts/unmarked.jsonl' })
    fake.files.set('/transcripts/unmarked.jsonl', '{}\n')
    fake.modified.set('/transcripts/unmarked.jsonl', -2 * hour)
    // Open in another Claude process.
    seedEnded(store, 'claimed', needed)
    fake.processes.push({ pid: 5151, started: 'Mon Jan  1 00:00:01 2024' })
    store.set('owner:claimed:5151:Mon-Jan-1-00-00-01-2024', { pid: 5151, started: 'Mon Jan  1 00:00:01 2024' })
    // Opened in that process once this run had listed the claims.
    seedEnded(store, 'claimed-late', needed)
    fake.afterStoreSet = (storeKey) => {
      if (!storeKey.includes(':upkeep')) return
      store.set('owner:claimed-late:5151:Mon-Jan-1-00-00-01-2024', { pid: 5151, started: 'Mon Jan  1 00:00:01 2024' })
      // A process killed as it moved a session left its claim on it, which holds nobody off for long.
      if (store.has('session:killed')) store.set('owner:killed:999:gone:upkeep', { pid: 999, started: 'gone', upkeep: true })
    }
    // Saved to files by this version since, which is newer than what its key holds.
    seedEnded(store, 'saved-since', needed)
    const sinceSaved = { session: 'saved-since', next: 9, acknowledged: 8, endedAt: -2 * week }
    fake.files.set(`${CONFIG}/delta-plugin/sessions/saved-since/binding`, stateText(sinceSaved))
    // Its binding's files hold no whole copy, as when a pass was killed writing the first.
    seedEnded(store, 'cut-short', needed)
    fake.files.set(`${CONFIG}/delta-plugin/sessions/cut-short/binding`, 'cut sh')
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    const moved = ['idle', 'killed', 'ended-today', 'saved-since', 'cut-short']
    await fake.advanceUntil(() => ![...store.keys()].some((storeKey) => moved.some((id) => storeKey.includes(`:${id}`))), DELETE_GAP_MS)
    await fake.settle()

    const keys = [...store.keys()]
    expect(fake.saved('cut-short', 'binding')).toMatchObject({ session: 'cut-short', captureFailure: 'disk full' })
    for (const id of moved) expect(keys.filter((storeKey) => storeKey.includes(`:${id}`))).toEqual([])
    expect(fake.saved('idle', 'binding')).toEqual(expect.objectContaining({ session: 'idle', captureFailure: 'disk full' }))
    expect(fake.ledger('idle')).toEqual({ thread: 't', items: { 'item-a': 'shown-a', 'item-b': 'omitted' } })
    expect(fake.saved('idle', 'children/agent-1')).toEqual({ session: 'idle', agentId: 'agent-1', next: 3, pending: [] })
    expect(fake.files.get(`${CONFIG}/delta-plugin/sessions/idle/rows-0`)).toBe('row-1\titem-a\nrow-2\t\n')
    expect(fake.saved('killed', 'binding')).toMatchObject({ session: 'killed' })
    expect(fake.saved('saved-since', 'binding')).toEqual(sinceSaved)
    // Each session was claimed only while it was moved.
    expect(keys.filter((storeKey) => storeKey.includes(':upkeep'))).toEqual([])
    for (const id of ['written-lately', 'no-sign', 'ending', 'unmarked-today', 'claimed', 'claimed-late']) {
      expect(keys).toContain(`session:${id}`)
      expect(keys).toContain(`appended:${id}`)
      expect(fake.saved(id, 'binding')).toBeUndefined()
    }
    fake.expectClean()
  })

  test('a key stays in the store when its file cannot be written', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'unwritten', { captureFailure: 'disk full' })
    fake.failStoreSet = true
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.advanceUntil(() => fake.debugLogs.some((log) => log.includes('session unwritten')), DELETE_GAP_MS)
    await fake.settle()
    expect(store.get('session:unwritten')).toMatchObject({ session: 'unwritten' })
    expect(store.has('appended:unwritten')).toBe(true)
    expect(fake.debugLogs.join('\n')).toContain('could not move the saved state of session unwritten')
    fake.expectClean()
  })

  test('keys are moved a slice at a time, part-way through a session if need be, until none is left', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'long', { captureFailure: 'disk full' })
    const rows = KEYS_PER_SLICE + 30
    for (let index = 0; index < rows; index++) store.set(`drawn:long:row-${index}`, `item-${index}`)
    seedEnded(store, 'other', { captureFailure: 'disk full' })
    const left = () => [...store.keys()].filter((storeKey) => /^(session|appended|drawn):(long|other)/.test(storeKey)).length
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    // Each delete is followed by a wait, so that other processes can write the store between them.
    const before = left()
    expect(before).toBeGreaterThan(rows)
    await fake.advance(DELETE_GAP_MS)
    expect(left()).toBe(before - 1)

    await fake.advanceUntil(() => left() === 0, DELETE_GAP_MS)
    await fake.settle()
    // The first slice ended among the session's rows, and the next added the rest to the same log.
    expect(fake.files.get(`${CONFIG}/delta-plugin/sessions/long/rows-0`)!.split('\n').length - 1).toBe(rows)
    expect(fake.saved('other', 'binding')).toMatchObject({ session: 'other' })
    fake.expectClean()
  })

  test("another process's fresh mark keeps this one off sessions that are not its own", async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'old', { captureFailure: 'disk full' })
    const mark = `${CONFIG}/delta-plugin/sessions/migrating`
    fake.files.set(mark, '0 another-process\n')
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(DELETE_GAP_MS)
    expect(store.has('session:old')).toBe(true)
    expect(fake.files.get(mark)).toBe('0 another-process\n')

    // A process that stopped leaves a mark that goes stale, and this one then takes over.
    await fake.advance(60 * 1000)
    await fake.advanceUntil(() => !store.has('appended:old'), DELETE_GAP_MS)
    await fake.settle()
    expect(fake.saved('old', 'binding')).toMatchObject({ session: 'old' })
    expect(fake.files.get(mark)).not.toBe('0 another-process\n')
    fake.expectClean()
  })

  test('a share a full store has no room to claim is refused, and goes through once moving keys has made room', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'old', { captureFailure: 'disk full' })
    // Full until the last of the old session's keys is deleted.
    fake.storeFull = () => store.has('appended:old')
    await startAuto($, fake)
    const claims = () => [...store.keys()].filter((storeKey) => storeKey.startsWith(`owner:${fake.session}:`))

    // No other process could see the claim, so nothing is created for the session.
    expect(await fake.share($)).toBe(CLAIM_UNVERIFIED_NOTICE)
    expect(fake.debugLogs.join('\n')).toContain('could not write its claim')
    expect(fake.operations()).not.toContain('create')
    expect((await $.prompt.submit(prompt('Claude still works'))).drop).toBeUndefined()

    await fake.advanceUntil(() => !store.has('appended:old'), DELETE_GAP_MS)
    expect(await fake.share($)).not.toBe(CLAIM_UNVERIFIED_NOTICE)
    expect(fake.server.thread).toBe(fake.threadId)
    expect(claims()).toHaveLength(1)
    await $.session.end(sessionEnd(fake.session))
    expect(claims()).toEqual([])
    fake.expectClean()
  })

  test('a new automatic session a full store has no room to claim starts recording once there is room', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'old', { captureFailure: 'disk full' })
    fake.storeFull = () => store.has('appended:old')
    await startAuto($, fake)
    expect(fake.operations()).not.toContain('create')
    expect(await drawBandText($)).toContain('Not syncing yet')

    await fake.advanceUntil(() => !store.has('appended:old'), DELETE_GAP_MS)
    await fake.advance(30_000)
    await fake.settle()
    expect(fake.server.thread).toBe(fake.threadId)
    expect(await drawBandText($)).not.toContain('Not syncing yet')
    fake.expectClean()
  })

  test('a paused session still moves keys out of a full store', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    await startAuto($, fake)
    await fake.share($)
    await $.command.run(typedDelta('pause'))
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))

    seedEnded(store, 'old', { captureFailure: 'disk full' })
    fake.storeFull = () => store.has('appended:old')
    await startAuto($, fake, 'resume')
    await fake.advanceUntil(() => !store.has('appended:old'), DELETE_GAP_MS)
    expect(fake.saved('old', 'binding')).toMatchObject({ session: 'old', captureFailure: 'disk full' })
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test('keys are moved although pruning failed', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'old', { captureFailure: 'disk full' })
    // Pruning reads every claim to drop those of processes that are gone, and this one cannot be read.
    store.set('owner:elsewhere:1-1', { pid: 1, startedAt: 1 })
    fake.holdStoreGet = (storeKey) => storeKey === 'owner:elsewhere:1-1' ? Promise.reject(new Error('store busy')) : undefined
    await $.session.start(sessionStart)
    await fake.advanceUntil(() => !store.has('appended:old'), DELETE_GAP_MS)
    expect(fake.debugLogs.join('\n')).toContain('could not clean up old recordings')
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test('a session Claude can no longer resume loses its folder and its outbox, unless it has records to deliver', async ($, on) => {
    const fake = fakeThreads(on)
    const day = 24 * 60 * 60 * 1000
    const sessionsRoot = `${CONFIG}/delta-plugin/sessions`
    const outbox = `${CONFIG}/delta-plugin/outbox`
    const seed = async (id: string, binding: Record<string, unknown>, records: number[]) => {
      const saved = { session: id, thread: 't', snapshot: true, next: 3, acknowledged: 2, endedAt: -31 * day, ...binding }
      fake.files.set(`${sessionsRoot}/${id}/binding`, stateText(saved))
      fake.files.set(`${sessionsRoot}/${id}/ledger-t-0`, 'item-a\tshown-a\n')
      for (const sequence of records) fake.files.set(`${outbox}/${binding.producer ?? id}/${sequence}-0.json`, '{}\n')
    }
    const left = (folder: string) => [...fake.files.keys()].filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1))
    // Every record below counts as delivered or as the session's own to lose.
    fake.server.next = 100

    await seed('expired', { children: ['agent-1'] }, [2])
    fake.files.set(`${sessionsRoot}/expired/children/agent-1`, stateText({ session: 'expired', agentId: 'agent-1', next: 2, acknowledged: 1 }))
    fake.files.set(`${sessionsRoot}/expired/rows-0`, 'row-1\titem-a\n')
    fake.files.set(`${outbox}/expired-agent-1/1-0.json`, '{}\n')
    await seed('undelivered', { acknowledged: 1 }, [1, 2])
    await seed('child-undelivered', { children: ['agent-1'] }, [])
    fake.files.set(`${sessionsRoot}/child-undelivered/children/agent-1`, stateText({ session: 'child-undelivered', agentId: 'agent-1', next: 3, acknowledged: 1 }))
    fake.files.set(`${outbox}/child-undelivered-agent-1/1-0.json`, '{}\n')
    fake.files.set(`${outbox}/child-undelivered-agent-1/2-0.json`, '{}\n')
    await seed('ended-days-ago', { endedAt: -2 * day }, [1, 2])
    await seed('ended-today', { endedAt: -day / 2 }, [1, 2])
    await seed('unmarked', { endedAt: undefined }, [1, 2])
    // Killed long ago: no end mark, and nothing in its folder written since.
    await seed('unmarked-long-ago', { endedAt: undefined }, [2])
    for (const name of ['binding', 'ledger-t-0']) fake.modified.set(`${sessionsRoot}/unmarked-long-ago/${name}`, -31 * day)
    // Claude still has these transcripts, one where the binding says and one moved to another project.
    await seed('transcript-kept', { transcript: '/elsewhere/transcript-kept.jsonl' }, [2])
    fake.files.set('/elsewhere/transcript-kept.jsonl', '{}\n')
    await seed('transcript-moved', { transcript: '/gone/transcript-moved.jsonl' }, [2])
    fake.files.set(`${CONFIG}/projects/another-project/transcript-moved.jsonl`, '{}\n')
    // The conversation moved on with records still to deliver, which its continuation now holds.
    await seed('continued', { continuedIn: 'heir', acknowledged: 1 }, [])
    await seed('heir', { producer: 'continued', acknowledged: 1, endedAt: -2 * day }, [1, 2])
    // Its subagent's binding can't be read, and only that binding could deliver the subagent's record.
    await seed('torn-child', { children: ['agent-1'] }, [])
    fake.files.set(`${sessionsRoot}/torn-child/children/agent-1`, 'cut sho')
    fake.files.set(`${outbox}/torn-child-agent-1/1-0.json`, '{}\n')
    // Marked as continued, but the session it continued in never saved a binding for the records.
    await seed('unadopted', { continuedIn: 'never-saved', acknowledged: 1 }, [2])
    // Its own binding can't be read, with a record staged.
    fake.files.set(`${sessionsRoot}/torn/binding`, 'cut sho')
    fake.modified.set(`${sessionsRoot}/torn/binding`, -31 * day)
    fake.files.set(`${outbox}/torn/1-0.json`, '{}\n')
    // Open in another Claude process, whatever its binding says.
    await seed('claimed', {}, [2])
    fake.processes.push({ pid: 7, started: 'Mon Jan  1 00:00:00 2024' })
    fake.store.set(claimKey('claimed', fake.processes[1]!), fake.processes[1]!)
    // Opened in another Claude process once this pass had listed the claims.
    await seed('claimed-late', {}, [2])
    fake.afterStoreSet = (storeKey) => {
      if (storeKey.includes(':upkeep')) fake.store.set(claimKey('claimed-late', fake.processes[1]!), fake.processes[1]!)
    }
    // Stopped recording, which leaves a binding file that holds nothing.
    for (const [id, written] of [['cleared', -31 * day], ['cleared-lately', -day]] as const) {
      fake.files.set(`${sessionsRoot}/${id}/binding`, stateText(null))
      fake.modified.set(`${sessionsRoot}/${id}/binding`, written)
    }

    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settleUntil(() => !fake.files.has(`${sessionsRoot}/cleared/binding`))
    await fake.settle()

    for (const gone of [
      `${sessionsRoot}/expired`, `${outbox}/expired`, `${outbox}/expired-agent-1`, `${sessionsRoot}/continued`, `${sessionsRoot}/cleared`,
      `${sessionsRoot}/unmarked-long-ago`, `${outbox}/unmarked-long-ago`,
    ]) {
      expect(left(gone)).toEqual([])
    }
    // Records Delta acknowledged go a day after the end; those it has not stay, and keep the session.
    expect(left(`${outbox}/undelivered`)).toEqual(['2-0.json'])
    expect(left(`${outbox}/child-undelivered-agent-1`)).toEqual(['2-0.json'])
    expect(left(`${outbox}/ended-days-ago`)).toEqual([])
    expect(left(`${outbox}/continued`)).toEqual(['2-0.json'])
    expect(left(`${outbox}/torn-child-agent-1`)).toEqual(['1-0.json'])
    expect(left(`${outbox}/unadopted`)).toEqual(['2-0.json'])
    expect(left(`${sessionsRoot}/torn`)).toEqual(['binding'])
    for (const kept of ['ended-today', 'unmarked', 'claimed']) expect(left(`${outbox}/${kept}`)).not.toEqual([])
    for (const kept of [
      'undelivered', 'child-undelivered', 'ended-days-ago', 'ended-today', 'unmarked', 'heir', 'claimed', 'claimed-late', 'cleared-lately',
      'transcript-kept', 'transcript-moved', 'torn-child', 'unadopted',
    ]) {
      expect(left(`${sessionsRoot}/${kept}`)).toContain('binding')
    }
    fake.expectClean()
  })

  test("sessions are kept for as long as Claude keeps transcripts, and while where it keeps them can't be told", async ($, on) => {
    const fake = fakeThreads(on)
    const day = 24 * 60 * 60 * 1000
    const folder = (id: string) => `${CONFIG}/delta-plugin/sessions/${id}`
    const seed = async (id: string, endedAt: number) => {
      fake.files.set(`${folder(id)}/binding`, stateText({ session: id, thread: 't', snapshot: true, next: 1, acknowledged: 0, endedAt }))
    }
    await seed('within', -60 * day)
    await seed('past', -91 * day)
    fake.cleanupPeriodDays = 90

    const restart = async () => {
      await $.session.end(sessionEnd(fake.session))
      await $.session.start(sessionStart)
      await fake.settle()
      await fake.advance(0)
      await fake.settle()
    }
    // Where Claude Code says the transcript is; an earlier version does not say, and the path is worked out.
    if (fake.saysTranscriptPath) {
      // Not a path this plugin knows how to find other transcripts beside.
      fake.transcriptPath = `/transcripts/${fake.session}.jsonl`
      await restart()
      expect(fake.files.has(`${folder('past')}/binding`)).toBe(true)
      fake.transcriptPath = `${CONFIG}/projects/project/another-name.jsonl`
      await restart()
      expect(fake.files.has(`${folder('past')}/binding`)).toBe(true)
      fake.transcriptPath = undefined
    }
    fake.unlistable.add(`${CONFIG}/projects`)
    await restart()
    expect(fake.files.has(`${folder('past')}/binding`)).toBe(true)

    fake.unlistable.clear()
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settleUntil(() => !fake.files.has(`${folder('past')}/binding`))
    expect(fake.files.has(`${folder('within')}/binding`)).toBe(true)
    fake.expectClean()
  })

  test('a session resumed in another process during pruning keeps its binding', async ($, on) => {
    const fake = fakeThreads(on)
    const store = fake.store as Map<string, unknown>
    seedEnded(store, 'resumed')
    seedEnded(store, 'later')
    // Pruning is still reading another session when a second Claude process resumes this one, which
    // drops its end marker and queues a record; nothing read before that may delete it afterwards.
    let release!: () => void
    const paused = new Promise<void>((resolve) => { release = resolve })
    let held = false
    fake.holdStoreGet = (storeKey) => storeKey === 'session:later' && !held ? (held = true, paused) : undefined
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(held).toBe(true)
    store.set('session:resumed', { session: 'resumed', snapshot: true, next: 2, pending: [{ sequence: 1, files: [], digest: 'x' }] })
    release()
    await fake.settle()
    expect(store.get('session:resumed')).toMatchObject({ pending: [{ sequence: 1 }] })
    fake.expectClean()
  })
})

describe('setup dialogs and notices', () => {
  test('/delta setup writes the policy after its questions are answered', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      // Choose the team and the private option as the person would, by their offered labels.
      const offered = question.questions[0].options.map((option: { label: string }) => option.label)
      const answer = offered.find((label: string) => label === 'Zed' || label.startsWith('Private sync'))
      return { result: { answers: { [text]: answer } } }
    }
    await $.session.start(sessionStart)
    const { text } = await $.command.run({ ...typedDelta('setup') } as never)
    expect(JSON.parse(fake.files.get(POLICY)!)).toEqual({ threads: { mode: 'private', organization: 'org-1' } })
    // The answer names what was saved.
    expect(text).toContain('Saved Private sync with Zed to .delta/settings.json')
    fake.expectClean()
  })

  test('/delta setup before the plugin has seen the session start still runs its questions', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      const offered = question.questions[0].options.map((option: { label: string }) => option.label)
      const answer = offered.find((label: string) => label === 'Zed' || label.startsWith('Private sync'))
      return { result: { answers: { [text]: answer } } }
    }
    // A hot reload installs the plugin without replaying session.start, and no prompt has activated it yet.
    const { text } = await $.command.run({ ...typedDelta('setup') } as never)
    expect(text).not.toContain('changed during setup')
    expect(JSON.parse(fake.files.get(POLICY)!)).toEqual({ threads: { mode: 'private', organization: 'org-1' } })
    expect(text).toContain('Saved Private sync with Zed to .delta/settings.json')
    fake.expectClean()
  })

  test('/delta setup offers to create an organization when the account has none, and syncs to it', async ($, on) => {
    const fake = fakeThreads(on)
    fake.organizations = []
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      const offered: string[] = question.questions[0].options.map((option: { label: string }) => option.label)
      const answer = text.startsWith('Create a team to more easily share') ? 'Acme'
        : text.startsWith('Who should join') ? 'Invite later'
        : offered.find((label) => label.startsWith('Private sync'))
      return { result: { answers: { [text]: answer } } }
    }
    await $.session.start(sessionStart)
    await $.command.run({ ...typedDelta('setup') } as never)
    expect(fake.commands.filter((argv) => argv.includes('create'))).toEqual([[expect.any(String), '--json', 'org', 'create', '--', 'Acme']])
    expect(JSON.parse(fake.files.get(POLICY)!)).toEqual({ threads: { mode: 'private', organization: 'org-created' } })
    fake.expectClean()
  })

  test('/delta share in a repository without a Git remote says so before asking or uploading anything', async ($, on) => {
    const fake = fakeThreads(on)
    fake.gitRemotes = []
    await $.session.start(sessionStart)
    const outcome = await fake.share($)
    expect(outcome).toBe("Delta didn't share this session: This repository has no Git remote, and Delta needs one to sync it. Add a remote and push to it, then run /delta-share again.")
    expect(fake.questions.filter((question) => question.questions[0].header === 'Delta share')).toEqual([])
    expect(fake.cliSetups).toEqual([])
    expect(fake.server.thread).toBeUndefined()
    fake.expectClean()
  })

  test('bare /delta opens a menu that runs the chosen action', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      const offered: string[] = question.questions[0].options.map((option: { label: string }) => option.label)
      const answer = text === 'What would you like to do with Delta?' ? 'Set up this repository'
        : offered.find((label) => label === 'Zed' || label.startsWith('Manual'))
      return { result: { answers: { [text]: answer } } }
    }
    // A resumed session, so the setup offer a newly loaded plugin makes stays out of the way.
    await startAuto($, fake, 'resume')
    const { text } = await $.command.run({ ...typedDelta('') } as never)
    expect(text).toContain('Saved Manual with Zed')
    fake.expectClean()
  })

  test('syncing this session from /delta setup after Private sync uploads it privately, never to the team', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      const offered: string[] = question.questions[0].options.map((option: { label: string }) => option.label)
      return { result: { answers: { [text]: offered.find((label) => label === 'Zed' || label.startsWith('Private sync') || label === 'Sync it') } } }
    }
    await $.session.start(sessionStart)
    const { text } = await $.command.run({ ...typedDelta('setup') } as never)
    expect(text).toContain('Syncing this session now.')
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.server.upload).toMatchObject({ visibility: 'private' })
    expect(fake.operations()).not.toContain('share')
    expect(fake.server.shared).toBe(false)
    fake.expectClean()
  })

  test('/delta share in a Manual repository shares to its saved team, not the selected organization', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('manual', 'org-2'))
    fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }, { id: 'org-2', name: 'Acme', current: false }]
    await $.session.start(sessionStart)
    await fake.share($)
    expect(fake.commands.find((argv) => argv.includes('create'))).toEqual(expect.arrayContaining(['--organization', 'org-2', '--visibility', 'private']))
    expect(fake.server.shared).toBe(true)
    await drawBandText($)
    await fake.settle()
    expect(await drawBandText($)).toContain('Shared with Acme')
    fake.expectClean()
  })

  test('/delta share asks who should see the session: "just me" syncs it privately without publishing', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('manual', 'org-2'))
    fake.organizations = [{ id: 'org-1', name: 'Zed', current: true }, { id: 'org-2', name: 'Acme', current: false }]
    fake.answerQuestion = (question: any) =>
      ({ result: { answers: { [question.questions[0].question]: 'Just me (sync privately)' } } })
    await $.session.start(sessionStart)
    await runShare($, fake, 'share')
    expect(fake.commands.find((argv) => argv.includes('create'))).toEqual(expect.arrayContaining(['--organization', 'org-2', '--visibility', 'private']))
    expect(fake.server.upload).toEqual({ organization: 'org-2', visibility: 'private' })
    expect(fake.operations()).not.toContain('share')
    // Delta's background uploader now owns the session, as it does for Private sync.
    expect(binding(fake)).toMatchObject({ thread: fake.threadId, autoUpload: { mode: 'private', organization: 'org-2' } })
    expect(fake.live()?.ready).toBe(true)
    fake.expectClean()
  })

  test('/delta share with addresses invites them without publishing', async ($, on) => {
    const fake = fakeThreads(on)
    fake.inviteFailures = { 'bo@example.com': 'already a member' }
    await $.session.start(sessionStart)
    await runShare($, fake, 'share ada@example.com, bo@example.com')
    expect(fake.server.invited).toEqual(['ada@example.com', 'bo@example.com'])
    expect(fake.operations()).not.toContain('share')
    expect(fake.logs.join('\n')).toContain(`Invited ada@example.com to this session. Couldn't invite bo@example.com (already a member). Link: https://delta.dev/join/${fake.shareId}`)
    expect(binding(fake)).toMatchObject({ url: `https://delta.dev/join/${fake.shareId}` })
    // Keeping the audience of a thread whose audience Delta never reported, as after an interrupted
    // invitation, reconnects it without publishing it to the team.
    fake.setBinding(fake.session, { ...binding(fake), visibility: undefined })
    fake.answerQuestion = (question: any) =>
      ({ result: { answers: { [question.questions[0].question]: 'Keep current sharing' } } })
    await runShare($, fake, 'share')
    expect(fake.operations()).not.toContain('share')
    fake.expectClean()
  })

  test('a failed joined-checkout lookup stops an explicit share before exporting history', async ($, on) => {
    const fake = fakeThreads(on, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })
    fake.files.set(POLICY, policy('manual', 'org-1'))
    fake.answerQuestion = (question: any) =>
      ({ result: { answers: { [question.questions[0].question]: 'Just me (sync privately)' } } })
    await startAuto($, fake)
    // The share's claim is checked with one listing; the lookup of joined checkouts is the next.
    let listings = 0
    Object.defineProperty(fake, 'storeKeysError', { get: () => listings++ ? 'permission denied reading the store' : undefined })
    await runShare($, fake, 'share')

    expect(fake.logs.join('\n')).toContain('permission denied reading the store')
    expect(fake.exports).toBe(0)
    expect(fake.operations()).not.toContain('create')
    fake.expectClean()
  })

  test('dismissing the share question shares nothing', async ($, on) => {
    const fake = fakeThreads(on, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })
    fake.answerQuestion = () => ({ deny: 'dismissed' })
    await $.session.start(sessionStart)
    await runShare($, fake, 'share')
    expect(fake.exports).toBe(0)
    expect(fake.server.thread).toBeUndefined()
    // The band drops the share's progress rather than reporting a failure.
    expect(await drawBandText($)).not.toContain('Preparing to share')
    expect(fake.logs.join('\n')).not.toContain('Delta sharing failed')
    fake.expectClean()
  })

  test('accepting the startup offer signs in before saving setup', async ($, on) => {
    const fake = fakeThreads(on)
    fake.authReplies = [
      { status: 'signed_out' },
      { status: 'pending', login_id: 'attempt', url: 'https://example.com/login', expires_at: '2099-01-01T00:15:00Z' },
      { status: 'signed_in', account: { account_id: 'user' } },
    ]
    fake.answerQuestion = (question: any) => {
      const text = question.questions[0].question
      const offered = question.questions[0].options.map((option: { label: string }) => option.label)
      const answer = text === ONBOARDING_QUESTION ? 'Set up now'
        : text.startsWith('Delta needs you to sign in') ? 'Sign in'
        : offered.find((label: string) => label === 'Zed' || label.startsWith('Manual'))
      return { result: { answers: { [text]: answer } } }
    }
    await startAuto($, fake)
    expect(fake.authCalls.map((argv) => argv[3])).toEqual(['status', 'login', 'wait'])
    expect(JSON.parse(fake.files.get(POLICY)!)).toEqual({ threads: { mode: 'manual', organization: 'org-1' } })
  })

  test('the onboarding offer is shown once per repository, then never again', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => ({
      result: { answers: { [question.questions[0].question]: 'Not now' } },
    })
    const startup = async () => {
      fake.turns = 0
      await $.session.start(sessionStart)
      await fake.settle()
      await fake.advance(0)
      await fake.settle()
    }
    await startup()
    expect(fake.questions).toHaveLength(1)
    // A second session in the same repository sees the recorded marker and is not offered again.
    await $.session.end(sessionEnd(fake.session))
    await startup()
    expect(fake.questions).toHaveLength(1)
    expect(fake.authCalls).toEqual([])
    fake.expectClean()
  })

  test('a plugin installed into a running session offers setup there, and declining names /delta-setup', async ($, on) => {
    const fake = fakeThreads(on)
    fake.answerQuestion = (question: any) => ({
      result: { answers: { [question.questions[0].question]: 'Not now' } },
    })
    // A plugin enabled in a running session starts in one that already has prompts.
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.questions.map((question) => question.questions[0].question)).toEqual([ONBOARDING_QUESTION])
    expect(fake.logs).toContain(ONBOARDING_DECLINED)
    fake.expectClean()
  })

  test('a plugin installed into a running session never starts recording it automatically', async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('private', 'org-1'))
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect(fake.operations()).not.toContain('create')
    expect(fake.questions).toEqual([])
    fake.expectClean()
  })
})
