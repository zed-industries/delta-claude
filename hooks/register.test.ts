import type { UiCopyResult } from 'claude-code'
import { describe, expect, test as kitTest, tier } from 'claude-code/testing'
import { cliFixture } from './testing/cli-fixtures'
import { claimKey } from './core/claims'
import { claudeVersionWarning } from './core/compatibility'
import { transcriptCandidate } from './core/transcript'
import { LOST_STATE_NOTICE, TITLE_POLL_DELAYS_MS } from './setup/activation'
import { DELETE_GAP_MS } from './setup/store-migration'
import { OUTBOX_CLEANUP_BATCH } from './recording/delivery'
import { TITLE_WINDOW_BYTES } from './recording/title'
import { TAIL_BYTES } from './sharing/transcript-rows'
import { addRows, itemFingerprint, type PendingRow, RemoteView } from './watch/conversation'
import { MemoryLedger } from './testing/memory-ledger'
import {
  abovePrompt, ADA, bash, CHECKOUT, commandOutput, CONFIG, drawBandText, drawReady, expectNoSetupCommands,
  expectOfferedItems, expectStagedRecords, fakeThreads, LIVE, localCommandCaveat, PENDING, policy, POLICY, prompt,
  remoteComment, remoteItem, seedPending, sessionEnd, sessionStart, shareCommand, testsWithHeldClockWait,
  turnComplete, turnStart, typedDelta, userMessage, userText,
} from './testing/fake-thread-commands'
import { personColor, personKey } from './band/status'
import { ACTIVATION_WAIT_MS, CHECK_INTERVAL_MS, REMINDER_INTERVAL_MS } from './plugin-update/catalog'

tier('user')

/** Keeps a clock wait held, so stepping the mock clock does not wait out a settle budget. */
const test = testsWithHeldClockWait(kitTest)

describe('startup and commands', () => {
  test('an unsupported host warns in the transcript without preventing startup or commands', async ($, on) => {
    const fake = fakeThreads(on)
    fake.claudeVersion = '2.1.287'
    await $.session.start(sessionStart)
    expect(fake.logs).toContain(claudeVersionWarning('2.1.287'))
    expect((await $.command.run(typedDelta('help'))).text).toContain('Usage: /delta')
    await $.session.end(sessionEnd(fake.session))
  })

  test('each menu command runs its /delta form, and both forms keep working', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.surfaces = []
    await $.session.start(sessionStart)
    const run = (command: string, args: string) => $.command.run({ ...shareCommand, command, args } as never)
    expect(await run('delta-org', 'current')).toEqual(await run('delta', 'org current'))
    expect(await run('delta-setup', '')).toEqual(await run('delta', 'setup'))
    // Headless, a menu command missing its argument explains that command's own format.
    expect((await run('delta-join', '')).text).toContain('Usage: /delta-join <link>')
    expect((await run('delta-org', '')).text).toContain('Usage: /delta-org list (your Delta organizations)')
    fake.surfaces = ['terminal']
    for (const [command, args] of [['delta-share', ''], ['delta', 'share']]) {
      const link = fake.waitForShareLink()
      expect(await run(command!, args!)).toEqual({})
      await fake.advance(0)
      expect(await link).toBe(`https://delta.dev/join/${fake.shareId}`)
    }
    const records = fake.records()
    for (const [command, args] of [['delta-unshare', ''], ['delta', 'unshare']]) {
      expect((await run(command!, args!)).text).toContain('This thread is private')
      expect(fake.server.shared).toBe(false)
      expect(fake.server.registered).toBe(true)
      expect(fake.binding()).toMatchObject({ visibility: 'private' })
    }
    expect(fake.records()).toEqual(records)
    expect(fake.commandRuns).toEqual([])
    // Only the commands that change sharing tell Delta which form ran them.
    expect(fake.cliIntegrations.filter((call) => call.commandForm)).toEqual([
      { operation: 'share', integration: 'claude_code', commandForm: 'dedicated_command' },
      { operation: 'share', integration: 'claude_code', commandForm: 'delta_subcommand' },
      { operation: 'unshare', integration: 'claude_code', commandForm: 'dedicated_command' },
      { operation: 'unshare', integration: 'claude_code', commandForm: 'delta_subcommand' },
    ])
    fake.expectClean()
    await $.session.end(sessionEnd(fake.session))
  })
})

describe('plugin updates', () => {
  test('Desktop attachment triggers production discovery after startup saw no surface', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.surfaces = []
    await $.session.start({ ...sessionStart, isInteractive: false })
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toEqual([])
    fake.surfaces = ['desktop']
    await $.session.attach({ surface: 'desktop', clientId: 'desktop' })
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    expect(await (await $.ui.mount({ ...abovePrompt, surface: 'desktop', plugin: 'delta' }))
      .find({ key: 'plugin-update' })).toBeDefined()
    await $.session.attach({ surface: 'desktop', clientId: 'another-desktop' })
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
  })

  test('Desktop installation waits for host activation and offers restart guidance when it does not happen', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.surfaces = ['desktop']
    await $.session.start(sessionStart)
    const result = await $.command.run(typedDelta('plugin-update'))
    expect(result.text).toContain('Desktop may apply it automatically when idle')
    await fake.advance(0)
    expect(fake.sessionCommands).toEqual([])
    await fake.advance(ACTIVATION_WAIT_MS)
    expect(fake.logs.join('\n')).toContain('Start a new Claude Code session')
    const ui = await $.ui.mount({ ...abovePrompt, surface: 'desktop', plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update', text: 'Details' })).toBeDefined()
    await ui.press({ key: 'plugin-update' })
    await fake.advance(0)
    expect(fake.sessionCommands).toEqual([])
    expect(fake.pluginUpdateCalls).toHaveLength(1)
    expect(fake.logs.join('\n')).not.toContain('Run /reload-plugins')
  })

  test('an ordinary reload refusal response is not reported as successful activation', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.reloadResponse = "/reload-plugins isn't available over a remote connection in this session."
    await $.session.start(sessionStart)
    await $.command.run(typedDelta('plugin-update'))
    await fake.advance(0)
    expect(fake.logs.join('\n')).not.toContain('not active in this session')
    await fake.advance(ACTIVATION_WAIT_MS)
    expect(fake.logs.join('\n')).toContain(fake.reloadResponse)
    expect(fake.logs.join('\n')).toContain('Start a new Claude Code session')
  })

  test('ending the old session cancels activation advice', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.surfaces = ['desktop']
    await $.session.start(sessionStart)
    await $.command.run(typedDelta('plugin-update'))
    await $.session.end(sessionEnd(fake.session))
    await fake.advance(ACTIVATION_WAIT_MS)
    expect(fake.logs.join('\n')).not.toContain('not active in this session')
  })

  test('an app installation hides the update row and prevents plugin installation or reload', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update' })).toBeDefined()
    let release!: () => void
    fake.holdUpdate = new Promise<void>((resolve) => { release = resolve })
    const updating = $.command.run(typedDelta('update'))
    await fake.settleUntil(() => fake.debugLogs.some((text) => text.includes('"percent":45')))
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('installation update is still running')
    expect(fake.pluginUpdateCalls).toEqual([])
    release()
    await updating
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('Requesting a plugin reload')
    await fake.advance(0)
    expect(fake.sessionCommands).toEqual([{ command: 'reload-plugins', args: '--force' }])
  })

  test('a plugin install and its queued reload prevent a concurrent app installation', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    let release!: () => void
    fake.holdPluginUpdate = new Promise<void>((resolve) => { release = resolve })
    const updating = $.command.run(typedDelta('plugin-update'))
    await fake.settleUntil(() => fake.pluginUpdateCalls.length === 1)
    expect((await $.command.run(typedDelta('update'))).text).toContain('activation is in progress')
    release()
    await updating
    expect((await $.command.run(typedDelta('update'))).text).toContain('activation is in progress')
    await fake.advance(0)
    expect(fake.installUpdates.filter((entry) => !entry.argv.includes('--check'))).toEqual([])
  })

  test('a missing standalone Claude CLI has actionable advice and leaves background discovery quiet', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.claudeMissing = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginUpdateDebug.join('\n')).toContain('terminal CLI')
    expect(fake.logs.join('\n')).not.toContain('terminal CLI')
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('make claude available on PATH')
    expect(fake.pluginUpdateCalls).toEqual([])
  })

  test('a failed check preserves a known release and an existing notice', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    fake.pluginHttpStatus = 503
    await fake.advance(CHECK_INTERVAL_MS)
    expect((fake.store.get('plugin-update:check') as any).version).toBe('0.1.2')
    expect(await ui.find({ key: 'plugin-update' })).toBeDefined()
  })

  test('the status band fits an update notice and its buttons in the second row', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.files.set(POLICY, policy('manual'))
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta', props: { ...abovePrompt.props, maxRows: 2 } })
    const bar = await ui.find({ key: 'bar' })
    expect(bar?.text).toContain('Syncing')
    expect(bar?.children).toMatchObject([
      { type: 'Box', props: { key: 'band' } },
      { type: 'Box', props: { key: 'plugin-update-row', flexDirection: 'row', height: 1 } },
    ])
    expect((await ui.findAll({ type: 'Text', text: '0.1.2' }))
      .some((element) => element.props.bold === true)).toBe(true)
    expect(JSON.stringify(await ui.find({ key: 'plugin-update-row' }))).not.toMatch(/"color"|"dimColor"/)
    for (const [key, label] of [
      ['plugin-update', 'Update'], ['plugin-update-later', 'Later'], ['plugin-update-off', 'Mute'],
    ]) {
      const button = await ui.find({ key })
      expect(button?.type).toBe('Button')
      expect(button?.props.label).toBe(label)
      expect(button?.props.plain).toBeUndefined()
    }
    const desktop = await $.ui.mount({ ...abovePrompt, plugin: 'delta', surface: 'desktop' })
    expect(await desktop.find({ key: 'plugin-update-row' })).toBeDefined()
    expect(JSON.stringify(await desktop.drawn())).not.toContain('backgroundColor')
    fake.expectClean()
  })

  test('the first command after clear restarts update checks without classic.SessionStart', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    await $.session.end({ ...sessionEnd(fake.session), reason: 'clear' })
    await fake.advance(CHECK_INTERVAL_MS)
    fake.session = 'cleared-plugin-update-session'
    fake.pluginReleaseVersion = '0.1.3'
    await $.command.run(typedDelta('help'))
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(2)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ type: 'Text', text: '0.1.3' })).toBeDefined()
    fake.expectClean()
  })

  test('startup and hourly checks notify without installing, and reminders survive another session', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toEqual([
      'https://raw.githubusercontent.com/zed-industries/delta-claude/main/.claude-plugin/plugin.json',
    ])
    expect(fake.pluginUpdateCalls).toEqual([])
    expect(fake.logs.filter((line) => line.includes("Claude Code plugin 0.1.2 is available"))).toHaveLength(1)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update' })).toBeDefined()
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    await fake.advance(CHECK_INTERVAL_MS)
    expect(fake.pluginHttpCalls).toHaveLength(2)
    expect(fake.logs.filter((line) => line.includes("Claude Code plugin 0.1.2 is available"))).toHaveLength(1)
    await $.session.end(sessionEnd(fake.session))
    fake.session = 'another-session'
    const lists = fake.pluginListCalls
    await $.session.start(sessionStart)
    await fake.advance(0)
    // Within the hour, another session reuses the check: no request and no claude run.
    expect(fake.pluginHttpCalls).toHaveLength(2)
    expect(fake.pluginListCalls).toBe(lists)
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
    fake.expectClean()
  })

  test('the notice snoozes for a day, but a newer release gets its own notice', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    await ui.press({ key: 'plugin-update-later' })
    await fake.settle()
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
    await fake.advance(CHECK_INTERVAL_MS)
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
    fake.pluginReleaseVersion = '0.1.3'
    await fake.advance(CHECK_INTERVAL_MS)
    expect(await ui.find({ type: 'Text', text: '0.1.3' })).toBeDefined()
    await ui.press({ key: 'plugin-update-later' })
    await fake.advance(REMINDER_INTERVAL_MS)
    expect(await ui.find({ key: 'plugin-update' })).toBeDefined()
    expect(fake.pluginUpdateCalls).toEqual([])
  })

  test('notification opt-out persists and stops background requests, while manual check and re-enabling work', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    await ui.press({ key: 'plugin-update-off' })
    await fake.settle()
    expect(fake.store.get('plugin-update:notifications')).toBe(false)
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
    await fake.advance(CHECK_INTERVAL_MS)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    await $.session.end(sessionEnd(fake.session))
    fake.session = 'opted-out-session'
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    expect((await $.command.run(typedDelta('plugin-update check'))).text).toContain('0.1.2 is available')
    expect(fake.pluginHttpCalls).toHaveLength(2)
    expect(fake.pluginUpdateCalls).toEqual([])
    expect((await $.command.run(typedDelta('plugin-update notifications on'))).text).toContain('are on')
    await fake.advance(0)
    expect(fake.store.get('plugin-update:notifications')).toBe(true)
    expect(fake.pluginHttpCalls).toHaveLength(2)
  })

  for (const command of ['delta', 'delta-plugin-update'] as const)
    test(`${command} updates at the installed scope and reloads immediately without a question`, async ($, on) => {
      const fake = fakeThreads(on)
      fake.pluginInstalled = true
      fake.pluginScope = 'project'
      fake.store.set('plugin-update:notifications', false)
      await $.session.start(sessionStart)
      await fake.advance(0)
      const questions = fake.questions.length
      const result = await $.command.run({ ...typedDelta(command === 'delta' ? 'plugin-update' : ''), command })
      expect(result.text).toContain('Requesting a plugin reload now')
      await fake.advance(0)
      expect(fake.pluginMarketplaceRefreshes).toEqual([
        ['claude', 'plugin', 'marketplace', 'update', 'zed-industries', '--json'],
      ])
      expect(fake.pluginUpdateCalls).toEqual([{
        argv: ['claude', 'plugin', 'update', 'delta@zed-industries', '--scope', 'project', '--json'],
        cwd: CHECKOUT, timeoutMs: 120_000,
      }])
      expect(fake.sessionCommands).toEqual([{ command: 'reload-plugins', args: '--force' }])
      expect(fake.questions).toHaveLength(questions)
      expect(fake.pluginHttpCalls).toEqual([])
      fake.expectClean()
    })

  test('pressing Update installs and reloads through the command', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update', text: 'Update' })).toBeDefined()
    await ui.press({ key: 'plugin-update' })
    await fake.advance(0)
    expect(fake.pluginUpdateCalls).toHaveLength(1)
    expect(fake.sessionCommands).toEqual([{ command: 'reload-plugins', args: '--force' }])
    expect(await ui.find({ key: 'plugin-update' })).toBeUndefined()
  })

  test('a native download is offered as a reload, without network access or another installation', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.pluginInstalledVersion = '0.1.2'
    fake.pluginHttpStatus = 503
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update', text: 'Reload' })).toBeDefined()
    await ui.press({ key: 'plugin-update' })
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toEqual([])
    expect(fake.pluginUpdateCalls).toEqual([])
    expect(fake.sessionCommands).toEqual([{ command: 'reload-plugins', args: '--force' }])
  })

  test('a visible notice follows a native download and stays out of the way of a running turn or survey', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await ui.find({ key: 'plugin-update', text: 'Update' })).toBeDefined()
    fake.pluginInstalledVersion = '0.1.2'
    await fake.advance(CHECK_INTERVAL_MS)
    expect(await ui.find({ key: 'plugin-update', text: 'Reload' })).toBeDefined()
    for (const props of [{ isWorking: true }, { hasSurvey: true }, { maxRows: 1 }]) {
      const hidden = await $.ui.mount({ ...abovePrompt, plugin: 'delta', requestId: JSON.stringify(props),
        props: { ...abovePrompt.props, ...props } })
      expect(await hidden.find({ key: 'plugin-update' })).toBeUndefined()
    }
    const narrow = await $.ui.mount({ ...abovePrompt, plugin: 'delta', requestId: 'narrow',
      props: { ...abovePrompt.props, bodyColumns: 40 } })
    expect(await narrow.find({ key: 'plugin-update-off', text: 'Mute' })).toBeDefined()
    expect(fake.pluginHttpCalls).toHaveLength(1)
  })

  test('a failure explanation keeps its row before the optional update notice', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    await fake.advance(0)
    fake.gitRemotes = []
    await fake.share($)
    const ui = await $.ui.mount({ ...abovePrompt, plugin: 'delta', props: { ...abovePrompt.props, maxRows: 2 } })
    expect(await ui.find({ key: 'plugin-update-row' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Git remote/ })).toBeDefined()
    await ui.redraw({ ...abovePrompt.props, maxRows: 3 })
    expect(await ui.find({ type: 'Text', text: /Git remote/ })).toBeDefined()
    expect(await ui.find({ key: 'plugin-update-row' })).toBeDefined()
  })

  // catalog.test.ts covers each source and pin this updater skips; one stands for them here.
  for (const kind of ['headless', 'network disabled', 'development'] as const)
    test(`background checking leaves ${kind} sessions alone`, async ($, on) => {
      // Any nonempty value opts out, including one that reads as false.
      const fake = fakeThreads(on, { env: kind === 'network disabled'
        ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' } : {} })
      fake.pluginInstalled = true
      if (kind === 'development') fake.pluginInstallPath = '/plugins/cache/zed-industries/delta/0.1.1'
      if (kind === 'headless') fake.surfaces = []
      await $.session.start(sessionStart)
      await fake.advance(0)
      expect(fake.pluginHttpCalls).toEqual([])
      expect(fake.pluginUpdateCalls).toEqual([])
      if (kind === 'development')
        expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('left unchanged')
    })

  // catalog.test.ts covers a malformed or foreign manifest; a failed request stands for them here.
  test('failed discovery stays quiet and remains throttled', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.pluginHttpStatus = 503
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginUpdateDebug).toHaveLength(1)
    expect(fake.logs.some((text) => text.includes('plugin update check'))).toBe(false)
    expect((await $.prompt.submit(prompt('keep working'))).drop).toBeUndefined()
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    expect(fake.pluginUpdateCalls).toEqual([])
  })

  test('a slow check times out, cannot install or notify late, and never overlaps its own timer', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    let release!: () => void
    fake.holdPluginHttp = new Promise<void>((resolve) => { release = resolve })
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    expect((await $.prompt.submit(prompt('working'))).drop).toBeUndefined()
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    await fake.advance(10_000)
    expect(fake.pluginUpdateDebug.join('\n')).toContain('timed out')
    release()
    await fake.settle()
    expect(fake.logs.some((text) => text.includes('plugin 0.1.2'))).toBe(false)
    expect(fake.pluginUpdateCalls).toEqual([])
  })

  test('ending the session or opting out invalidates an in-flight notice', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    let release!: () => void
    fake.holdPluginHttp = new Promise<void>((resolve) => { release = resolve })
    await $.session.start(sessionStart)
    await fake.advance(0)
    await $.command.run(typedDelta('plugin-update notifications off'))
    await $.session.end(sessionEnd(fake.session))
    release()
    await fake.settle()
    await fake.advance(CHECK_INTERVAL_MS)
    expect(fake.pluginHttpCalls).toHaveLength(1)
    expect(fake.logs.some((text) => text.includes('plugin 0.1.2'))).toBe(false)
  })

  test('installation failure never reloads, and a surviving watchdog reports a thrown reload failure', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.pluginUpdateFailure = 'Marketplace blocked by enterprise policy.'
    await $.session.start(sessionStart)
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('blocked by enterprise policy')
    await fake.advance(0)
    expect(fake.sessionCommands).toEqual([])
    fake.pluginUpdateFailure = undefined
    fake.reloadFailure = 'session was stopped'
    await $.command.run(typedDelta('plugin-update'))
    await fake.advance(ACTIVATION_WAIT_MS)
    expect(fake.logs.join('\n')).toContain('Start a new Claude Code session')
    expect(fake.logs.join('\n')).toContain('Reload response:')
  })

  test('an unsuccessful marketplace refresh never installs a stale cached release', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    fake.pluginMarketplaceFailure = 'Cannot fetch the marketplace.'
    await $.session.start(sessionStart)
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('Cannot fetch')
    await fake.advance(0)
    expect(fake.pluginUpdateCalls).toEqual([])
    expect(fake.sessionCommands).toEqual([])
  })

  test('concurrent explicit requests install once, and a directory transition suppresses the old reload', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginInstalled = true
    await $.session.start(sessionStart)
    let release!: () => void
    fake.holdPluginUpdate = new Promise<void>((resolve) => { release = resolve })
    const updating = $.command.run(typedDelta('plugin-update'))
    await fake.settleUntil(() => fake.pluginUpdateCalls.length === 1)
    expect((await $.command.run(typedDelta('plugin-update'))).text).toContain('already in progress')
    fake.cwd = '/another-repo'
    release()
    await updating
    await fake.advance(0)
    expect(fake.pluginUpdateCalls).toHaveLength(1)
    expect(fake.sessionCommands).toEqual([])
  })
})

describe('sharing', () => {
  test('unshare refuses an unbound session, reports CLI failure, and keeps a private thread private on reconnect', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    expect((await $.command.run(typedDelta('unshare'))).text).toContain('no Delta thread yet')
    expect(fake.operations()).not.toContain('unshare')
    await fake.share($)
    fake.commandFault = { operation: 'unshare', code: 'remote_refused', message: 'only the owner can change visibility' }
    expect((await $.command.run(typedDelta('unshare'))).text).toContain('remote_refused')
    expect(fake.server.shared).toBe(true)
    expect(fake.binding()).toMatchObject({ visibility: 'organization' })
    fake.commandFault = undefined
    fake.failStoreSet = true
    expect((await $.command.run(typedDelta('unshare'))).text).toContain('thread is private on Delta, but its local sharing status could not be saved')
    expect(fake.server.shared).toBe(false)
    expect(fake.binding()).toMatchObject({ visibility: 'organization' })
    fake.failStoreSet = false
    expect((await $.command.run(typedDelta('unshare'))).text).toContain('This thread is private')
    await $.prompt.submit(prompt('working'))
    await $.turn.start(turnStart('busy', 'working'))
    await fake.settle()
    const band = await $.ui.mount({ ...abovePrompt, plugin: 'delta' })
    expect(await band.find({ type: 'Button', text: 'Share after this turn' })).toBeDefined()
    await band.press({ key: 'share' })
    await fake.settle()
    expect((await $.command.run(typedDelta('unshare'))).text).toContain('This thread is private')
    await $.turn.complete(turnComplete('busy'))
    await fake.settle()
    await fake.advance(0)
    expect(fake.server.shared).toBe(false)
    fake.answerQuestion = (question: any) =>
      ({ result: { answers: { [question.questions[0].question]: 'Keep current sharing' } } })
    const before = fake.operations().length
    await $.command.run(shareCommand)
    await fake.advance(0)
    expect(fake.operations().slice(before)).not.toContain('share')
    expect(fake.server.shared).toBe(false)
    expect(fake.binding()).toMatchObject({ visibility: 'private' })
    fake.expectClean()
  })

  test('a session outside Git shares its conversation alone, /delta-attach adds checkouts, and a resume mounts them again', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.binding()).toMatchObject({ neutralDirectory: '/projects', snapshot: true })
    expect((fake.binding() as any).checkout).toBeUndefined()
    expect(fake.operations()).not.toContain('attach')
    expect(fake.records()).toMatchObject([{ sequence: 1, update: { content: [{ text: 'initial' }] } }])
    expect((await $.prompt.submit(prompt('still working'))).drop).toBeUndefined()

    fake.checkoutRoot = '/projects/backend'
    expect((await $.command.run(typedDelta('add backend'))).text).toContain('Usage: /delta share')
    expect((await $.command.run(typedDelta('attach'))).text).toContain('Usage: /delta-attach <path>')
    expect((await $.command.run({ ...typedDelta('backend'), command: 'delta-attach' })).text)
      .toBe('Added /projects/backend to this Delta thread.')
    expect((fake.binding() as any).additionalCheckouts).toEqual([{ directory: '/projects/backend', reference: expect.any(String) }])
    expect(fake.activeCheckouts.has('/projects/backend')).toBe(true)
    expect((await $.command.run(typedDelta('attach /projects/backend'))).text)
      .toBe("Delta already syncs /projects/backend in this session's thread.")
    expect(fake.operations().filter((operation) => operation === 'attach')).toHaveLength(1)

    await $.session.end(sessionEnd(fake.session))
    expect(fake.activeCheckouts.has('/projects/backend')).toBe(false)
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.settleUntil(() => fake.activeCheckouts.has('/projects/backend'))
    expect((await $.prompt.submit(prompt('after resume'))).drop).toBeUndefined()
    expect(fake.operations().filter((operation) => operation === 'attach')).toHaveLength(1)

    expect((await $.command.run(typedDelta('remove backend'))).text).toContain('Usage: /delta share')
    expect((await $.command.run(typedDelta('detach'))).text).toContain('Added checkouts:\n/projects/backend')
    expect((await $.command.run(typedDelta('detach /elsewhere'))).text)
      .toBe("/elsewhere isn't a checkout added to this session's Delta thread.")
    // A removal that fails leaves the checkout in the thread and syncing, for another /delta-detach to retry.
    fake.commandFault = { operation: 'worktree detach', message: 'detach unavailable' }
    expect((await $.command.run(typedDelta('detach backend'))).text)
      .toContain("Delta could not remove backend from this session's thread: ")
    expect(fake.activeCheckouts.has('/projects/backend')).toBe(true)
    expect((fake.binding() as any).additionalCheckouts).toHaveLength(1)
    fake.commandFault = undefined
    expect((await $.command.run({ ...typedDelta('backend/src'), command: 'delta-detach' })).text)
      .toBe('Removed /projects/backend from this Delta thread. Local files are unchanged.')
    expect(fake.activeCheckouts.has('/projects/backend')).toBe(false)
    expect(fake.operations()).toContain('detach')
    expect((fake.binding() as any).additionalCheckouts).toEqual([])
    await $.session.end(sessionEnd(fake.session))
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.settle()
    expect(fake.activeCheckouts.has('/projects/backend')).toBe(false)
    expect((await $.prompt.submit(prompt('after removing'))).drop).toBeUndefined()
    fake.expectClean()
  })

  for (const command of ['delta-attach', 'delta-share']) {
    test(`/${command} with a path attaches only after sharing is approved`, async ($, on) => {
      const fake = fakeThreads(on, { messages: [userText('initial')] })
      fake.cwd = '/projects'
      fake.outsideGit.add('/projects')
      fake.checkoutRoot = '/projects/backend'
      await $.session.start({ ...sessionStart, cwd: '/projects' })
      let answer = '[No preference]'
      fake.answerQuestion = (event) => {
        const question = event.questions?.[0] ?? event.input?.questions?.[0]
        if (question.question.includes('Who should see this session?')) {
          expect(question.question).toContain('Delta will sync this conversation and the Git checkout at /projects/backend')
          return { result: { answers: { [question.question]: answer } } }
        }
      }
      const invocation = { ...typedDelta('backend'), command }
      expect(await $.command.run(invocation)).toEqual({})
      await fake.advance(0)
      expect(fake.server.thread).toBeUndefined()
      expect(fake.operations()).not.toContain('attach')

      answer = 'Share with Zed'
      expect(await $.command.run(invocation)).toEqual({})
      await fake.advance(0)
      await fake.settleUntil(() => fake.logs.includes('Added /projects/backend to this Delta thread.'))
      expect(fake.operations().indexOf('attach')).toBeGreaterThan(fake.operations().indexOf('share'))
      expect(fake.activeCheckouts.has('/projects/backend')).toBe(true)
      fake.expectClean()
    })
  }

  test('/delta-detach finds an attached checkout by name after Claude changes directories', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.share($)
    for (const root of ['/projects/ex-terminal', '/projects/delta', '/projects/other/delta']) {
      fake.checkoutRoot = root
      expect((await $.command.run(typedDelta(`attach ${root}`))).text).toBe(`Added ${root} to this Delta thread.`)
    }
    fake.cwd = '/projects/ex-terminal'
    expect((await $.command.run(typedDelta('detach delta'))).text)
      .toContain('/projects/delta\n/projects/other/delta')
    expect(fake.operations()).not.toContain('detach')
    expect((await $.command.run(typedDelta('detach /projects/other/delta'))).text)
      .toBe('Removed /projects/other/delta from this Delta thread. Local files are unchanged.')
    expect((await $.command.run(typedDelta('detach delta'))).text)
      .toBe('Removed /projects/delta from this Delta thread. Local files are unchanged.')
    expect(fake.activeCheckouts.has('/projects/ex-terminal')).toBe(true)
    fake.expectClean()
  })

  test("/delta-detach keeps a session's own checkout", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    expect((await $.command.run(typedDelta('detach .'))).text).toContain("isn't syncing this session")
    await fake.share($)
    expect((await $.command.run(typedDelta(`detach ${CHECKOUT}`))).text)
      .toBe(`${CHECKOUT} is a checkout this session works in, so Delta keeps syncing it while the session syncs.`)
    // A sibling named through `..` lies outside the session's checkout.
    expect((await $.command.run(typedDelta('detach ../other'))).text)
      .toBe("/other isn't a checkout added to this session's Delta thread.")
    expect(fake.activeCheckouts.has(CHECKOUT)).toBe(true)
    expect(fake.operations()).not.toContain('detach')
    // A checkout added from within the session's own is the one a path inside it names.
    fake.checkoutRoot = `${CHECKOUT}/vendor/lib`
    expect((await $.command.run(typedDelta(`attach ${CHECKOUT}/vendor/lib`))).text)
      .toBe(`Added ${CHECKOUT}/vendor/lib to this Delta thread.`)
    expect((await $.command.run(typedDelta(`detach ${CHECKOUT}/vendor/lib/src`))).text)
      .toBe(`Removed ${CHECKOUT}/vendor/lib from this Delta thread. Local files are unchanged.`)
    expect(fake.activeCheckouts.has(CHECKOUT)).toBe(true)
    expect((await $.command.run(typedDelta(`detach ${CHECKOUT}/vendor`))).text)
      .toBe(`${CHECKOUT} is a checkout this session works in, so Delta keeps syncing it while the session syncs.`)
    fake.expectClean()
  })

  test('/delta-detach removes the innermost added checkout, and a resume restoring checkouts never mounts one removed meanwhile', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.share($)
    for (const root of ['/projects/outer', '/projects/outer/inner', '/projects/other']) {
      fake.checkoutRoot = root
      expect((await $.command.run(typedDelta(`attach ${root}`))).text)
        .toBe(`Added ${root} to this Delta thread.`)
    }
    expect((await $.command.run(typedDelta('detach outer/inner/src'))).text)
      .toBe('Removed /projects/outer/inner from this Delta thread. Local files are unchanged.')
    expect(fake.activeCheckouts.has('/projects/outer')).toBe(true)
    expect((fake.binding() as any).additionalCheckouts.map((tree: any) => tree.directory)).toEqual(['/projects/outer', '/projects/other'])

    await $.session.end(sessionEnd(fake.session))
    let release!: () => void
    fake.holdCheckoutMount = new Promise((resolve) => { release = resolve })
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.settle()
    // Restoring the first checkout waits on its mount while /delta-detach asks for the second.
    const removing = $.command.run(typedDelta('detach other'))
    await fake.settle()
    fake.holdCheckoutMount = undefined
    release()
    expect((await removing).text)
      .toBe('Removed /projects/other from this Delta thread. Local files are unchanged.')
    await fake.settleUntil(() => fake.activeCheckouts.has('/projects/outer'))
    await fake.settle()
    expect(fake.activeCheckouts.has('/projects/other')).toBe(false)
    expect((fake.binding() as any).additionalCheckouts.map((tree: any) => tree.directory)).toEqual(['/projects/outer'])
    fake.expectClean()
  })

  test('a checkout appearing while the person chooses who sees a share stops it', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    // Asked to share the conversation alone, the person answers after `git init` made it a checkout.
    fake.answerQuestion = (question: any) => {
      const asked = question.questions?.[0] ?? question.input?.questions?.[0]
      if (asked.question.includes('Who should see this session?')) fake.outsideGit.delete('/projects')
      return undefined
    }
    expect(await fake.share($)).toBe("Delta didn't share this session: the Git checkout holding this directory changed while you were choosing; retry /delta-share.")
    expect(fake.server.thread).toBeUndefined()
    expect(fake.exports).toBe(0)
    expect(fake.operations()).not.toContain('attach')
    expect((fake.binding() as any)?.neutralDirectory).toBeUndefined()
    fake.expectClean()
  })

  test('Git failing inside a repository stops a share instead of sharing the conversation alone', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    fake.failGit = true
    expect(await fake.share($)).toContain('Git could not find this directory\'s Git checkout (detected dubious ownership')
    expect(fake.server.thread).toBeUndefined()
    expect((fake.binding() as any)?.neutralDirectory).toBeUndefined()
    fake.failGit = false
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.binding()).toMatchObject({ checkout: CHECKOUT })
    expect((fake.binding() as any).neutralDirectory).toBeUndefined()
    fake.expectClean()
  })

  test('sharing outside Git asks which team when there are several, and /delta-attach refuses another team\'s checkout', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    fake.organizations = [
      { id: 'org-1', name: 'Zed', current: true }, { id: 'org-2', name: 'Acme', current: false },
      { id: 'org-3', name: 'Globex', current: false }, { id: 'org-4', name: 'Initech', current: false },
    ]
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    let team = 'Cancel'
    fake.answerQuestion = (question: any) => {
      const asked = question.questions?.[0] ?? question.input?.questions?.[0]
      if (asked.question.startsWith('Which team should this session sync to?'))
        return { result: { answers: { [asked.question]: team } } }
    }
    expect(await $.command.run(shareCommand)).toEqual({})
    await fake.settle()
    expect(fake.exports).toBe(0)
    expect(fake.server.thread).toBeUndefined()
    const asked = (fake.questions[0] as any).questions?.[0] ?? (fake.questions[0] as any).input?.questions?.[0]
    expect(asked.options.map((option: any) => option.label)).toEqual(['Zed', 'Acme', 'Globex', 'Cancel'])

    // A team beyond the three offered is reached by typing its name.
    team = 'Initech'
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    const audience = fake.questions.map((question: any) => (question.questions ?? question.input?.questions)[0])
      .find((question: any) => question.question.includes('Who should see this session?'))
    expect(audience.options[0].label).toBe('Share with Initech')
    expect(audience.question).toStartWith('This session is outside a Git repository,')
    expect(audience.question).toContain('Delta will sync only the conversation.')
    expect(audience.question).toContain('You can add a Git checkout with /delta-attach <path>.')
    expect(fake.delta().find((argv) => argv.includes('create'))).toContain('org-4')
    expect(fake.binding()).toMatchObject({ organization: 'org-4', neutralDirectory: '/projects' })

    fake.checkoutRoot = '/projects/backend'
    fake.files.set('/projects/backend/.delta/settings.json', policy('private', 'org-1'))
    expect((await $.command.run(typedDelta('attach backend'))).text).toBe('Delta could not record files in /projects/backend: Its Delta settings sync it to Zed, not to this thread\'s team, Initech.')
    expect((fake.binding() as any).additionalCheckouts).toBeUndefined()
    expect(fake.operations()).not.toContain('attach')
    fake.expectClean()
  })

  test('resume with a missing CLI preserves the binding and asks for explicit setup', async ($, on) => {
    const fake = fakeThreads(on)
    fake.cliMissing = true
    const binding = { session: fake.session, thread: fake.threadId, checkout: CHECKOUT,
      snapshot: true, next: 1, pending: [] }
    fake.setBinding(fake.session, binding)
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.cliSetups).toEqual(['discover'])
    expect(fake.binding()).toEqual(binding)
    expect(fake.operations()).toEqual([])
    expect(fake.logs.join('\n')).toContain('Run /delta-share or /delta-join')
  })

  test('first explicit share installs a missing CLI, never plugin load or contract failure', async ($, on) => {
    const fake = fakeThreads(on)
    fake.cliMissing = true
    fake.contractRange = { min: 0, max: 0 }
    await $.session.start(sessionStart)
    expect(fake.cliSetups).toEqual([])
    await fake.share($)
    expect(fake.cliSetups).toEqual(['discover', 'install'])
    expect(fake.operations()).toEqual([])
    fake.contractRange = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.cliSetups).toEqual(['discover', 'install'])
  })

  for (const change of ['session', 'Windows folder', 'Windows path spelling'] as const)
    test(`share ${change === 'Windows path spelling' ? 'continues' : 'stops'} when its ${change} changes during installation`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('original conversation')] })
    if (change.startsWith('Windows')) fake.cwd = 'C:\\repo'
    fake.cliMissing = true
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    fake.holdCliSetup = (install) => {
      if (!install) return
      entered()
      return held
    }
    await $.session.start(sessionStart)
    await $.command.run(shareCommand)
    const running = fake.advance(0)
    await waiting
    if (change === 'session') {
      await $.session.end(sessionEnd(fake.session))
      fake.session = 'replacement'
      fake.messages = [userText('replacement conversation')]
      await $.session.start(sessionStart)
    } else fake.cwd = change === 'Windows path spelling' ? 'C:/repo' : 'C:/different-checkout'
    release()
    await running
    // A continuing share has a whole chain of steps left to run.
    await fake.settleUntil(() => change !== 'Windows path spelling' || fake.records().length > 0)
    if (change === 'Windows path spelling') {
      expect(fake.exports).toBe(1)
      expect(fake.server.shared).toBe(true)
      expect(fake.logs.join('\n')).not.toContain('Delta sharing failed')
      expect(fake.records()).toHaveLength(1)
    } else {
      expect(fake.exports).toBe(0)
      expectNoSetupCommands(fake, 0)
    }
    expect((await $.prompt.submit(prompt('continue here'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('first share binds and publishes the checkout, and repeating it does not reimport', async ($, on) => {
    const fake = fakeThreads(on, {
      messages: [userText('<local-command-stdout>framing</local-command-stdout>'), userText('first'), userText('second'), userText('third')],
    })
    await $.session.start(sessionStart)
    expect(fake.operations().some((operation) => ['create', 'attach', 'share', 'append'].includes(operation!))).toBe(false)
    expect(fake.server.thread).toBeUndefined()
    expect(fake.server.mount).toBeUndefined()
    expect(fake.server.shared).toBe(false)
    expect(fake.records()).toEqual([])

    const url = await fake.share($)
    expect(url).toBe(`https://delta.dev/join/${fake.shareId}`)
    // The band above the prompt reports the live conversation.
    expect(await drawBandText($)).toContain(LIVE)
    expect(fake.server.thread).toBe(fake.threadId)
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    expect(fake.server.shared).toBe(true)
    expect(fake.live()?.ready).toBe(true)
    expect(fake.binding()).toMatchObject({
      thread: fake.threadId, checkout: CHECKOUT, checkoutReference: fake.server.mount!.reference,
      url, snapshot: true, next: 4, pending: [],
    })
    const records = fake.records()
    expect(records).toHaveLength(3)
    expect(records.map((record) => record.sequence)).toEqual([1, 2, 3])
    expect(records[0]).toMatchObject({ update: { content: [{ text: 'first' }] } })
    expect(records.at(-1)).toMatchObject({ update: { content: [{ text: 'third' }] } })
    expect(records.every((record) => record.turnSequence === undefined)).toBe(true)
    expect(records.every((record) => record.update?._meta?.delta === undefined)).toBe(true)
    // Every append names the producer; its identity stays the source and session.
    expect([...new Set(fake.producerNames())]).toEqual(['Claude Code'])

    fake.messages = [userText('changed export must not be imported')]
    expect(await fake.share($)).toBe(url)
    // A repeat share reopens nothing and disturbs nothing: the band still reports the same conversation.
    expect(await drawBandText($)).toContain(LIVE)
    expect(fake.records()).toEqual(records)
    expect(fake.exports).toBe(1)
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    fake.expectClean()
  })

  test('share and join refuse a session without an interactive surface before contacting Delta', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    fake.surfaces = []
    await $.session.start(sessionStart)
    for (const args of ['share', 'share ada@example.com', 'join some-link'])
      expect((await $.command.run(typedDelta(args))).text).toContain('needs an interactive Claude Code terminal or Desktop Code tab')
    await fake.advance(0)
    expect(fake.delta()).toEqual([])
    expect(fake.exports).toBe(0)
    fake.expectClean()
  })

  test('a checkout Delta manages for another thread is named in the share failure, which a retry can still finish', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    fake.commandFault = { operation: 'attach', code: 'checkout_in_use', reason: 'worktree_directory_in_use', message: `${CHECKOUT} is a checkout Delta manages for worktree w#t=1` }
    expect(await fake.share($)).toContain('manages for another thread')
    fake.commandFault = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.exports).toBe(1)
    fake.expectClean()
    await $.session.end(sessionEnd(fake.session))
  })

  for (const failure of ['record write']) test(`a staging ${failure} failure contacts no Delta command and leaves no partial import`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    if (failure === 'record write') fake.failWrite = true
    else fake.failStoreSet = true
    expect(await fake.share($)).toContain('failed')
    // Naming the organization in the share's question reads the organization list; nothing else runs.
    expect(fake.delta().filter((argv) => argv[2] !== 'org')).toEqual([])
    expect(fake.watches).toEqual([])
    expect(fake.binding()).toBeUndefined()
    expect(fake.server.thread).toBeUndefined()
    expect(fake.server.mount).toBeUndefined()
    expect(fake.server.shared).toBe(false)
    fake.failWrite = false
    fake.failStoreSet = false
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.records()).toMatchObject([{ sequence: 1, update: { content: [{ text: 'initial' }] } }])
    expect((fake.binding() as any).pending).toEqual([])
    fake.expectClean()
  })

  test('a share Delta never answers says Delta did not answer, not that the CLI cannot run, and a retry finishes it', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    // Delta still reconnecting after an update holds `thread share` until the plugin gives up on it.
    fake.commandFault = { operation: 'share', message: 'unanswered', hang: true }
    const sharing = fake.share($)
    await fake.advance(120_000)
    expect(await sharing).toBe("Delta sharing failed: thread share: Delta didn't answer within 120 seconds; it may still be starting or reconnecting. Retry /delta-share once Delta responds; saved records retain their sequence.")
    fake.commandFault = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    fake.expectClean()
  })

  test('a share that fails before the watcher restarts leaves prompts accepted', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    fake.failGit = true
    expect(await fake.share($)).toContain('Git checkout')
    expect(fake.live()?.ready).toBe(true)
    expect((await $.prompt.submit(prompt('still connected'))).drop).toBeUndefined()
    fake.failGit = false
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    fake.expectClean()
  })

  for (const operation of ['attach']) test(`failed ${operation} preserves the staged manifest for retry`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one'), userText('two')] })
    await $.session.start(sessionStart)
    fake.commandFault = { operation, message: `${operation} unavailable` }
    expect(await fake.share($)).toContain(`${operation} unavailable`)
    const manifest = fake.binding() as any
    expect(manifest.snapshot).toBe(true)
    expect(manifest.next).toBe(3)
    expectStagedRecords(fake, [1, 2])
    expect(manifest.thread).toBe(operation === 'create' ? undefined : fake.threadId)
    const staged = structuredClone(manifest.pending)
    expect(fake.server.thread).toBe(operation === 'create' ? undefined : fake.threadId)
    if (operation === 'share') expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    else expect(fake.server.mount).toBeUndefined()
    expect(fake.records()).toEqual([])
    expect(fake.watches).toEqual([])
    expect(fake.server.shared).toBe(false)
    expect((await $.prompt.submit(prompt('unsafe'))).drop).toBeDefined()
    expect(fake.entered).toEqual([])
    fake.messages = [userText('changed export must not be imported')]
    fake.commandFault = undefined
    const commands = fake.operations().length
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expectNoSetupCommands(fake, commands)
    expect((fake.binding() as any).pending).toEqual(staged)
    expect(fake.server.shared).toBe(false)
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.exports).toBe(1)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    expect(JSON.stringify(fake.records())).not.toContain('changed export')
    fake.expectClean()
  })

  for (const [operation, failure, exitCode] of [
    ['attach', 'response', 1], ['attach', 'receipt save', undefined],
    ['share', 'response', undefined], ['share', 'receipt save', undefined],
  ] as const) test(`lost ${operation} ${failure}${exitCode ? ` with exit ${exitCode}` : ''} preserves completed setup for explicit retry`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    if (failure === 'response') fake.commandFault = { operation, message: 'setup receipt lost', after: true, exitCode }
    else fake.failStoreSet = () => operation === 'attach' ? !!fake.server.mount : fake.server.shared
    expect(await fake.share($)).toContain(failure === 'response' ? 'setup receipt lost' : 'failed')
    const manifest = fake.binding() as any
    expect(manifest.thread).toBe(fake.threadId)
    expect(manifest.checkout).toBe(operation === 'attach' ? undefined : CHECKOUT)
    expect(manifest.url).toBeUndefined()
    expectStagedRecords(fake, [1])
    expect(fake.server.checkout).toBe(operation === 'attach' ? 'inactive' : 'attached')
    const mount = { ...fake.server.mount }
    expect(fake.server.shared).toBe(operation === 'share')
    expect(fake.records()).toEqual([])
    fake.commandFault = undefined
    fake.failStoreSet = false
    fake.messages = [userText('changed export must not replace staged content')]
    const commands = fake.operations().length
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expectNoSetupCommands(fake, commands)
    expect(fake.server.shared).toBe(operation === 'share')
    expect(fake.server.mount).toEqual(mount)
    if (operation === 'attach') {
      expect((fake.binding() as any).checkout).toBeUndefined()
      expect(fake.records()).toEqual([])
    }
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.server.mount).toEqual(mount)
    expect(fake.binding()).toMatchObject({
      thread: fake.threadId, checkout: CHECKOUT, pending: [],
    })
    expect(fake.server.shared).toBe(true)
    expect(fake.exports).toBe(1)
    expect(fake.records()).toMatchObject([{ sequence: 1, update: { content: [{ text: 'one' }] } }])
    fake.expectClean()
  })

  for (const patch of [{ reference: ' ' }]) test(`invalid attachment receipt ${JSON.stringify(patch)} keeps the binding and outbox`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    fake.attachmentPatch = patch
    expect(await fake.share($)).toContain('Invalid worktree membership receipt')
    const manifest = fake.binding() as any
    expect(manifest.thread).toBe(fake.threadId)
    expect(manifest.checkout).toBeUndefined()
    expectStagedRecords(fake, [1])
    expect(fake.server.shared).toBe(false)
    expect(fake.operations()).not.toContain('share')
    expect(fake.records()).toEqual([])
    expect((await $.prompt.submit(prompt('unsafe receipt'))).drop).toBeDefined()
    expect(fake.entered).toEqual([])
    fake.attachmentPatch = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    expect(fake.binding()).toMatchObject({ checkout: CHECKOUT, pending: [] })
    expect(fake.exports).toBe(1)
    expect(fake.records()).toHaveLength(1)
    fake.expectClean()
  })

  for (const failure of ['response', 'binding write', 'local binding']) test(`lost creation ${failure} retries the same source identity`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    if (failure === 'binding write') fake.failStoreSet = () => !!fake.server.thread
    else fake.commandFault = { operation: 'create', message: 'lost response', after: true }
    expect(await fake.share($)).toContain('failed')
    expect(fake.server.thread).toBe(fake.threadId)
    expect((fake.binding() as any).thread).toBeUndefined()
    expect(fake.server.mount).toBeUndefined()
    expect(fake.server.shared).toBe(false)
    expect(fake.operations().some((operation) => ['attach', 'share', 'append'].includes(operation!))).toBe(false)
    fake.commandFault = undefined
    fake.failStoreSet = false
    const commands = fake.operations().length
    await $.session.end(sessionEnd(fake.session))
    if (failure === 'local binding') fake.deleteBinding(fake.session)
    await $.session.start(sessionStart)
    await fake.settle()
    expectNoSetupCommands(fake, commands)
    expect(fake.server.thread).toBe(fake.threadId)
    expect(fake.server.shared).toBe(false)
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.binding()).toMatchObject({ thread: fake.threadId, pending: [] })
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    expect(fake.exports).toBe(failure === 'local binding' ? 2 : 1)
    expect(fake.records()).toHaveLength(1)
    fake.expectClean()
  })

  for (const patch of [{ thread_id: 'other-thread' }])
    test(`invalid publication receipt ${JSON.stringify(patch)} preserves setup and staged records`, async ($, on) => {
      const fake = fakeThreads(on, { messages: [userText('one')] })
      await $.session.start(sessionStart)
      fake.publicationPatch = patch
      expect(await fake.share($)).toContain('Invalid publication receipt')
      const binding = fake.binding() as any
      expect(binding).toMatchObject({ thread: fake.threadId, checkout: CHECKOUT, snapshot: true, next: 2 })
      expect(binding.url).toBeUndefined()
      expectStagedRecords(fake, [1])
      expect(fake.server.shared).toBe(true)
      const mount = { ...fake.server.mount }
      expect(fake.records()).toEqual([])
      fake.publicationPatch = undefined
      expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
      expect(fake.server.mount).toEqual(mount)
      expect(fake.binding()).toMatchObject({
        thread: fake.threadId, url: `https://delta.dev/join/${fake.shareId}`, pending: [],
      })
      expect(fake.records()).toMatchObject([{ sequence: 1, update: { content: [{ text: 'one' }] } }])
      expect(fake.exports).toBe(1)
      fake.expectClean()
    })

  test('a missing session binding cannot adopt a nonempty producer or import a regenerated suffix', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one'), userText('two')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const ledger = new Map(fake.server.records)
    const mount = { ...fake.server.mount }
    const commands = fake.operations().length
    // Lose the actual local identity and receipts, not merely change the remote frontier.
    fake.deleteBinding(fake.session)
    fake.messages = [userText('one'), userText('two'), userText('regenerated suffix must not be imported')]
    await $.session.start(sessionStart)
    expect(await fake.share($)).toMatch(/Restore.*producer state|start a new Claude session/i)
    expect(fake.operations().slice(commands).some((operation) => ['attach', 'share', 'append'].includes(operation!))).toBe(false)
    expect((fake.binding() as any).thread).toBeUndefined()
    expect(fake.server.records).toEqual(ledger)
    expect(fake.server.mount).toEqual(mount)
    expect(fake.server.shared).toBe(true)
    const staged = structuredClone((fake.binding() as any).pending)
    expect((await $.prompt.submit(prompt('unsafe after reset'))).drop).toBeDefined()
    // The newly saved immutable plan still is not evidence of the lost identity.
    expect(await fake.share($)).toMatch(/Restore.*producer state|start a new Claude session/i)
    expect(fake.exports).toBe(2)
    expect(fake.operations().slice(commands).some((operation) => ['attach', 'share', 'append'].includes(operation!))).toBe(false)
    expect(fake.server.records).toEqual(ledger)
    expect(fake.server.mount).toEqual(mount)
    expect(fake.server.shared).toBe(true)
    expect((fake.binding() as any).pending).toEqual(staged)
    fake.expectClean()
  })

  for (const state of ['attached', 'unshared'] as const) test(`resume observes ${state} setup without publishing or reattaching`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    expect(fake.server.checkout).toBe('inactive')
    if (state === 'unshared') fake.server.shared = false
    else fake.server.checkout = state
    const mount = { ...fake.server.mount }
    const commands = fake.operations().length
    await $.session.start(sessionStart)
    await fake.settle()
    const submitted = await $.prompt.submit(prompt('continue after resume'))
    if (state === 'attached') {
      expect(fake.live()?.ready).toBe(true)
      expect(submitted.drop).toBeUndefined()
    } else {
      expect(submitted.drop).toBeDefined()
      expect(fake.entered).toEqual([])
    }
    await $.tool.call(bash('after-resume', 'echo after resume'))
    await fake.settle()
    expectNoSetupCommands(fake, commands)
    expect(fake.server.mount).toEqual(mount)
    expect(fake.server.shared).toBe(state !== 'unshared')
    expect(fake.server.checkout).toBe(state === 'unshared' ? 'attached' : state)
    expect(fake.records().map((record) => record.sequence)).toEqual(state === 'attached' ? [1, 2] : [1])
    expect((fake.binding() as any).pending.map((entry: any) => entry.sequence))
      .toEqual(state === 'attached' ? [] : [2])
    fake.messages = [userText('changed export must not be imported')]
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.server.checkout).toBe('attached')
    expect(fake.server.mount).toEqual(mount)
    expect(fake.server.shared).toBe(true)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    expect(fake.records()[1]?.update).toMatchObject({ toolCallId: 'after-resume' })
    expect((fake.binding() as any).pending).toEqual([])
    expect(fake.exports).toBe(1)
    fake.expectClean()
  })

  test('resume takes prompts while its checkout mount waits for Delta, and delivers them once it is back', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // Offline, Delta holds a shared checkout's mount until it can connect.
    let connect = () => {}
    fake.holdCheckoutMount = new Promise((resolve) => { connect = resolve })
    await $.session.start(sessionStart)
    await fake.advance(0)
    expect(fake.activeCheckouts.size).toBe(0)
    expect((await $.prompt.submit(prompt('while the checkout restores'))).drop).toBeUndefined()
    await $.tool.call(bash('while-restoring', 'echo while restoring'))
    await fake.advance(0)
    // The records queue until the checkout syncs again.
    expect(fake.records().map((record) => record.sequence)).toEqual([1])
    connect()
    fake.holdCheckoutMount = undefined
    await fake.settleUntil(() => fake.records().length === 2)
    expect(fake.activeCheckouts.size).toBe(1)
    expect(fake.records()[1]?.update).toMatchObject({ toolCallId: 'while-restoring' })
    expect((fake.binding() as any).pending).toEqual([])
    fake.expectClean()
  })

  test('a prompt asks Delta nothing, and a checkout mount that ends is mounted again while prompts go on', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    const statuses = () => fake.operations().filter((operation) => operation === 'status').length
    const checks = statuses()
    expect((await $.prompt.submit(prompt('shared'))).drop).toBeUndefined()
    expect(statuses()).toBe(checks)
    // Delta quitting ends the mount command; the next prompt runs while the checkout is mounted again.
    fake.activeCheckouts.get(CHECKOUT)!.exit(1)
    await fake.settleUntil(() => fake.activeCheckouts.size === 0)
    expect((await $.prompt.submit(prompt('after Delta quit'))).drop).toBeUndefined()
    await fake.settleUntil(() => fake.activeCheckouts.size === 1)
    fake.expectClean()
  })

  test('resume reports a permanent checkout restore refusal once and does not retry it on each prompt', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // Delta builds before `checkout_in_use` publish the refusal as `failed`.
    fake.commandFault = {
      operation: 'worktree mount', code: 'failed', reason: 'worktree_directory_in_use', retryable: false,
      message: 'Checkout is managed by another thread',
    }
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    const refusals = () => fake.logs.filter((log) => log.includes("won't retry it in this session")).length
    await $.session.start(sessionStart)
    await fake.settle()
    const attempts = mounts()
    expect(refusals()).toBe(1)
    const refusal = fake.logs.find((log) => log.includes("won't retry it in this session"))
    expect(refusal).toContain(`${CHECKOUT} is a checkout Delta manages for another thread`)
    expect(refusal).toContain('Run /delta pause')
    for (const [index, text] of ['first', 'second'].entries()) {
      expect((await $.prompt.submit(prompt(text))).drop).toBeUndefined()
      await $.tool.call(bash(`after-refusal-${index}`, 'echo local'))
      await fake.settle()
    }
    expect(mounts()).toBe(attempts)
    expect(refusals()).toBe(1)

    // An explicit share restores the checkout and delivers what was recorded meanwhile.
    fake.commandFault = undefined
    await fake.share($)
    await fake.settle()
    expect(fake.activeCheckouts.size).toBe(1)
    expect((fake.binding() as any).pending).toEqual([])
    expect(fake.records().map((record) => record.update)).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: 'after-refusal-0' }), expect.objectContaining({ toolCallId: 'after-refusal-1' }),
    ]))
    fake.expectClean()
  })

  test('a session Delta blocks for good points to /delta pause, which lets its prompts through', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // The CLI is now too old for this plugin, which only updating Delta fixes.
    fake.contractRange = { min: 1, max: 4 }
    await $.session.start(sessionStart)
    await fake.settle()
    expect((await $.prompt.submit(prompt('blocked'))).drop).toContain('Run /delta pause')
    await $.command.run(typedDelta('pause'))
    expect((await $.prompt.submit(prompt('without Delta'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('resume retries a retryable checkout restore failure on the next prompt', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    fake.commandFault = {
      operation: 'worktree mount', code: 'app_unavailable', message: 'Delta is unreachable', retryable: true,
    }
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    await $.session.start(sessionStart)
    await fake.settle()
    const attempts = mounts()
    expect(attempts).toBeGreaterThan(0)
    fake.commandFault = undefined
    expect((await $.prompt.submit(prompt('retry the restore'))).drop).toBeUndefined()
    await fake.settleUntil(() => fake.activeCheckouts.size === 1)
    expect(mounts()).toBeGreaterThan(attempts)
    expect(fake.logs.some((log) => log.includes("won't retry it in this session"))).toBe(false)
    fake.expectClean()
  })

  test('resume checks authenticated denied access without deriving it from a URL', async ($, on) => {
      const fake = fakeThreads(on, { messages: [userText('one')] })
      await $.session.start(sessionStart)
      expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
      await $.session.end(sessionEnd(fake.session))
      const commands = fake.operations().length
      fake.statusPatch = { access: { state: 'granted', is_owner: null } }
      fake.commandFault = { operation: 'status', code: 'not_visible', reason: 'access_denied', message: 'Cannot verify authenticated access' }
      await $.session.start(sessionStart)
      await fake.settle()
      expect((await $.prompt.submit(prompt('participate'))).drop).toBeDefined()
      await $.tool.call(bash('access-checked', 'echo local'))
      await fake.settle()
      expect(fake.records()).toHaveLength(1)
      expectNoSetupCommands(fake, commands)
      expect(fake.binding()).toMatchObject({ thread: fake.threadId })
      fake.expectClean()
    })

  test('reference-bound checkout selection cannot silently switch or adopt ambiguous inventories', async ($, on) => {
      const fake = fakeThreads(on, { messages: [userText('one')] })
      await $.session.start(sessionStart)
      await fake.share($)
      await $.session.end(sessionEnd(fake.session))
      const saved = structuredClone(fake.binding() as any)
      // A resume clears the end marker, so it is not part of the preserved binding.
      delete saved.endedAt
      fake.setBinding(fake.session, saved)
      const other = { reference: 'different#t=0', checkouts: [{ directory: CHECKOUT, state: 'attached' }] }
      fake.statusPatch = { worktrees: { status: 'available', items: [other] } }
      const commands = fake.operations().length
      await $.session.start(sessionStart)
      await fake.settle()
      // The resumed session keeps taking prompts, says once what is wrong, and delivers nothing.
      expect((await $.prompt.submit(prompt('unsafe'))).drop).toBeUndefined()
      expect(fake.logs.filter((log) => log.startsWith('Syncing paused'))).toEqual([
        `Syncing paused: Delta now tracks ${CHECKOUT} as a different worktree than the one this session attached. Run /delta-share to attach the current one. Claude keeps working.`,
      ])
      expect(fake.logs.some((log) => log.startsWith('Syncing interrupted'))).toBe(false)
      expect(fake.binding()).toEqual(saved)
      expect(fake.records()).toHaveLength(1)
      expectNoSetupCommands(fake, commands)
      fake.attachmentPatch = { reference: other.reference }
      await fake.share($)
      expect(fake.binding()).toEqual(saved)
      fake.expectClean()
    })
})

describe('saved session state', () => {
  test("a binding an earlier version kept in the store is moved to the session's files when it resumes", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const earlier = fake.binding()
    fake.setBinding(fake.session, earlier)
    const file = `${CONFIG}/delta-plugin/sessions/${fake.session}/binding`
    expect(fake.files.has(file)).toBe(false)
    await $.session.start(sessionStart)
    await fake.settle()
    expect((await $.prompt.submit(prompt('after the update'))).drop).toBeUndefined()
    await fake.settle()
    expect(fake.files.has(file)).toBe(true)
    // Resuming drops the end marker, which is the session's first save here.
    expect(earlier.endedAt).toBeDefined()
    expect(fake.binding()).toEqual({ ...earlier, endedAt: undefined })
    // Its key is deleted once the files hold it, which frees the store for other writes.
    expect(fake.store.has(`session:${fake.session}`)).toBe(false)
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test("a session whose files are all damaged resumes from the key an earlier version left", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const earlier = fake.binding()
    fake.setBinding(fake.session, earlier)
    const file = `${CONFIG}/delta-plugin/sessions/${fake.session}/binding`
    fake.files.set(`${CONFIG}/delta-plugin/sessions/${fake.session}/binding`, 'cut sh')
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.logs).not.toContain(LOST_STATE_NOTICE)
    expect((await $.prompt.submit(prompt('after the cut'))).drop).toBeUndefined()
    await fake.settle()
    expect(fake.binding()).toEqual({ ...earlier, endedAt: undefined })
    expect(fake.files.get(file)).not.toBe('cut sh')
    expect(fake.store.has(`session:${fake.session}`)).toBe(false)
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test('a session whose saved state is all damaged resumes unrecorded and says so', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    fake.files.set(`${CONFIG}/delta-plugin/sessions/${fake.session}/binding`, 'cut sh')
    const sent = fake.records().length
    const commands = fake.operations().length
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.logs).toContain(LOST_STATE_NOTICE)
    expect((await $.prompt.submit(prompt('typed after the power cut'))).drop).toBeUndefined()
    await fake.settle()
    expect(fake.records().length).toBe(sent)
    expect(fake.operations().length).toBe(commands)
    await $.session.end(sessionEnd(fake.session))
  })
  test('a record is delivered without the chunks an interrupted staging left under its sequence', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    const sequence = fake.binding().next
    // A longer record was being staged as this sequence when Claude was killed, before its binding was saved.
    fake.files.set(`${CONFIG}/delta-plugin/outbox/${fake.session}/${sequence}-1.json`, 'the rest of a longer record"}\n')
    expect((await $.prompt.submit(prompt('after the crash'))).drop).toBeUndefined()
    await $.turn.start(turnStart('after-crash'))
    await fake.settle()
    expect(fake.binding().pending).toEqual([])
    expect(JSON.parse(fake.server.records.get(sequence)!.line)).toMatchObject({ sequence })
    fake.expectClean()
    await $.session.end(sessionEnd(fake.session))
  })
})

describe('session claims', () => {
  test('a session another Claude process records is left alone here, and is recorded here once that process is gone', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const own = claimKey(fake.session, fake.processes[0]!)
    expect(fake.store.get(own)).toEqual(fake.processes[0])
    await $.session.end(sessionEnd(fake.session))
    expect(fake.store.has(own)).toBe(false)
    // Another Claude process resumes the session first.
    const other = { pid: 77, started: 'Tue Jan  2 00:00:00 2024' }
    fake.processes.push(other)
    fake.store.set(claimKey(fake.session, other), other)
    const recorded = fake.binding()
    const watches = fake.watches.length
    const commands = fake.operations().length
    await $.session.start(sessionStart)
    await fake.settle()
    expect((await $.prompt.submit(prompt('typed in the second window'))).drop).toBeUndefined()
    // The band keeps saying so after the notice has scrolled away and a turn has run.
    expect(await drawBandText($)).toContain('open in another Claude process (PID 77)')
    await $.tool.call(bash('elsewhere', 'echo elsewhere'))
    expect((await $.command.run(shareCommand)).text).toBe('Not syncing: this session is open in another Claude process (PID 77)')
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    expect(fake.records().map((record) => record.sequence)).toEqual([1])
    expect(fake.watches.length).toBe(watches)
    expect(fake.operations().length).toBe(commands)
    expect(fake.binding()).toEqual(recorded)
    expect(fake.store.get(claimKey(fake.session, other))).toEqual(other)
    expect(fake.store.has(own)).toBe(false)
    // That process goes without releasing its claim, as a crash leaves it, and the store is locked
    // when this process would remove it: a claim of a process that is gone holds nobody off.
    fake.processes.pop()
    fake.failStoreDelete = true
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.store.has(claimKey(fake.session, other))).toBe(true)
    expect(fake.store.get(own)).toEqual(fake.processes[0])
    expect(await drawBandText($)).not.toContain('Not syncing')
    expect((await $.prompt.submit(prompt('recorded again'))).drop).toBeUndefined()
    await $.tool.call(bash('here', 'echo here'))
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    fake.failStoreDelete = false
    await $.session.end(sessionEnd(fake.session))
    // The next look removes it.
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.store.has(claimKey(fake.session, other))).toBe(false)
    await $.session.end(sessionEnd(fake.session))
  })

  test('sharing a session another Claude process claimed first creates nothing', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    const other = { pid: 77, started: 'Tue Jan  2 00:00:00 2024' }
    fake.processes.push(other)
    fake.store.set(claimKey(fake.session, other), other)
    const commands = fake.operations().length
    expect((await $.command.run(shareCommand)).text).toBe('Not syncing: this session is open in another Claude process (PID 77)')
    await fake.settle()
    expect(fake.operations().length).toBe(commands)
    expect((fake.binding() !== undefined)).toBe(false)
    expect(await drawBandText($)).toContain('open in another Claude process (PID 77)')
    expect(fake.store.has(claimKey(fake.session, fake.processes[0]!))).toBe(false)
    await $.session.end(sessionEnd(fake.session))
  })
})

describe('recording', () => {
  test('Claude task notifications become notices on their turn, never prompts', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.turn.start(turnStart('previous'))
    await $.turn.complete(turnComplete('previous'))
    const source = 'This session began as a fork (copy) of another session that is still running.'
    const text = [
      '<task-notification>', '<fork-source>', `${source} To coordinate with it — use SendMessage.`,
      '</fork-source>', '</task-notification>',
    ].join('\n')
    const message = { type: 'user', role: 'user', content: [{ type: 'text', text }] }
    await $.session.append({
      door: 'delivery', uuid: 'fork-notice', origin: { kind: 'task-notification' }, message,
    } as never)
    await fake.settle()
    expect(fake.records().filter((record) => ['notice', 'user_message'].includes(record.update?.sessionUpdate)))
      .toEqual([])

    await $.session.append({
      door: 'prompt', uuid: 'next-prompt', origin: { kind: 'human' }, message,
    } as never)
    await $.turn.start(turnStart('next', text))
    const summary = 'Background command exited with code 1'
    for (const [uuid, body] of [
      ['task-failed', `<status>failed</status>\n<summary>${summary}</summary>`],
      ['new-task-kind', '<future-format>internal metadata</future-format>'],
    ]) {
      await $.session.append({
        door: 'delivery', uuid, origin: { kind: 'task-notification' },
        message: { type: 'user', role: 'user', content: [
          { type: 'text', text: `<task-notification>\n${body}\n</task-notification>` },
        ] },
      } as never)
    }
    await $.turn.complete(turnComplete('next'))
    await fake.settle()
    const [, turnSequence] = fake.starts()
    expect(turnSequence).toBeDefined()
    expect(fake.records().filter((record) => ['notice', 'user_message'].includes(record.update?.sessionUpdate)))
      .toMatchObject([
        { turnSequence, update: { sessionUpdate: 'user_message', content: [{ type: 'text', text }] } },
        { turnSequence, update: { sessionUpdate: 'notice', severity: 'info', description: source } },
        { turnSequence, update: { sessionUpdate: 'notice', severity: 'error', description: summary } },
        { turnSequence, update: { sessionUpdate: 'notice', severity: 'info', title: 'Claude Code task notification' } },
      ])
    fake.expectClean()
  })

  test('completed turn stages one Haiku summary with its own prose despite the next turn', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.statusPatch = { version: 'actor.42' }
    fake.summaryReply = JSON.stringify({
      summary: 'Collected lemons', threadSearchSummary: {
        generatedTitle: 'Lemon harvest', summary: 'Harvested lemons', keywords: ['lemons'], intents: ['harvest'],
      },
    })
    await $.turn.start(turnStart('first', 'Collect lemons'))
    await $.turn.complete({ ...turnComplete('first'), answer: 'Collected lemons' })
    await $.turn.start(turnStart('second', 'Count oranges'))
    await fake.settleUntil(() => fake.records().some((record) => record.summary !== undefined))
    expect(fake.summaryRequests).toHaveLength(1)
    expect(fake.summaryRequests[0]?.model).toBe('haiku')
    expect(JSON.parse(fake.summaryRequests[0]!.prompt).completedTurn)
      .toBe('user: Collect lemons\n\nassistant: Collected lemons')
    expect(fake.records().find((record) => record.summary !== undefined))
      .toMatchObject({ turnSequence: 1, summary: {
        turnSummary: 'Collected lemons', sourceVersion: 'actor.42',
      } })
    fake.expectClean()
  })

  test('marks recorded live Claude messages and tool activity', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('change it'))
    await $.session.append({
      door: 'prompt', uuid: 'live-user',
      message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'change it' }] },
    } as never)
    await $.turn.start(turnStart('native-live'))
    await $.session.append({
      door: 'response', uuid: 'live-agent',
      message: { type: 'assistant', role: 'assistant', content: [
        { type: 'thinking', thinking: 'inspect', signature: 'opaque' },
        { type: 'text', text: 'I will edit it.' },
        { type: 'tool_use', id: 'edit-live', name: 'Edit', input: { file_path: '/repo/a' } },
      ] },
    } as never)
    fake.toolResult = {
      result: {
        filePath: '/repo/a', structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] },
        ],
      },
    }
    await $.tool.call({ tool: 'Edit', tool_use_id: 'edit-live', file_path: '/repo/a' } as never)
    // The edit record lands after the transcript records drain, which one settle does not always reach.
    await fake.settleUntil(() => fake.records().some((record) =>
      record.update?._meta?.delta?.activity_kind === 'edit'))

    const live = fake.records().filter((record) =>
      ['user_message', 'agent_message', 'agent_thought', 'tool_call_update']
        .includes(record.update?.sessionUpdate))
    expect(live.map((record) => [record.update?.sessionUpdate, record.update?._meta])).toEqual([
      ['user_message', { delta: {
        work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'user_message',
      } }],
      ['agent_thought', {
        claudeCode: { block: { type: 'thinking', thinking: 'inspect', signature: 'opaque' } },
        delta: { work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'agent_thought' },
      }],
      ['agent_message', { delta: {
        work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'agent_message',
      } }],
      ['tool_call_update', { delta: {
        work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
      } }],
      ['tool_call_update', { delta: {
        work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'edit',
      } }],
    ])
    expect(live.filter((record) => record.update?.sessionUpdate === 'tool_call_update')
      .map((record) => record.update?.toolCallId)).toEqual(['edit-live', 'edit-live'])

    await $.turn.complete(turnComplete('native-live'))
    await fake.settle()
    fake.expectClean()
  })

  test('a partial append retains exactly the unacknowledged suffix and never restages the export', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one'), { role: 'assistant', content: [{ type: 'text', text: 'two' }] }] })
    await $.session.start(sessionStart)
    fake.appendFaults.push({ accept: 1, exitCode: 1, stderr: 'temporary failure' })
    const first = await fake.share($)
    expect(first).toContain('failed')
    expect(fake.records().map((record) => record.sequence)).toEqual([1])
    const saved = fake.binding() as any
    expect(saved).toMatchObject({ thread: fake.threadId, checkout: CHECKOUT, snapshot: true, next: 3 })
    expect(saved.pending.map((entry: any) => entry.sequence)).toEqual([2])
    const pendingFiles = new Map<string, string>(saved.pending[0].files.map((path: string) => [path, fake.files.get(path)]))
    expect([...pendingFiles.values()].join('')).toContain('two')
    expect(fake.server.shared).toBe(true)
    expect(fake.server.mount).toMatchObject({ thread: fake.threadId, directory: CHECKOUT })
    // A resumed or compacted source must never replace an already staged export.
    fake.messages = [userText('compacted-away')]
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    expect(fake.server.records.get(2)?.line + '\n').toBe([...pendingFiles.values()].join(''))
    expect((fake.binding() as any).pending).toEqual([])
    expect(fake.exports).toBe(1)
    expect(JSON.stringify(fake.records())).not.toContain('compacted-away')
    expect([...fake.files.values()].join('')).not.toContain('compacted-away')
    fake.expectClean()
  })

  test('a call recorded before its input row names itself, and plan approvals record nothing', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.tool.call(bash('first', 'echo first'))
    await $.tool.call({ tool: 'ExitPlanMode', tool_use_id: 'plan', plan: 'Do it' } as never)
    await fake.settle()
    expect(fake.updates().map((record) => record.update)).toEqual([
      expect.anything(),
      expect.objectContaining({ toolCallId: 'first', name: 'Bash', title: 'echo first', kind: 'execute' }),
    ])
    fake.expectClean()
  })

  for (const { max, plans } of [{ max: 10, plans: true }, { max: 9, plans: false }]) test(
    `a TodoWrite records its turn's plan where the CLI accepts plans (max ${max})`, async ($, on) => {
    const todos = (status: string) => ({ todos: [{ content: 'Fix it', activeForm: 'Fixing it', status }] })
    // A todo list from before the share is history outside any turn, which Delta shows no plan for.
    const fake = fakeThreads(on, { messages: [
      userText('one'),
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'old-todos', name: 'TodoWrite', input: todos('pending') },
      ] },
    ] as never })
    fake.contractRange = { min: 8, max }
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('fix it'))
    await $.session.append({ door: 'prompt', uuid: 'todo-user',
      message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'fix it' }] } } as never)
    await $.turn.start(turnStart('todo-turn'))
    await $.session.append({ door: 'response', uuid: 'todo-agent',
      message: { type: 'assistant', role: 'assistant', content: [
        { type: 'tool_use', id: 'todos', name: 'TodoWrite', input: todos('in_progress') },
      ] } } as never)
    await $.tool.call({ tool: 'TodoWrite', tool_use_id: 'todos', ...todos('in_progress') } as never)
    await $.session.append({ door: 'tool-result', uuid: 'todo-result',
      message: { type: 'user', role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'todos', content: 'Todos have been modified successfully' },
      ] } } as never)
    const recorded = plans ? 'plan_update' : 'tool_call_update'
    await fake.settleUntil(() => fake.updates().some((record) =>
      record.update?.sessionUpdate === recorded && record.turnSequence !== undefined))
    const start = fake.updates().find((record) => record.update?.state === 'running')!.sequence
    const todoRecords = fake.updates().filter((record) => record.update?.sessionUpdate === 'plan_update' ||
      ['old-todos', 'todos'].includes(record.update?.toolCallId))
    if (plans) {
      expect(todoRecords).toEqual([expect.objectContaining({ turnSequence: start, update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'items', planId: 'plan', entries: [
          { content: 'Fixing it', priority: 'medium', status: 'in_progress' },
        ] },
      } })])
    } else {
      // An older Delta rejects plans, so the call stays a tool call there.
      expect(todoRecords.map((record) => [record.update?.toolCallId, record.update?.sessionUpdate]))
        .toEqual(expect.arrayContaining([['old-todos', 'tool_call_update'], ['todos', 'tool_call_update']]))
    }
    fake.expectClean()
  })

  test('a failed append shows the CLI error in the transcript once, keeps the record queued, and retries it', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const failure = { accept: 0, exitCode: 2, stdout: () => JSON.stringify({
      error: { code: 'failed', reason: 'sync', message: 'Delta did not confirm the record within 10 seconds', retryable: true } }) }
    fake.appendFaults.push(failure, failure)
    await $.tool.call(bash('unsent', 'echo unsent'))
    await fake.settle()
    const shown = () => fake.logs.filter((log) => log.includes('sync'))
    expect(shown()).toHaveLength(1)
    // The band shows the retry in yellow while the watch stays live.
    expect(await drawBandText($)).toContain('sync')
    expect(await drawBandText($)).toContain('"color":"yellow"')
    expect(fake.records()).toHaveLength(1)
    expectStagedRecords(fake, [2])
    // Nothing else happens to trigger delivery: the retry is scheduled by the failure itself.
    await fake.advance(2000)
    await fake.settle()
    expect(fake.appendCalls).toBeGreaterThanOrEqual(3)
    expectStagedRecords(fake, [2])
    expect(shown()).toHaveLength(1)
    await fake.advance(4000)
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    expectStagedRecords(fake, [])
    // Each retry names the producer again, rather than only the append that first carried the record.
    expect([...new Set(fake.producerNames())]).toEqual(['Claude Code'])
    expect(fake.statuses.at(-1)).toBeUndefined()
    // Delivery recovered, so the band is back to connected.
    expect(await drawBandText($)).toContain('"color":"green"')
    fake.expectClean()
  })

  function appendEnvelope(code: string, message = 'the server refused the record', extra: Record<string, unknown> = {}) {
    return { accept: 0, exitCode: 2, stdout: () => JSON.stringify({ error: { code, message, ...extra } }) }
  }

  test('a permanent append failure pauses with its reason instead of retrying a poison record', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const calls = fake.appendCalls
    // A queue of refusals: each append attempt is counted, and the poison record stays until the cause is repaired.
    for (let attempt = 0; attempt < 10; attempt++)
      fake.appendFaults.push(appendEnvelope('invalid_record', 'the server refused the record', { retryable: false }))
    await $.tool.call(bash('poison', 'echo poison'))
    await fake.settle()
    const paused = 'invalid_record'
    expect(fake.logs.filter((log) => log.includes(paused))).toHaveLength(1)
    // A live watch does not make delivery healthy: the band shows the pause, in red, with what to do.
    expect(await drawBandText($)).toContain(paused)
    expect(await drawBandText($)).toContain('"color":"red"')
    expectStagedRecords(fake, [2])
    await fake.advance(120_000)
    // Neither remote activity nor a passing checkout check lifts a refusal of the record itself.
    fake.upsert(remoteItem('Remote edit'))
    await fake.settle()
    await drawBandText($)
    expect(fake.appendCalls).toBe(calls + 1)
    // The pause stops delivery, not Claude: the prompt is accepted; the next recorded row retries
    // once, reports the same reason once, and then stays queued.
    expect((await $.prompt.submit(prompt('still refused'))).drop).toBeUndefined()
    await $.tool.call(bash('queued-behind', 'echo behind'))
    await fake.settle()
    expect(fake.appendCalls).toBe(calls + 2)
    expect(fake.logs.filter((log) => log.includes(paused))).toHaveLength(1)
    await $.tool.call(bash('queued-behind-2', 'echo behind'))
    await fake.settle()
    expect(fake.appendCalls).toBe(calls + 2)
    expectStagedRecords(fake, [2, 3, 4])
    // Reattaching resumes delivery, in order, once the cause is repaired.
    fake.appendFaults.length = 0
    await fake.share($)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2, 3, 4])
    expect(await drawBandText($)).not.toContain(paused)
    expect(await drawBandText($)).toContain('"color":"green"')
    fake.expectClean()
  })

  test('a growing backlog reports the same reason once, and ending the session cancels and resets its retry', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    for (let attempt = 0; attempt < 3; attempt++) fake.appendFaults.push(appendEnvelope('failed', 'Delta did not confirm the record', { reason: 'sync', retryable: true }))
    // Each call's delivery fails before the next call, so each failure carries a larger batch. Delivery
    // is a chain of host calls, which a loaded machine can leave unfinished after one settle.
    await $.tool.call(bash('first', 'echo first'))
    await fake.settleUntil(() => fake.appendFaults.length === 2)
    await $.tool.call(bash('second', 'echo second'))
    await fake.settleUntil(() => fake.appendFaults.length === 1)
    await $.tool.call(bash('third', 'echo third'))
    await fake.settleUntil(() => fake.appendFaults.length === 0)
    // Each failure carries a larger batch, but the user sees the reason once.
    expect(fake.logs.filter((log) => log.includes('failed (sync): Delta did not confirm the record'))).toHaveLength(1)
    const calls = fake.appendCalls
    await $.session.end(sessionEnd(fake.session))
    await fake.advance(120_000)
    expect(fake.appendCalls).toBe(calls)
    // A new session starts its backoff over rather than inheriting the old attempts.
    fake.appendFaults.push(appendEnvelope('failed', 'Delta did not confirm the record', { reason: 'sync', retryable: true }))
    await $.session.start(sessionStart)
    // Recovery is a chain of host calls, which a loaded machine can leave unfinished after one settle.
    await fake.settleUntil(() => fake.appendCalls > calls)
    expect(fake.appendCalls).toBe(calls + 1)
    await fake.advance(2000)
    // The retry delivers the queued records; wait for them to be acknowledged, as a loaded machine can
    // leave that unfinished after the advance settles.
    await fake.settleUntil(() => !(fake.binding() as { pending: unknown[] }).pending.length)
    expect(fake.appendCalls).toBe(calls + 2)
    expectStagedRecords(fake, [])
    fake.expectClean()
  })

  test('a drain that fails after its session ended cannot revive the session with a pause', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    let release!: () => void
    fake.holdStatus = new Promise<void>((resolve) => { release = resolve })
    fake.commandFault = { operation: 'status', code: 'not_visible', message: 'denied' }
    await $.tool.call(bash('in-flight', 'echo in flight'))
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    release()
    await fake.settle()
    fake.holdStatus = undefined
    fake.commandFault = undefined
    // A new session is not paused by the old one's refused check, so it delivers what was queued.
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    fake.expectClean()
  })

  test('a failure that lands after its session ended is neither retried nor shown', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const calls = fake.appendCalls
    const logs = fake.logs.length
    let release!: () => void
    fake.holdAppend = new Promise<void>((resolve) => { release = resolve })
    fake.appendFaults.push(appendEnvelope('failed', 'Delta did not confirm the record', { reason: 'sync', retryable: true }))
    await $.tool.call(bash('in-flight', 'echo in flight'))
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    fake.holdAppend = undefined
    release()
    await fake.settle()
    await fake.advance(120_000)
    expect(fake.appendCalls).toBe(calls + 1)
    expect(fake.logs.slice(logs).some((log) => log.includes("Couldn't send") || log.includes('will be retried'))).toBe(false)
    expect(fake.statuses.some((status) => status?.includes('will be retried'))).toBe(false)
    fake.expectClean()
  })

  test('a lost acknowledgment replays identical records and accepts the advanced cumulative frontier', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one'), userText('two')] })
    await $.session.start(sessionStart)
    fake.appendFaults.push({ throwAfterAccept: true })
    expect(await fake.share($)).toContain('failed')
    expect(fake.records()).toHaveLength(2)
    const accepted = new Map(fake.server.records)
    const pending = structuredClone((fake.binding() as any).pending)
    expect(pending.map((entry: any) => entry.sequence)).toEqual([1, 2])
    expect(pending.every((entry: any) => entry.files.every((path: string) => fake.files.has(path)))).toBe(true)
    expect(fake.server.shared).toBe(true)
    fake.messages = [userText('changed after lost response')]
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect((fake.binding() as any).pending).toEqual([])
    expect(fake.server.records).toEqual(accepted)
    expect(fake.exports).toBe(1)
    // Nothing remains pending: a later live row takes the next sequence.
    await $.tool.call(bash('after-replay', 'echo after replay'))
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2, 3])
    fake.expectClean()
  })

  test('a detached checkout pauses delivery until a later successful check lifts the pause it set', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    fake.server.checkout = 'detached'
    await $.tool.call(bash('while-detached', 'echo queued'))
    await fake.settle()
    expectStagedRecords(fake, [2])
    fake.server.checkout = 'attached'
    // The pause is latched: reattachment alone does not restart delivery.
    await $.tool.call(bash('still-paused', 'echo queued'))
    await fake.settle()
    expectStagedRecords(fake, [2, 3])
    // A prompt verifies the checkout again, which lifts the pause that a failed check set.
    expect((await $.prompt.submit(prompt('after reattachment'))).drop).toBeUndefined()
    await $.tool.call(bash('resumed', 'echo delivered'))
    // Delivery is a chain of host calls, which a loaded machine can leave unfinished after one settle.
    await fake.settleUntil(() => fake.records().length >= 4)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2, 3, 4])
    expectStagedRecords(fake, [])
    fake.expectClean()
  })

  test("the thread's worktree follows the session into Claude's worktree and back out", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const original = (fake.binding() as any).checkoutReference
    const worktree = `${CHECKOUT}/.claude/worktrees/feature`
    await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'enter', name: 'feature' } as never)
    await fake.settle()
    // A thread holds one worktree per Git checkout, so Claude's worktree replaces the session's.
    expect(fake.server.mount?.directory).toBe(worktree)
    expect([...fake.activeCheckouts.keys()]).toEqual([worktree])
    expect(fake.binding()).toMatchObject({
      checkout: worktree, worktreeReturn: { checkout: CHECKOUT, checkoutReference: original },
    })
    await $.tool.call(bash('in-worktree', 'echo edited'))
    await fake.settleUntil(() => fake.records().length >= 3)
    expectStagedRecords(fake, [])
    // Delta takes in the worktree before Claude removes it, and the session's checkout comes back.
    await $.tool.call({ tool: 'ExitWorktree', tool_use_id: 'exit', action: 'remove' } as never)
    await fake.settle()
    expect(fake.server.mount).toMatchObject({ directory: CHECKOUT, reference: original })
    expect([...fake.activeCheckouts.keys()]).toEqual([CHECKOUT])
    const binding = fake.binding() as any
    expect(binding).toMatchObject({ checkout: CHECKOUT, checkoutReference: original })
    expect(binding.worktreeReturn).toBeUndefined()
    await $.tool.call(bash('after-exit', 'echo back'))
    await fake.settleUntil(() => fake.records().length >= 5)
    expectStagedRecords(fake, [])
    // Delivery waits out each move, which detaches the checkout meanwhile, so sharing never pauses.
    expect(fake.logs.filter((log) => log.startsWith('Syncing paused'))).toEqual([])
    fake.expectClean()
  })

  test('a worktree removed without ExitWorktree returns the thread to the checkout it left at the next prompt', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    fake.files.set(POLICY, policy('manual', 'org-1'))
    await $.session.start(sessionStart)
    await fake.share($)
    const original = (fake.binding() as any).checkoutReference
    const worktree = `${CHECKOUT}/.claude/worktrees/feature`
    await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'enter', name: 'feature' } as never)
    await fake.settle()
    // `git worktree remove` deletes it without Claude's ExitWorktree.
    fake.worktreeDirectories.delete(worktree)
    fake.cwd = worktree
    fake.deletedDirectories.add(worktree)
    const beforeReturn = count(fake, 'detach')
    fake.files.set(POLICY, policy('manual', 'another-organization'))
    expect((await $.prompt.submit(prompt('with a mismatched return checkout'))).drop).toBeUndefined()
    expect(fake.logs.some((log) => log.includes("not to this thread's team"))).toBe(true)
    expect(count(fake, 'detach')).toBe(beforeReturn)
    fake.files.set(POLICY, policy('manual', 'org-1'))
    fake.commandFault = { operation: 'attach', message: 'temporarily unavailable', retryable: true }
    expect((await $.prompt.submit(prompt('while return attachment fails'))).drop).toBeUndefined()
    expect(fake.binding()).toMatchObject({ checkout: worktree, worktreeReturn: { checkoutReference: original } })
    expect((fake.binding() as any).checkoutReference).toBeUndefined()
    const detaches = count(fake, 'detach')
    fake.commandFault = undefined
    expect((await $.prompt.submit(prompt('after removal'))).drop).toBeUndefined()
    await fake.settle()
    expect(count(fake, 'detach')).toBe(detaches)
    expect(fake.server.mount).toMatchObject({ directory: CHECKOUT, reference: original })
    expect([...fake.activeCheckouts.keys()]).toEqual([CHECKOUT])
    const binding = fake.binding() as any
    expect(binding).toMatchObject({ checkout: CHECKOUT, checkoutReference: original })
    expect(binding.worktreeReturn).toBeUndefined()
    expect(fake.logs).toContain(`${worktree} was removed, so Delta moved this session back to ${CHECKOUT}.`)
    await $.tool.call(bash('after-return', 'echo back'))
    await fake.settleUntil(() => JSON.stringify(fake.records()).includes('echo back'))
    expectStagedRecords(fake, [])
    // Once back, later prompts leave the checkout alone.
    const attaches = count(fake, 'attach')
    expect((await $.prompt.submit(prompt('later'))).drop).toBeUndefined()
    expect(count(fake, 'attach')).toBe(attaches)
    fake.expectClean()
  })

  test('resuming after a worktree disappears restores both the return checkout and added checkouts', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const worktree = `${CHECKOUT}/.claude/worktrees/feature`
    await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'enter', name: 'feature' } as never)
    fake.checkoutRoot = '/extra'
    expect((await $.command.run(typedDelta('attach /extra'))).text).toContain('Added /extra')
    await $.session.end(sessionEnd(fake.session))
    fake.worktreeDirectories.delete(worktree)
    fake.checkoutRoot = CHECKOUT
    const mounts = count(fake, 'worktree mount')

    await $.session.start(sessionStart)
    await fake.settleUntil(() => fake.activeCheckouts.has(CHECKOUT) && fake.activeCheckouts.has('/extra'))
    expect(count(fake, 'worktree mount')).toBe(mounts + 2)
    expect(fake.binding()).toMatchObject({ checkout: CHECKOUT })
    fake.expectClean()
  })

  test('a session whose worktree was removed and repository moved shares again from where it is now', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    fake.files.set(POLICY, policy('manual', 'org-1'))
    await $.session.start(sessionStart)
    await fake.share($)
    const thread = (fake.binding() as any).thread
    const worktree = `${CHECKOUT}/.claude/worktrees/feature`
    await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'enter', name: 'feature' } as never)
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    // The worktree is removed, and the repository moved before the session resumes from its new folder.
    fake.worktreeDirectories.delete(worktree)
    fake.deletedDirectories.add(CHECKOUT)
    fake.cwd = fake.checkoutRoot = '/moved/repo'
    fake.gitCommonDir = '/moved/repo/.git'
    await $.session.start({ ...sessionStart, cwd: '/moved/repo' })
    await fake.settle()
    expect((await $.command.run(typedDelta(`detach ${worktree}`))).text)
      .toBe(`${worktree} was this session's checkout and no longer exists. Run /delta-share from the folder you work in now to sync that instead.`)
    fake.files.set('/moved/repo/.delta/settings.json', policy('manual', 'another-organization'))
    expect(await fake.share($)).toContain("not to this thread's team")
    expect(fake.binding()).toMatchObject({ thread, checkout: worktree, checkoutReference: expect.any(String) })
    fake.files.delete('/moved/repo/.delta/settings.json')

    fake.commandFault = { operation: 'worktree create', code: 'worktree_storage_failed', message: 'remote is missing git commit' }
    expect(await fake.share($)).toContain('remote is missing git commit')
    expect(fake.binding()).toMatchObject({ thread, checkout: worktree, worktreeReturn: { checkout: CHECKOUT } })
    expect((fake.binding() as any).checkoutReference).toBeUndefined()
    await $.session.end(sessionEnd(fake.session))
    await $.session.start({ ...sessionStart, cwd: '/moved/repo' })
    await fake.settle()
    expect((await $.prompt.submit(prompt('after failed attachment'))).drop).toBeUndefined()
    const detaches = count(fake, 'detach')
    fake.commandFault = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(count(fake, 'detach')).toBe(detaches)
    const binding = fake.binding() as any
    expect(binding).toMatchObject({ thread, checkout: '/moved/repo' })
    expect(binding.worktreeReturn).toBeUndefined()
    expect(fake.server.mount).toMatchObject({ thread, directory: '/moved/repo' })
    expect([...fake.activeCheckouts.keys()]).toEqual(['/moved/repo'])
    expect((await $.prompt.submit(prompt('after sharing again'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a session whose checkout is gone shares its conversation alone from a folder outside Git', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const thread = (fake.binding() as any).thread
    await $.session.end(sessionEnd(fake.session))
    fake.deletedDirectories.add(CHECKOUT)
    fake.cwd = '/projects'
    fake.outsideGit.add('/projects')
    await $.session.start({ ...sessionStart, cwd: '/projects' })
    await fake.settle()
    // The folder can come back while the audience question is open.
    fake.answerQuestion = () => { fake.deletedDirectories.delete(CHECKOUT) }
    expect(await fake.share($)).toContain(`this session syncs the checkout ${CHECKOUT}`)
    expect(fake.binding()).toMatchObject({ checkout: CHECKOUT, checkoutReference: expect.any(String) })
    expect((fake.binding() as any).neutralDirectory).toBeUndefined()
    fake.answerQuestion = undefined
    fake.deletedDirectories.add(CHECKOUT)
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    const binding = fake.binding() as any
    expect(binding).toMatchObject({ thread, neutralDirectory: '/projects' })
    expect(binding.checkout).toBeUndefined()
    expect(fake.operations()).toContain('detach')
    expect(fake.server.mount).toBeUndefined()
    expect((await $.prompt.submit(prompt('after sharing again'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a replacement checkout already added to the thread is saved only as primary', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    fake.checkoutRoot = '/extra'
    expect((await $.command.run(typedDelta('attach /extra'))).text).toContain('Added /extra')
    const [added] = (fake.binding() as any).additionalCheckouts
    const mounts = count(fake, 'worktree mount')

    fake.deletedDirectories.add(CHECKOUT)
    fake.cwd = '/extra'
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.binding()).toMatchObject({ checkout: '/extra', checkoutReference: added.reference, additionalCheckouts: [] })
    // The added checkout was first mounted before attach supplied its timeline.
    expect(count(fake, 'worktree mount')).toBe(mounts + 1)
    expect([...fake.activeCheckouts.keys()]).toEqual(['/extra'])
    fake.expectClean()
  })

  test('/delta-share refuses to move a session off its own checkout while that checkout still exists', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const attaches = count(fake, 'attach')
    fake.cwd = fake.checkoutRoot = '/another-repo'
    expect(await fake.share($))
      .toBe(`Delta didn't share this session: this session syncs the checkout ${CHECKOUT}. Run /cd ${CHECKOUT}, then /delta-share.`)
    expect(count(fake, 'attach')).toBe(attaches)
    expect(fake.binding()).toMatchObject({ checkout: CHECKOUT })
    fake.expectClean()
  })

  test('outbox collection follows durable acknowledgments and never blocks delivery', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    const directory = `${CONFIG}/delta-plugin/outbox/${fake.session}`
    fake.files.set(`${directory}/notes.json`, 'not a record')
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    const first = [...fake.files.keys()].filter((path) => /\/1-\d+\.json$/.test(path))
    // Less than a batch is acknowledged, so nothing is removed yet.
    expect(first.length).toBeGreaterThan(0)
    expect(fake.removals).toBe(0)

    // What gathered goes when the session next connects, and a removal that fails keeps the files.
    fake.failRemoval = true
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(first.every((path) => fake.files.has(path))).toBe(true)
    expect(fake.logs.some((log) => log.includes('could not be removed'))).toBe(true)

    // Sequence 2 is staged but its delivery fails, so it must survive collection.
    fake.failRemoval = false
    fake.appendOffline = true
    await $.tool.call(bash('pending', 'echo pending'))
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    const pending = [...fake.files.keys()].filter((path) => /\/2-\d+\.json$/.test(path))
    expect(first.some((path) => fake.files.has(path))).toBe(false)
    expect(pending.length).toBeGreaterThan(0)
    expect(pending.every((path) => fake.files.has(path))).toBe(true)
    expect(fake.files.get(`${directory}/notes.json`)).toBe('not a record')

    // Delivery completes while the collector is blocked and failing.
    fake.failRemoval = true
    fake.appendOffline = false
    let releaseListing!: () => void
    fake.holdOutboxListing = new Promise<void>((resolve) => { releaseListing = resolve })
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    releaseListing()
    fake.holdOutboxListing = undefined
    await fake.settle()
    fake.failRemoval = false
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect([...fake.files.keys()].filter((path) => path.startsWith(`${directory}/`))).toEqual([`${directory}/notes.json`])
    fake.expectClean()
  })

  test('delivered records are removed from the outbox a batch at a time', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    const delivered = () => fake.binding().acknowledged
    while (delivered() < OUTBOX_CLEANUP_BATCH - 1) {
      await $.tool.call(bash(`call-${delivered()}`, 'echo row'))
      await fake.settle()
    }
    expect(delivered()).toBe(OUTBOX_CLEANUP_BATCH - 1)
    expect(fake.removals).toBe(0)
    await $.tool.call(bash('fills-the-batch', 'echo row'))
    await fake.settle()
    const removals = fake.removals
    expect(removals).toBeGreaterThan(0)
    expect([...fake.files.keys()].filter((path) => path.includes(`/outbox/${fake.session}/`))).toEqual([])
    await $.tool.call(bash('next-batch', 'echo row'))
    await fake.settle()
    expect(fake.removals).toBe(removals)
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test('an acknowledgment that cannot be saved replays the exact marked record after restart', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    // Staging succeeds; only saving the server's acknowledgment fails.
    fake.failStoreSet = () => fake.server.records.has(2)
    await $.tool.call(bash('unsaved-ack', 'echo row'))
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    const second = [...fake.files.keys()].filter((path) => /\/2-\d+\.json$/.test(path))
    expect(second.length).toBeGreaterThan(0)
    const immutable = second.map((path) => fake.files.get(path)).join('')
    expect(JSON.parse(immutable).update._meta).toEqual({ delta: {
      work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
    } })
    const appendCalls = fake.appendCalls
    fake.failStoreSet = false
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.appendCalls).toBeGreaterThan(appendCalls)
    expect(fake.server.records.get(2)?.line + '\n').toBe(immutable)
    await $.tool.call(bash('after', 'echo after'))
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2, 3])
    fake.expectClean()
  })

  test('every editing call runs without waiting for Delta to capture it', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    let release!: () => void
    fake.holdCaptures = new Promise<void>((resolve) => { release = resolve })
    await $.tool.call(bash('first', 'echo first'))
    await $.tool.call(bash('second', 'echo second'))
    await fake.settleUntil(() => fake.captures.length === 4)
    release()
    await fake.settle()
    expect(fake.captures.map(([action, , toolUseId]) => [action, toolUseId]))
      .toEqual([['start', 'first'], ['stop', 'first'], ['start', 'second'], ['stop', 'second']])
    for (const [start, stop] of [fake.captures.slice(0, 2), fake.captures.slice(2)])
      expect(Number(start![3])).toBeLessThanOrEqual(Number(stop![3]))
    fake.expectClean()
  })

  test('capture uses the negotiated contract and becomes available after activation', async ($, on) => {
    const fake = fakeThreads(on)
    fake.contractRange = { min: 8, max: 10 }
    await $.session.start(sessionStart)
    await fake.share($)
    await $.tool.call(bash('old-cli', 'echo old'))
    await fake.settle()
    expect(fake.captures).toEqual([])
    expect(fake.records().some((record) => record.update?.toolCallId === 'old-cli')).toBe(true)
    fake.contractRange = { min: 8, max: 11 }
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    await $.tool.call(bash('new-cli', 'echo new'))
    await fake.settle()
    expect(fake.captures.map(([action, , id]) => [action, id])).toEqual([
      ['start', 'new-cli'], ['stop', 'new-cli'],
    ])
    fake.expectClean()
  })

  test('a failed capture process does not disable later captures', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.captureFailure = 'process stopped before answering'
    await $.tool.call(bash('failed', 'echo failed'))
    await fake.settle()
    fake.captureFailure = undefined
    await $.tool.call(bash('recovered', 'echo recovered'))
    await fake.settle()
    expect(fake.captures.map(([action, , id]) => [action, id])).toEqual([
      ['start', 'failed'], ['stop', 'failed'], ['start', 'recovered'], ['stop', 'recovered'],
    ])
    expect(fake.debugLogs.some((text) => text.includes('process stopped before answering'))).toBe(true)
    fake.expectClean()
  })
})

describe('native turns', () => {
  for (const callFirst of [true, false]) {
    test(`a remote Bash call reaches the receiver once with output (${callFirst ? 'call hook' : 'assistant row'} first)`, async ($, on) => {
      const fake = fakeThreads(on, { messages: [userText('one')] })
      await $.session.start(sessionStart)
      await fake.share($)
      await $.prompt.submit(prompt('run a command'))
      await $.turn.start(turnStart('native-tool', 'run a command'))
      await fake.settleUntil(() => fake.starts().length > 0)
      const sequence = fake.starts()[0]!
      const view = new RemoteView(fake.threadId, new MemoryLedger(fake.threadId))
      view.endSnapshot()
      const rows: PendingRow[] = []
      let consumed = 0
      const receive = async () => {
        await fake.settle()
        const records = fake.updates().filter((record) => record.update?.toolCallId === 'remote-bash')
        for (const record of records.slice(consumed)) {
          expect(record.turnSequence).toBe(sequence)
          const previous = view.items.get('remote-bash')
          const content = { ...previous?.content, ...record.update }
          view.upsert(remoteItem('', { id: 'remote-bash', kind: 'tool_call', content,
            open: content.status !== 'completed' && content.status !== 'failed' }))
          await addRows(view, {
            append: async (row) => { rows.push(row); return {} },
            held: () => false, current: () => true,
            announce: () => {}, debug: () => {}, fail: (reason) => { throw new Error(reason) },
          })
        }
        consumed = records.length
      }
      const assistant = async () => {
        await $.session.append({ door: 'response', uuid: 'assistant-tool',
          message: { type: 'assistant', role: 'assistant', content: [
            { type: 'tool_use', id: 'remote-bash', name: 'Bash', input: { command: 'echo output' } },
          ] } } as never)
        await receive()
      }
      const call = async () => {
        await $.tool.call(bash('remote-bash', 'echo output'))
        await receive()
      }
      if (callFirst) { await call(); await assistant() }
      else { await assistant(); await call() }
      expect(rows).toHaveLength(0)
      await $.session.append({ door: 'tool-result', uuid: 'result-tool',
        message: { type: 'user', role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'remote-bash', content: 'tool output' },
        ] } } as never)
      await receive()
      expect(consumed).toBe(3)
      const lifecycle = fake.updates().filter((record) => record.update?.toolCallId === 'remote-bash')
      expect(lifecycle.map((record) => [record.update?.toolCallId, record.update?._meta])).toEqual([
        ['remote-bash', { delta: {
          work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
        } }],
        ['remote-bash', { delta: {
          work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
        } }],
        ['remote-bash', { delta: {
          work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
        } }],
      ])
      expect(rows).toHaveLength(1)
      expect(rows[0]!.text).toContain('tool call echo output (completed)')
      expect(rows[0]!.text).toContain('tool output')
      expect(rows[0]!.text).not.toContain('changed an earlier')
      expect(view.items.get('remote-bash')!.content.content).toEqual([
        { type: 'content', content: { type: 'text', text: 'tool output' } },
      ])
      view.upsert({ ...view.items.get('remote-bash')!, content: {
        ...view.items.get('remote-bash')!.content, rawOutput: 'genuinely edited output',
      } })
      expect((await view.nextRow())!.text).toContain('changed an earlier tool call echo output')
      await $.turn.complete(turnComplete('native-tool'))
      await fake.settle()
      fake.expectClean()
    })
  }

  test('stopped tools never publish model-only instructions, regardless of result arrival order', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const output = 'Error: Exit code 137\n[Request interrupted by user for tool use]\nready'
    fake.toolResult = { result: output, isError: true }
    const context = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands."
    const _meta = { delta: {
      work_origin: 'external_agent', interaction_surface: 'cli', activity_kind: 'tool_call',
    } }
    for (const callFirst of [true, false]) {
      const id = callFirst ? 'call-first' : 'row-first'
      const command = 'run until stopped'
      await $.prompt.submit(prompt(command))
      await $.turn.start(turnStart(id, command))
      await fake.settleUntil(() => fake.starts().length === (callFirst ? 1 : 2))
      await $.session.append({ door: 'response', uuid: `assistant-${id}`,
        message: { type: 'assistant', role: 'assistant', content: [
          { type: 'tool_use', id, name: 'Bash', input: { command } },
        ] } } as never)
      await fake.settle()
      if (callFirst) await $.tool.call(bash(id, command))
      const message = { type: 'user', role: 'user', content: [
        { type: 'tool_result', tool_use_id: id, is_error: true, content: context },
      ] }
      const stored = await $.session.append({
        door: 'tool-result', uuid: `result-${id}`, message,
      } as never)
      expect(stored.message).toEqual(message)
      await fake.settle()
      if (!callFirst) await $.tool.call(bash(id, command))
      await $.turn.complete(turnComplete(id, 'aborted'))
      await fake.settle()
      const result = {
        sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed',
        rawOutput: output, content: [{ type: 'content', content: { type: 'text', text: output } }], _meta,
      }
      expect(fake.updates().filter((record) => record.update?.toolCallId === id)
        .map((record) => record.update)).toEqual([
        {
          sessionUpdate: 'tool_call_update', toolCallId: id, name: 'Bash', title: command,
          kind: 'execute', status: 'in_progress', rawInput: { command }, _meta,
        },
        callFirst ? {
          ...result, status: 'in_progress', name: 'Bash', title: command, kind: 'execute',
        } : {
          sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', rawOutput: 'Tool failed.',
          content: [{ type: 'content', content: { type: 'text', text: 'Tool failed.' } }], _meta,
        },
        result,
      ])
    }
    fake.expectClean()
  })

  test('a queued own finish does not block a new prompt', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-first'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const first = fake.starts()[0]!
    let release!: () => void
    fake.holdAppend = new Promise<void>((resolve) => { release = resolve })
    const completion = $.turn.complete(turnComplete('native-first'))
    await fake.settle()
    expect(fake.finishes()).toEqual([])
    expect((await $.prompt.submit(prompt('next before idle replicates'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-second'))
    await fake.settle()
    fake.holdAppend = undefined
    release()
    await completion
    await fake.settleUntil(() => fake.starts().length > 1)
    const second = fake.starts()[1]!
    expect(fake.finishes()).toEqual([first])
    const idle = fake.records().find((record) => record.update?.state === 'idle')!
    expect(idle.sequence).toBeLessThan(second)
    expect((fake.binding() as any).execution).toMatchObject({ sequence: second })
    await $.turn.complete(turnComplete('native-second'))
    await fake.settle()
    expect(fake.logs.some((log) => log.includes('agent is working'))).toBe(false)
    fake.expectClean()
  })

  test('a local prompt takes over a running remote turn, and rows wait for its turn', { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.turn('running', ADA, 'remote-turn')
    await fake.settle()
    expect(await drawBandText($)).toContain("Ada's agent")
    expect((await $.prompt.submit(prompt('take over'))).drop).toBeUndefined()
    // Arriving after the prompt entered, this row would otherwise land inside the new turn.
    fake.upsert(remoteItem('Late remote note', { id: 'late' }))
    await fake.settle()
    expect(fake.rows).toEqual([])
    await $.turn.start(turnStart('native-takeover'))
    await fake.settle()
    // The start is staged and delivered like a native send; Delta's arbitration supersedes the remote turn.
    const [sequence] = fake.starts()
    expect(fake.records().find((record) => record.sequence === sequence)?.turnSequence).toBe(sequence)
    fake.live()!.frame(cliFixture('producerTurn', { sequence, status: 'running' }))
    fake.turn('running', { user_id: 'user-me', name: 'Me' }, `producer-turn-${sequence}`)
    await fake.settle()
    expect(fake.aborts).toEqual([])
    // The takeover returns the band to this session's own turn, which Claude's own spinner already
    // shows; no transcript notice is written.
    expect(await drawBandText($)).not.toContain("Ada's agent")
    expect(await drawBandText($)).toContain(LIVE)
    expect(fake.logs.some((log) => log.includes('finished its turn') || log.startsWith('Me'))).toBe(false)
    expect(fake.rows).toEqual([])
    await $.turn.complete(turnComplete('native-takeover'))
    await fake.settle()
    // Completion releases the held row without awaiting its draw, so the host's redraw draws it.
    await drawReady($, fake)
    expectOfferedItems(fake, ['late'])
    expect(fake.logs.some((log) => log.includes('finished its turn') || log.startsWith('Me'))).toBe(false)
    fake.expectClean()
  })

  test('completion delivers its finish before the hook returns, so a host that exits right after a reply still records it', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('last turn before exit'))
    await $.turn.start(turnStart('native-last'))
    await fake.settle()
    await $.turn.complete(turnComplete('native-last'))
    await fake.settle()
    // The hook awaited delivery, so the idle finish reached the thread before it returned and a
    // host that exits now has still delivered it.
    expect(fake.finishes()).toEqual(fake.starts())
    expect((fake.binding() as any).execution).toBeUndefined()
    expect((fake.binding() as any).pending).toEqual([])
    fake.expectClean()
  })

  test('a completion whose append outlasts the budget returns and leaves delivery to the outbox', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-a', 'first'))
    await $.tool.call(bash('tool-a', 'echo a'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const first = fake.starts()[0]!
    // Hold the append as an upload that outlasts the hook's budget, which is what Claude kills a
    // completion hook on.
    let release!: () => void
    fake.holdAppend = new Promise<void>((resolve) => { release = resolve })
    let returned = false
    const completion = $.turn.complete(turnComplete('native-a')).then(() => { returned = true })
    await fake.settle()
    // The hook waits for its finish within the budget before giving up on the append.
    expect(returned).toBe(false)
    // The next turn starts and produces output while that delivery is still held.
    expect((await $.prompt.submit(prompt('second'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-b', 'second'))
    await $.tool.call(bash('tool-b', 'echo b'))
    await fake.settle()
    // Delivery is still held, so read the durable outbox: the next turn's start and its output are
    // already recorded and correlated, and the held finish is still queued behind them.
    const { pending } = fake.binding() as { pending: { files: string[] }[] }
    const staged = pending.map((entry) => JSON.parse(fake.files.get(entry.files[0]!)!))
    const startB = staged.find((record) => record.update?.sessionUpdate === 'state_update'
      && record.update.state === 'running' && record.sequence > first)!
    expect(startB.turnSequence).toBe(startB.sequence)
    const tapped = staged.find((record) => JSON.stringify(record).includes('tool-b'))!
    expect(tapped.turnSequence).toBe(startB.sequence)
    expect(staged.some((record) => record.update?.state === 'idle' && record.turnSequence === first)).toBe(true)
    // Past the budget the hook returns and the outbox keeps draining in the background.
    await fake.advance(5_001)
    await fake.settle()
    expect(returned).toBe(true)
    release()
    await completion
    await fake.settle()
    expect(fake.finishes()).toEqual([first])
    fake.expectClean()
  })

  test("output whose turn's start is still staging waits for that start", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-a', 'first'))
    await $.turn.complete(turnComplete('native-a'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const first = fake.starts()[0]!
    expect((await $.prompt.submit(prompt('second'))).drop).toBeUndefined()
    // `turn.start` fixes this turn's local identity before its scoped start record is durable.
    // Hold that write, so output is produced while the start it belongs to is still staging.
    let releaseStore!: () => void
    const held = new Promise<void>((resolve) => { releaseStore = resolve })
    fake.holdStoreGet = (key) => {
      if (key !== `session:${fake.session}`) return
      fake.holdStoreGet = undefined
      return held
    }
    const starting = $.turn.start(turnStart('native-b', 'second'))
    await fake.settle()
    const tool = $.tool.call(bash('tool-b', 'echo b'))
    await fake.settle()
    // Nothing is recorded yet: the row waits for its own turn instead of naming the finished one.
    expect(fake.updates().some((record) => JSON.stringify(record).includes('tool-b'))).toBe(false)
    releaseStore()
    await starting
    await tool
    await fake.settleUntil(() => fake.starts().length > 1)
    const second = fake.starts()[1]!
    const tapped = fake.updates().find((record) => JSON.stringify(record).includes('tool-b'))!
    expect(tapped.turnSequence).toBe(second)
    expect(second).toBeGreaterThan(first)
    await $.turn.complete(turnComplete('native-b'))
    await fake.settle()
    expect(fake.finishes()).toEqual([first, second])
    fake.expectClean()
  })

  test('late and subagent completions cannot close a newer main turn', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-old'))
    await fake.settleUntil(() => fake.starts().length === 1)
    const first = fake.starts()[0]!
    await $.turn.start(turnStart('native-new'))
    await fake.settleUntil(() => fake.starts().length === 2)
    const second = fake.starts()[1]!
    // Claude 2.1.299+ raises turn.start for a child agent's own loop, carrying `agentId` on it and
    // on its turn.complete. Neither may bind this session's turn, so the main turn keeps running.
    await $.turn.start({ ...turnStart('child'), agentId: 'child-agent' })
    await $.turn.complete({ ...turnComplete('child'), agentId: 'child-agent' })
    await $.session.append({ door: 'response', uuid: 'child-message', agentId: 'child-agent',
      message: { type: 'assistant', role: 'assistant', content: [
        { type: 'text', text: 'child output' },
        { type: 'tool_use', id: 'tool-child', name: 'Bash', input: { command: 'echo child' } },
      ] } } as never)
    await $.tool.call({ ...bash('tool-child', 'echo child'), agentId: 'child-agent' } as never)
    await $.tool.call(bash('tool-main', 'echo main'))
    await fake.settle()
    expect(fake.starts()).toEqual([first, second])
    expect(JSON.stringify(fake.records())).not.toContain('child output')
    expect(JSON.stringify(fake.records())).not.toContain('tool-child')
    // This turn's output names the main sequence the child's turn never took over.
    expect(fake.updates().find((record) => record.update?.toolCallId === 'tool-main')?.turnSequence)
      .toBe(second)
    await $.turn.complete({ ...turnComplete('native-new'), agentId: 'subagent' })
    await $.turn.complete(turnComplete('native-old'))
    await fake.settle()
    expect(fake.finishes()).toEqual([first])
    expect((fake.binding() as any).execution)
      .toMatchObject({ sequence: second, turnId: 'native-new' })
    await $.turn.complete(turnComplete('native-new'))
    await fake.settle()
    expect(fake.finishes()).toEqual([first, second])
    fake.expectClean()
  })

  test('live turns report the installed plugin version and only confirmed finish reasons', async ($, on) => {
    const fake = fakeThreads(on)
    fake.pluginVersion = '0.2.3'
    await $.session.start(sessionStart)
    await fake.share($)
    for (const [reason, expected] of [
      ['answer', 'end_turn'], ['aborted', 'cancelled'], ['refusal', 'refusal'], ['error', 'error'],
    ] as const) {
      await $.turn.start(turnStart(reason))
      await fake.settle()
      await $.turn.complete({ ...turnComplete(reason), reason, isAborted: reason === 'aborted' } as never)
      await fake.settle()
      const start = fake.records().find((record) => record.sequence === fake.starts().at(-1))
      expect(start?.update).toEqual({
        sessionUpdate: 'state_update', state: 'running',
        _meta: { delta: { producer_version: '0.2.3' } },
      })
      const finish = fake.records().find((record) =>
        record.update?.sessionUpdate === 'state_update' && record.update.state === 'idle' &&
        record.turnSequence === start?.sequence)
      expect(finish?.update).toEqual({
        sessionUpdate: 'state_update', state: 'idle', stopReason: expected,
        ...reason === 'error' ? { error: { code: -32603, message: 'External producer reported an error' } } : {},
      })
    }
    await $.turn.start(turnStart('interrupted'))
    await fake.settle()
    await $.turn.start(turnStart('replacement'))
    await fake.settle()
    const recovered = fake.records().find((record) =>
      record.update?.sessionUpdate === 'state_update' && record.update.state === 'idle' &&
      record.turnSequence === fake.starts().at(-2))
    expect(recovered?.update).toEqual({ sessionUpdate: 'state_update', state: 'idle' })
    fake.pluginVersion = '/private-version'
    await $.turn.start(turnStart('unknown-version'))
    await fake.settle()
    const unknown = fake.records().find((record) => record.sequence === fake.starts().at(-1))
    expect(unknown?.update).toEqual({ sessionUpdate: 'state_update', state: 'running' })
    for (const operation of ['create', 'share', 'append']) {
      const calls = fake.cliIntegrations.filter((call) => call.operation === operation)
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.every((call) => call.integration === 'claude_code')).toBe(true)
    }
    fake.expectClean()
  })

  for (const [flag, location] of [
    ['true', 'remote'], ['false', 'local'], [undefined, undefined],
  ] as const)
    test(`execution location follows only an explicit Claude host flag (${flag ?? 'missing'})`, async ($, on) => {
      const fake = fakeThreads(on, { env: flag ? { CLAUDE_CODE_REMOTE: flag } : {} })
      await $.session.start(sessionStart)
      await fake.share($)
      await $.turn.start(turnStart('host-context'))
      await fake.settle()
      const start = fake.records().find((record) => record.sequence === fake.starts().at(-1))
      expect(start?.update).toEqual({
        sessionUpdate: 'state_update', state: 'running',
        _meta: { delta: {
          producer_version: '0.1.1',
          ...location ? { execution_location: location } : {},
        } },
      })
      fake.expectClean()
    })

  for (const failure of ['write'] as const)
    test(`a failed durable start ${failure} aborts its local ID without publishing a partial start`, async ($, on) => {
      const fake = fakeThreads(on)
      await $.session.start(sessionStart)
      await fake.share($)
      await $.prompt.submit(prompt('cannot save'))
      if (failure === 'write') fake.failWrite = true
      else fake.failStoreSet = true
      await $.turn.start(turnStart('native-unsaved'))
      await fake.settle()
      expect(fake.aborts).toEqual(['native-unsaved'])
      expect(fake.starts()).toEqual([])
      expect((fake.binding() as any).next).toBe(1)
      expect(fake.statuses.some((status) => status?.includes('sharing paused'))).toBe(true)
      fake.expectClean()
    })

  test('live capture failure cancels the exact local turn even when the store is unavailable', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('capture'))
    await $.turn.start(turnStart('native-capture'))
    await fake.settle()
    fake.failStoreSet = true
    await $.tool.call(bash('failed-capture', 'echo captured'))
    await fake.settle()
    expect(fake.aborts).toEqual(['native-capture'])
    expect((await $.prompt.submit(prompt('blocked'))).drop).toBeDefined()
    fake.expectClean()
  })

  test('restart delivers a queued abandoned start and its matching finish without aborting a saved Claude ID', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    await seedPending(fake, [
      { schemaVersion: 1, sequence: 1, turnSequence: 1, update: { sessionUpdate: 'state_update', state: 'running' } },
    ], { sequence: 1, turnId: 'old-process-id' })
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.starts()).toEqual([1])
    expect(fake.finishes()).toEqual([1])
    expect(fake.aborts).toEqual([])
    expect(fake.binding()).toMatchObject({ next: 3, pending: [] })
    fake.expectClean()
  })

  test('a malformed lifecycle receipt leaves its pending start unchanged without blocking entry', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.appendFaults.push({ ack: (ack) => {
      fake.appendOffline = true
      return { ...ack, turn_sequence: undefined }
    } })
    expect((await $.prompt.submit(prompt('no receipt needed'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-pending'))
    await fake.settle()
    let saved = fake.binding() as any
    expect(saved.execution).toMatchObject({ sequence: 1, turnId: 'native-pending' })
    expect(saved.pending.map((entry: any) => entry.sequence)).toEqual([1])
    const file = saved.pending[0].files[0]
    const immutable = fake.files.get(file)
    expect(fake.entered).toHaveLength(1)
    await $.turn.complete(turnComplete('native-pending'))
    await fake.settle()
    expect(fake.files.get(file)).toBe(immutable)
    fake.appendOffline = false
    await fake.share($)
    await fake.settle()
    saved = fake.binding() as any
    expect(saved.pending).toEqual([])
    expect(saved.execution).toBeUndefined()
    expect(fake.starts()).toEqual([1])
    expect(fake.finishes()).toEqual([1])
    fake.expectClean()
  })

  test('a malformed finish receipt and failed durable retry retain the immutable pending finish', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('owned'))
    await $.turn.start(turnStart('native-wrong-end', 'owned'))
    await fake.settle()
    fake.appendFaults.push({ ack: (ack) => ({ ...ack, operation: 'turn_ended' }) })
    await $.turn.complete(turnComplete('native-wrong-end'))
    await fake.settle()
    let saved = fake.binding() as any
    expect(saved.execution).toBeUndefined()
    expect(saved.pending.map((entry: any) => entry.sequence)).toEqual([2])
    const file = saved.pending[0].files[0]
    const immutable = fake.files.get(file)
    fake.failStoreSet = () => (fake.binding() as any).pending.length === 1
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.files.get(file)).toBe(immutable)
    expect((fake.binding() as any).pending).toHaveLength(1)
    fake.failStoreSet = false
    await fake.share($)
    await fake.settle()
    saved = fake.binding() as any
    expect(saved.execution).toBeUndefined()
    expect(saved.pending).toEqual([])
    expect(fake.finishes()).toEqual([1])
    fake.expectClean()
  })

  for (const patch of [{ schemaVersion: 2 }] as (Record<string, unknown> | string)[]) test(`malformed saved control ${JSON.stringify(patch)} is not translated or discarded`, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // Raw journals get a matching digest, so duplicate-key rejection cannot rely on tamper detection.
    await seedPending(fake, [typeof patch === 'string' ? patch
      : { schemaVersion: 1, sequence: 1, turn: { action: 'claim' }, ...patch }])
    // The manifest's sequence remains 1, even when the saved envelope disagrees; a resume clears
    // the end marker, so it is not part of the preserved binding.
    const before = structuredClone(fake.binding()) as any
    delete before.endedAt
    const records = () => [...fake.files].filter(([path]) => path.includes('/outbox/'))
    const files = records()
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.binding()).toEqual(before)
    expect(records()).toEqual(files)
    expect(fake.records()).toEqual([])
    expect(fake.operations()).not.toContain('append')
    expect(fake.statuses.some((status) => status?.includes('invalid pending record'))).toBe(true)
    fake.expectClean()
  })

  test('a prompt enters without delivery permission; actual start binds lifecycle before output', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    fake.appendOffline = true
    const result = await $.prompt.submit(prompt('build it'))
    expect(result.drop).toBeUndefined()
    expect(fake.starts()).toEqual([])
    expect(fake.entered).toHaveLength(1)
    await $.turn.start(turnStart('native-1', 'build it'))
    const saved = fake.binding() as any
    const sequence = saved.execution.sequence
    expect(saved.execution.turnId).toBe('native-1')
    const start = JSON.parse(fake.files.get(saved.pending[0].files[0])!)
    expect(start).toEqual({
      schemaVersion: 1, sequence, turnSequence: sequence,
      update: {
        sessionUpdate: 'state_update', state: 'running',
        _meta: { delta: { producer_version: '0.1.1' } },
      },
    })
    // Steering uses local lifecycle even while the start is undelivered.
    const steering = await $.prompt.submit(prompt('also test it', 'native-1'))
    expect(steering.drop).toBeUndefined()
    await $.tool.call(bash('tool-1', 'make'))
    await $.tool.call(bash('tool-2', 'make test'))
    await $.turn.complete(turnComplete('native-1'))
    await fake.settle()
    fake.appendOffline = false
    await fake.share($)
    await fake.settle()

    const records = fake.records()
    const output = records.filter((record) => record.update?.sessionUpdate === 'tool_call_update')
    expect(output).toHaveLength(2)
    expect(output.every((record) => record.turnSequence === sequence)).toBe(true)
    expect(fake.finishes()).toEqual([sequence])
    const end = records.find((record) => record.update?.state === 'idle')!
    expect(end.sequence).toBeGreaterThan(Math.max(...output.map((record) => record.sequence)))
    expect(fake.aborts).toEqual([])
    fake.expectClean()
  })

  test('a raced busy start is observed independently of snapshots and cancels only its local ID', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    // Catch-up looked idle; another producer begins before our actual turn.start.
    expect((await $.prompt.submit(prompt('raced'))).drop).toBeUndefined()
    fake.appendFaults.push({ disposition: 'fenced', frames: [cliFixture('producerTurn', { sequence: 2, status: 'superseded' })] })
    await $.turn.start(turnStart('native-raced'))
    await fake.settle()
    const [sequence] = fake.starts()
    expect(fake.records().find((record) => record.sequence === sequence)?.turnSequence).toBe(sequence)
    expect(fake.aborts).toEqual(['native-raced'])
    expect(fake.finishes()).toEqual([sequence])
    fake.releaseRemote()
    fake.refusePrompt = 'another hook refused'
    expect((await $.prompt.submit(prompt('refused below'))).drop).toBe('another hook refused')
    await fake.settle()
    expect(fake.starts()).toEqual([sequence])
    fake.expectClean()
  })

  test('ownership loss aborts exactly the bound native turn and fences its later output', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('long task'))
    await $.turn.start(turnStart('native-lost', 'long task'))
    await $.tool.call(bash('before-loss', 'echo before loss'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const sequence = fake.starts()[0]!
    // A stale event for another turn is not this turn's loss.
    fake.live()!.frame({ type: 'producer.turn', sequence: sequence + 100, status: 'superseded' })
    await fake.settle()
    expect(fake.aborts).toEqual([])
    fake.supersede()
    await fake.settle()
    expect(fake.aborts).toEqual(['native-lost'])
    await $.tool.call(bash('after-loss', 'echo written after loss'))
    await $.turn.complete(turnComplete('native-lost', 'aborted'))
    await fake.settle()
    expect(fake.aborts).toEqual(['native-lost'])
    for (const record of fake.updates().filter((record) => record.sequence > sequence))
      expect(record.turnSequence).toBe(sequence)
    expect(fake.entered).toHaveLength(1)
    fake.expectClean()
  })

  test('a fenced receipt for the running turn aborts exactly that Claude turn with a notice', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('contested'))
    await $.turn.start(turnStart('native-fenced', 'contested'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const sequence = fake.starts()[0]!
    // Delta already superseded this turn, so the next record we send comes back fenced.
    fake.appendFaults.push({ disposition: 'fenced' })
    await $.tool.call(bash('late', 'echo contested'))
    await fake.settle()
    expect(fake.aborts).toEqual(['native-fenced'])
    expect(fake.logs.filter((log) => log.includes('stopped Claude turn native-fenced'))).toHaveLength(1)
    expect((fake.binding() as any).execution).toBeUndefined()
    // The stop still writes the turn's finish once the abort completes.
    await $.turn.complete(turnComplete('native-fenced', 'aborted'))
    await fake.settle()
    expect(fake.aborts).toEqual(['native-fenced'])
    expect(fake.finishes()).toContain(sequence)
    fake.expectClean()
  })

  test("a fenced receipt for an earlier turn's late output leaves the running turn alone", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-earlier', 'first'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const first = fake.starts()[0]!
    let releaseTool!: () => void
    fake.holdTool = new Promise<void>((resolve) => { releaseTool = resolve })
    const tool = $.tool.call(bash('slow-tool', 'sleep'))
    await fake.settle()
    fake.supersede()
    await fake.settle()
    expect(fake.aborts).toEqual(['native-earlier'])
    await $.turn.complete(turnComplete('native-earlier', 'aborted'))
    fake.releaseRemote()
    fake.holdTool = undefined

    expect((await $.prompt.submit(prompt('second'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-later', 'second'))
    await fake.settleUntil(() => fake.starts().length > 1)
    const second = fake.starts()[1]!
    // The late output keeps the earlier turn's sequence, so its fence must not touch the running one.
    fake.appendFaults.push({ disposition: 'fenced' })
    releaseTool()
    await tool
    await fake.settle()
    const late = fake.updates().filter((record) => JSON.stringify(record).includes('slow-tool'))
    expect(late.every((record) => record.turnSequence === first)).toBe(true)
    expect(fake.aborts).toEqual(['native-earlier'])
    expect((fake.binding() as any).execution).toMatchObject({ sequence: second, turnId: 'native-later' })
    await $.turn.complete(turnComplete('native-later'))
    await fake.settle()
    expect(fake.finishes()).toContain(second)
    fake.expectClean()
  })

  test('a watch supersession and a fenced receipt for the same turn abort it once', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('contested'))
    await $.turn.start(turnStart('native-contested', 'contested'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const sequence = fake.starts()[0]!
    // Both signals name the same turn: the watcher's supersession and the outbox's fence.
    fake.appendFaults.push({ disposition: 'fenced' })
    const tool = $.tool.call(bash('late', 'echo contested'))
    fake.supersede()
    await fake.settle()
    await tool
    await fake.settle()
    expect(fake.aborts).toEqual(['native-contested'])
    expect(fake.logs.filter((log) => log.includes('stopped Claude turn native-contested'))).toHaveLength(1)
    expect(fake.finishes()).toContain(sequence)
    await $.turn.complete(turnComplete('native-contested', 'aborted'))
    await fake.settle()
    expect(fake.aborts).toEqual(['native-contested'])
    fake.expectClean()
  })

  test('an observer loss queued across session end cannot write or abort the restarted execution', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('owned'))
    await $.turn.start(turnStart('native-queued-loss', 'owned'))
    await fake.settle()
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    fake.holdStoreGet = (key) => {
      if (key !== `session:${fake.session}`) return
      fake.holdStoreGet = undefined
      entered()
      return held
    }
    fake.live()!.frame({ type: 'producer.turn', sequence: fake.starts()[0], status: 'superseded' })
    await waiting
    await $.session.end(sessionEnd(fake.session))
    const restarting = $.session.start(sessionStart)
    release()
    await restarting
    await fake.settle()
    expect(fake.aborts).toEqual([])
    expect((fake.binding() as any).execution).toBeUndefined()
    expect(fake.finishes()).toEqual(fake.starts())
    expect(JSON.stringify(await $.ui.render(abovePrompt))).toContain(LIVE)
    await $.turn.complete(turnComplete('native-queued-loss'))
    fake.expectClean()
  })

  test('completion finishes its lifecycle without waiting for an unresolved tool callback', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-done', 'first'))
    await $.tool.call(bash('settled-tool', 'echo settled'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const sequence = fake.starts()[0]!
    let releaseTool!: () => void
    fake.holdTool = new Promise<void>((resolve) => { releaseTool = resolve })
    const tool = $.tool.call(bash('straggler', 'sleep'))
    await fake.settle()
    fake.holdTool = undefined
    await $.turn.complete(turnComplete('native-done'))
    await fake.settle()
    expect(fake.finishes()).toEqual([sequence])
    const settled = fake.updates().find((record) => JSON.stringify(record).includes('settled-tool'))!
    const end = fake.records().find((record) => record.update?.state === 'idle')!
    expect(settled.sequence).toBeLessThan(end.sequence)

    expect((await $.prompt.submit(prompt('second'))).drop).toBeUndefined()
    releaseTool()
    await tool
    await fake.settle()
    const late = fake.updates().filter((record) => JSON.stringify(record).includes('straggler'))
    expect(late).toHaveLength(1)
    expect(late.every((record) => record.turnSequence === sequence)).toBe(true)
    fake.expectClean()
  })

  test('late tool output keeps the sequence captured by its own turn', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('first'))
    await $.turn.start(turnStart('native-a', 'first'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const first = fake.starts()[0]!
    let releaseTool!: () => void
    fake.holdTool = new Promise<void>((resolve) => { releaseTool = resolve })
    const tool = $.tool.call(bash('slow-tool', 'sleep'))
    await fake.settle()
    fake.supersede()
    await fake.settle()
    expect(fake.aborts).toEqual(['native-a'])
    await $.turn.complete(turnComplete('native-a', 'aborted'))
    fake.releaseRemote()
    fake.holdTool = undefined

    expect((await $.prompt.submit(prompt('second'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-b', 'second'))
    releaseTool()
    await tool
    await fake.settleUntil(() => fake.starts().length > 1)
    const second = fake.starts()[1]!
    const late = fake.updates().filter((record) => JSON.stringify(record).includes('slow-tool'))
    expect(late).toHaveLength(1)
    expect(late.every((record) => record.turnSequence === first)).toBe(true)
    expect(fake.updates().some((record) => record.turnSequence === second && JSON.stringify(record).includes('slow-tool'))).toBe(false)
    await $.turn.complete(turnComplete('native-b'))
    await fake.settle()
    expect(fake.finishes()).toContain(second)
    expect(fake.aborts).toEqual(['native-a'])
    fake.expectClean()
  })
})

describe('the watch', () => {
  for (const [name, change] of [
    ['lost acknowledged history', (fake: ReturnType<typeof fakeThreads>) => { fake.server.next = 1 }],
  ] as const) test(`readiness with ${name} fails closed without reset or reimport`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one'), userText('two')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    change(fake)
    const appends = fake.appendCalls
    const ledger = new Map(fake.server.records)
    await $.session.start(sessionStart)
    await fake.settle()
    await $.tool.call(bash('queued', 'echo queued while mismatched'))
    await fake.settle()
    expect(fake.appendCalls).toBe(appends)
    expect(fake.server.records).toEqual(ledger)
    expect(fake.exports).toBe(1)
    const submitted = await $.prompt.submit(prompt('continue'))
    expect(submitted.drop).toBeDefined()
    expect(fake.entered).toEqual([])
    // Explicit sharing is not a reset either.
    expect(await fake.share($)).toContain('failed')
    expect(fake.appendCalls).toBe(appends)
    expect(fake.exports).toBe(1)
    fake.expectClean()
  })

  test('unavailable inspection pauses participation and preserves binding and pending files across resume', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const original = structuredClone(fake.binding() as any)
    const commands = fake.operations().length
    const worktrees = { status: 'unavailable',
      error: { code: 'failed', reason: 'storage', message: 'Attachment storage cannot be read' } }
    fake.statusPatch = { worktrees }
    await $.tool.call(bash('inspection-pending', 'echo queued'))
    await fake.settle()
    const saved = structuredClone(fake.binding() as any)
    expect(saved).toMatchObject({
      thread: original.thread, checkout: original.checkout, checkoutReference: original.checkoutReference,
      next: original.next + 1, pending: [{ sequence: original.next }],
    })
    const files = new Map<string, string>(saved.pending[0].files.map((path: string) => [path, fake.files.get(path)]))
    expect([...files.values()].join('')).toContain('inspection-pending')
    expect((await $.prompt.submit(prompt('unsafe inspection'))).drop).toBeDefined()
    expect(fake.logs.some((log) => log.includes(worktrees.error.code))).toBe(true)
    expect(fake.records()).toHaveLength(1)
    expect(fake.binding()).toEqual(saved)
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect((await $.prompt.submit(prompt('still unavailable'))).drop).toBeDefined()
    expect(fake.binding()).toEqual(saved)
    for (const [path, contents] of files) expect(fake.files.get(path)).toBe(contents)
    expectNoSetupCommands(fake, commands)
    expect(fake.records()).toHaveLength(1)
    await $.session.end(sessionEnd(fake.session))
    fake.statusPatch = undefined
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.records()).toHaveLength(2)
    expect(fake.server.records.get(original.next)?.line + '\n').toBe([...files.values()].join(''))
    expect((fake.binding() as any).pending).toEqual([])
    fake.expectClean()
  })

  test("a status check that cannot reach Delta neither stops a shared session's delivery nor latches a pause", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    // A registered thread's status fails while Delta is unreachable; the records still go out,
    // acknowledged locally, and the checkout is checked again once the server answers.
    fake.commandFault = { operation: 'status', code: 'app_unavailable', message: 'Cannot reach Delta' }
    await $.tool.call(bash('while-offline', 'echo queued'))
    await fake.settle()
    expect(fake.records().map((record) => record.sequence)).toEqual([1, 2])
    expectStagedRecords(fake, [])
    fake.commandFault = undefined
    expect((await $.prompt.submit(prompt('proceeds'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a shared session whose own checkout Delta stopped syncing keeps taking prompts and delivers once it is ready', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const binding = fake.binding() as any
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    const mounted = mounts()
    const inactive = { reference: binding.checkoutReference, checkouts: [{ directory: binding.checkout, state: 'inactive', active: false }] }
    fake.statusPatch = { worktrees: { status: 'available', items: [inactive] } }
    await $.tool.call(bash('while-inactive', 'echo queued'))
    await fake.settle()
    expect(fake.records()).toHaveLength(1)
    const notice = 'Syncing interrupted. Reconnecting…'
    expect(fake.logs.filter((log) => log.startsWith('Syncing'))).toEqual([notice])
    // Delta still lists the checkout, so the mount command that no longer syncs it was ended and the
    // checkout mounted again, without waiting for a prompt. Prompts and turns go on meanwhile, and
    // their records queue.
    expect(mounts()).toBe(mounted + 1)
    expect((await $.prompt.submit(prompt('keeps working'))).drop).toBeUndefined()
    await $.turn.start(turnStart('unsynced', 'keeps working'))
    await fake.settle()
    await $.turn.complete(turnComplete('unsynced'))
    await fake.settle()
    expect(fake.aborts).toEqual([])
    expect(fake.records()).toHaveLength(1)
    expect(fake.logs.filter((log) => log.startsWith('Syncing'))).toEqual([notice])
    // Mounting again did not help, and it is not tried again while that mount runs.
    expect(mounts()).toBe(mounted + 1)
    // The next prompt finds the checkout ready, and everything queued goes out.
    fake.statusPatch = undefined
    expect((await $.prompt.submit(prompt('ready again'))).drop).toBeUndefined()
    await $.turn.start(turnStart('synced', 'ready again'))
    await fake.settle()
    expect((fake.binding() as any).pending).toEqual([])
    expect(fake.records().length).toBeGreaterThan(1)
    expect(fake.logs.filter((log) => log.startsWith('Syncing'))).toEqual([notice, 'Syncing resumed.'])
    fake.expectClean()
  })

  test('after Delta restarts, the watcher mounts the stopped checkout again and syncing resumes without a prompt', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const binding = fake.binding() as any
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    const mounted = mounts()
    // The plugin's own mount is a standalone owner, so Delta reports the checkout detached. A restart
    // stops that mount and drops the watch; Delta builds before `owner` say nothing more.
    const stopped = { reference: binding.checkoutReference, checkouts: [{ directory: binding.checkout, state: 'detached', active: false }] }
    fake.statusPatch = { worktrees: { status: 'available', items: [stopped] } }
    fake.live()!.exit(1)
    // The watcher waits out its reconnect delay before it asks Delta again.
    while (mounts() === mounted) await fake.advance(1_000)
    expect(mounts()).toBe(mounted + 1)
    expect(fake.logs.filter((log) => log.includes('different Delta thread'))).toEqual([])
    // The dropped watch and the stopped checkout are one interruption, said once, with the band reconnecting.
    expect(fake.logs.filter((log) => log.startsWith('Syncing'))).toEqual(['Syncing interrupted. Reconnecting…'])
    expect(await drawBandText($)).toContain('Reconnecting')
    expect(await drawBandText($)).not.toContain('Restor')
    await $.tool.call(bash('while-stopped', 'echo queued'))
    await fake.settle()
    expect(fake.records()).toHaveLength(1)
    // Once Delta syncs it, the watcher's next connection delivers what queued, with no prompt.
    fake.statusPatch = undefined
    while ((fake.binding() as any).pending.length) await fake.advance(1_000)
    expect(fake.records().length).toBeGreaterThan(1)
    expect(mounts()).toBe(mounted + 1)
    expect(fake.logs.filter((log) => log.startsWith('Syncing'))).toEqual(['Syncing interrupted. Reconnecting…', 'Syncing resumed.'])
    expect(await drawBandText($)).toContain('Syncing')
    fake.expectClean()
  })

  for (const owner of [undefined, 'standalone'] as const) test(`a checkout still stopped after it is mounted again ${owner ? `keeps reconnecting when Delta names a ${owner} owner` : 'is another thread\'s when Delta names no owner'}`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const binding = fake.binding() as any
    const mounts = () => fake.operations().filter((operation) => operation === 'worktree mount').length
    const mounted = mounts()
    const stopped = { reference: binding.checkoutReference,
      checkouts: [{ directory: binding.checkout, state: 'detached', active: false, ...owner ? { owner } : {} }] }
    fake.statusPatch = { worktrees: { status: 'available', items: [stopped] } }
    fake.live()!.exit(1)
    // Several reconnects, each asking Delta again after the one mount made for this pause.
    for (let watches = fake.watches.length; fake.watches.length < watches + 4;) await fake.advance(1_000)
    expect(mounts()).toBe(mounted + 1)
    const said = fake.logs.filter((log) => log.startsWith('Syncing'))
    if (owner) {
      // Delta says nothing else holds it, so the plugin waits for Delta to sync it.
      expect(said).toEqual(['Syncing interrupted. Reconnecting…'])
      expect(await drawBandText($)).toContain('Reconnecting')
    } else {
      // Mounting it again did not help, so the owner Delta did not name is another thread, said once.
      expect(said).toEqual(['Syncing interrupted. Reconnecting…',
        `Syncing paused: ${binding.checkout} is attached to a different Delta thread. Run /delta-share to attach it to this one. Claude keeps working.`])
      expect(await drawBandText($)).toContain('Paused')
    }
    fake.expectClean()
  })

  test('a large status bypasses short-command capture', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // Fields the plugin does not read can still make the status larger than process.run captures.
    fake.statusPatch = { diagnostics: 'x'.repeat(4 * 1024 * 1024) }
    await $.session.start(sessionStart)
    await fake.settle()
    expect((await $.prompt.submit(prompt('large diagnostics'))).drop).toBeUndefined()
    await $.tool.call(bash('large-status', 'echo local'))
    await fake.settle()
    expect(fake.records()).toHaveLength(2)
    expect(fake.binding()).toMatchObject({
      thread: fake.threadId, checkoutReference: fake.server.mount!.reference, next: 3, pending: [],
    })
    fake.expectClean()
  })

  test('a watch that has never been live says it is reconnecting while it retries', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // After the restart, every attempt fails before the watch is ready, so it is never live.
    fake.onWatch = (watch) => { watch.exit(1) }
    await $.session.start(sessionStart)
    await fake.settle()
    expect(await drawBandText($)).toContain(PENDING)
    expect(await drawBandText($)).not.toContain(LIVE)
    await fake.advance(1000)
    await fake.settle()
    expect(await drawBandText($)).toContain(PENDING)
    expect(await drawBandText($)).not.toContain(LIVE)
    await $.session.end(sessionEnd(fake.session))
  })

  test('reconnection retries with capped backoff and session end stops the idle child', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const first = fake.watches.length
    fake.onWatch = (watch, index) => {
      const attempt = index - first
      const view = remoteItem(attempt === 0 ? 'Earlier view' : 'Recovered view', { id: 'view' })
      fake.server.items.set(view.id, view)
      // The last connection stays idle, never live, so the band's grace runs out.
      if (attempt >= 2 || !watch.observe()) return
      // The first two connections stay up until the test drops them.
    }
    const attempts = () => fake.watches.length - first
    await $.session.start(sessionStart)
    await fake.settle()
    expect(await drawBandText($)).toContain(LIVE)
    // The first watch went live before it dropped, so the band waits out its grace.
    fake.watches.at(-1)?.exit(1)
    await fake.settle()
    expect(await drawBandText($)).toContain(LIVE)
    await fake.advance(999)
    expect(attempts()).toBe(1)
    await fake.advance(1)
    expect(attempts()).toBe(2)
    expect(await drawBandText($)).toContain(LIVE)
    // A live watch that drops looks live through its grace, reconnecting attempts included.
    fake.watches.at(-1)?.exit(1)
    await fake.settle()
    expect(await drawBandText($)).toContain(LIVE)
    const before = attempts()
    await fake.advance(1999)
    expect(attempts()).toBe(before)
    await fake.advance(1)
    expect(attempts()).toBeGreaterThan(before)
    expect(await drawBandText($)).toContain(LIVE)
    // Past the grace, counted from the drop, the band admits to reconnecting.
    await fake.advance(2000)
    expect(await drawBandText($)).toContain(PENDING)
    const idle = fake.watches.at(-1)!
    expect(idle.closed).toBe(false)
    // Participation lasts as long as a watch, so every reconnection asks for it again.
    expect(fake.watches.slice(first).every((watch) => watch.argv.includes('--participate'))).toBe(true)
    await $.session.end(sessionEnd(fake.session))
    await fake.settle()
    expect(idle.closed).toBe(true)
    const ended = attempts()
    await fake.advance(120_000)
    expect(attempts()).toBe(ended)
    fake.expectClean()
  })

  for (const nth of [1, 2]) test(`ending during startup store read ${nth} cannot start the watcher`, async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    let reads = 0
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    fake.holdStoreGet = (key) => {
      if (key.startsWith('plugin-update:') || key.startsWith('owner:')) return
      if (++reads !== nth) return undefined
      entered()
      return held
    }
    const before = fake.watches.length
    const starting = $.session.start(sessionStart)
    // Resuming restores the checkout's mount on the clock, which reads the store it holds.
    await fake.advance(0)
    await waiting
    await $.session.end(sessionEnd(fake.session))
    release()
    await starting
    await fake.advance(60_000)
    expect(fake.watches.slice(before).filter((watch) => !watch.closed)).toEqual([])
    expect(fake.watches.length - before).toBe(0)
    fake.expectClean()
  })

  for (const target of ['watch', 'status'] as const) test(`ending during ${target} CLI resolution never spawns the obsolete command`, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const contracts = fake.contractChecks
    const watches = fake.watches.length
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    fake.holdCliResolution = () => {
      if (fake.contractChecks === contracts) return
      if (target === 'status' && fake.watches.length === watches) return
      entered()
      return held
    }
    const starting = $.session.start(sessionStart)
    // Resuming restores the checkout's mount on the clock, which resolves the CLI it holds.
    await fake.advance(0)
    await waiting
    const before = fake.commands.length
    await $.session.end(sessionEnd(fake.session))
    fake.holdCliResolution = undefined
    release()
    await starting
    await fake.settle()
    expect(fake.commands.slice(before)).toEqual([])
    expect(fake.watches.length).toBe(watches + (target === 'status' ? 1 : 0))
    expect(fake.watches.filter((watch) => !watch.closed)).toEqual([])
    fake.expectClean()
  })

  for (const code of ['watch_reset']) test(`${code} reconnects for a fresh snapshot`, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const watches = fake.watches.length
    fake.live()!.frame({ error: { code, message: 'start a new watch', retryable: true } })
    await fake.settle()
    expect(fake.logs).toContain('Syncing interrupted. Reconnecting…')
    await fake.advance(1000)
    expect(fake.watches.length).toBe(watches + 1)
    expect(fake.live()?.ready).toBe(true)
    await fake.settle()
    expect(fake.logs).toContain('Syncing resumed.')
    expect((await $.prompt.submit(prompt('after reconnect'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a gone thread pauses sharing with its reason instead of reconnecting', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.live()!.frame({ error: { code: 'not_visible', reason: 'thread_gone', message: 'The thread was deleted', retryable: false } })
    await fake.settle()
    const watches = fake.watches.length
    await fake.advance(120_000)
    expect(fake.watches.length).toBe(watches)
    expect(fake.logs.some((log) => log.includes('not_visible (thread_gone)') && log.includes('/delta-share'))).toBe(true)
    expect(JSON.stringify(await $.ui.render(abovePrompt))).toContain('not_visible')
    // A delivery pause stops delivery, not Claude: the prompt is accepted while the reason stays shown.
    expect((await $.prompt.submit(prompt('after deletion'))).drop).toBeUndefined()
    expect(fake.entered).toHaveLength(1)
    fake.expectClean()
  })

  for (const code of ['failed', 'incompatible_app']) test(`a non-retryable ${code} watch error pauses participation`, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.live()!.frame({ error: { code, reason: code === 'failed' ? 'storage' : code, message: 'cannot continue', retryable: false } })
    await fake.settle()
    const watches = fake.watches.length
    await fake.advance(120_000)
    expect(fake.watches.length).toBe(watches)
    expect(JSON.stringify(await $.ui.render(abovePrompt))).toContain(code)
    // The pause stops delivery, not Claude: the prompt is accepted while the reason stays shown.
    expect((await $.prompt.submit(prompt('while paused'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a retryable failed watch error reconnects like any lost connection', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const watches = fake.watches.length
    fake.live()!.frame({ error: { code: 'failed', reason: 'sync', message: 'synchronization stalled', retryable: true } })
    await fake.settle()
    await fake.advance(1000)
    expect(fake.watches.length).toBe(watches + 1)
    expect(fake.live()?.ready).toBe(true)
    expect((await $.prompt.submit(prompt('after reconnect'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('readiness processes turns and items while initial status is pending', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.turn.start(turnStart('previous-host-turn'))
    await fake.settleUntil(() => fake.starts().length > 0)
    const sequence = fake.starts()[0]!
    await $.session.end(sessionEnd(fake.session))
    // Restore an abandoned execution to exercise observer-only resume recovery.
    const saved = structuredClone(fake.binding() as any)
    saved.execution = { sequence, turnId: 'previous-host-turn' }
    fake.setBinding(fake.session, saved)
    fake.server.turn = { sequence, status: 'running' }
    let release!: () => void
    fake.holdStatus = new Promise<void>((resolve) => { release = resolve })
    const commands = fake.operations().length
    const starting = $.session.start(sessionStart)
    await fake.settle()
    expect(fake.live()?.ready).toBe(true)
    expect(fake.statusProcesses.at(-1)!.closed).toBe(false)
    fake.upsert(remoteItem('Changed during inspection'))
    fake.live()!.frame({ type: 'producer.turn', sequence, status: 'superseded' })
    await fake.settle()
    expect((fake.binding() as any).execution).toBeUndefined()
    expect((fake.binding() as any).pending).not.toEqual([])
    fake.holdStatus = undefined
    release()
    await starting
    await fake.settle()
    expectNoSetupCommands(fake, commands)
    fake.expectClean()
  })

  for (const failure of [false, true]) test(`a stopped observer's late status ${failure ? 'error' : 'result'} cannot replace a restarted binding`, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const saved = structuredClone(fake.binding() as any)
    // A resume clears the end marker, so it is not part of the preserved binding.
    delete saved.endedAt
    let release!: () => void
    fake.holdStatus = new Promise<void>((resolve) => { release = resolve })
    fake.ignoreReadCancellation = true
    if (failure) fake.commandFault = { operation: 'status', code: 'unavailable', message: 'Old delayed inspection failure' }
    else fake.statusPatch = { url: 'https://delta.dev/join/old_inspection' }
    const starting = $.session.start(sessionStart)
    await fake.settle()
    expect(fake.statusProcesses.at(-1)!.closed).toBe(false)
    await $.session.end(sessionEnd(fake.session))
    await starting
    fake.holdStatus = undefined
    fake.ignoreReadCancellation = false
    fake.commandFault = undefined
    fake.statusPatch = undefined
    await $.session.start(sessionStart)
    release()
    await fake.settle()
    expect(fake.binding()).toEqual(saved)
    expect(JSON.stringify(await $.ui.render(abovePrompt))).toContain(LIVE)
    expect((await $.prompt.submit(prompt('after inspection restart'))).drop).toBeUndefined()
    fake.expectClean()
  })
})

describe('remote activity', () => {
  test('a routed prompt opens only the child named by Delta', async ($, on) => {
    const fake = fakeThreads(on)
    const text = 'Try a different approach\nRoute to fork: Same title'
    const routed = remoteItem(text, { id: 'routed', content: { text, routed_to: 'routed-child' } })
    const legacy = remoteItem(text, { id: 'legacy' })
    for (const item of [routed, legacy]) fake.server.items.set(item.id, item)
    await $.session.start(sessionStart)
    await fake.share($)
    await drawReady($, fake)
    const button = { key: 'delta-open-subthread' }
    const legacyRow = await $.ui.mount({ ...commandOutput('show legacy', '.'), plugin: 'delta' })
    expect(await legacyRow.find(button)).toBeUndefined()
    const routedRow = await $.ui.mount({ ...commandOutput('show routed', '.'), plugin: 'delta' })
    expect(await routedRow.find({ ...button, text: 'Open' })).toBeDefined()
    const requestedChild = () => fake.commands.some((argv) => argv.includes('status') && argv.includes('routed-child'))
    expect(requestedChild()).toBe(false)
    await routedRow.press(button)
    await fake.settleUntil(requestedChild)
  })

  test('land activity draws from snapshots and live updates without starting a turn or echoing to Delta', async ($, on) => {
    const fake = fakeThreads(on)
    const createdText = 'Land changes: \n<subthread-event kind="land" event="created" note="Informational, not a task.">\n</subthread-event>'
    const created = remoteItem(createdText, {
      id: 'land-start', kind: 'subthread_event',
      content: { text: createdText, thread_id: 'land-child', event: 'created' },
    })
    fake.server.items.set(created.id, created)
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['land-start'])
    const startTree = JSON.stringify(await $.ui.render(commandOutput('show land-start', '.')))
    expect(startTree).toContain('Land changes')
    expect(startTree).not.toContain('<subthread-event')
    expect(JSON.stringify(fake.stored)).toContain('Informational, not a task.')

    fake.upsert(remoteItem('Landed: Land Changes\nmain 2d867ce6c CI passed', {
      id: 'land-end', kind: 'subthread_event',
      content: { text: 'Landed: Land Changes\nmain 2d867ce6c CI passed', thread_id: 'land-child', event: 'landed' },
    }))
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['land-start', 'land-end'])
    const endTree = JSON.stringify(await $.ui.render(commandOutput('show land-end', '.')))
    for (const text of ['Landed: Land Changes', 'main 2d867ce6c CI passed']) expect(endTree).toContain(text)
    expect(fake.entered).toEqual([])
    expect(JSON.stringify(fake.records())).not.toContain('land-child')

    fake.live()!.exit(1)
    await fake.advance(1000)
    await drawReady($, fake)
    expectOfferedItems(fake, ['land-start', 'land-end'])
    fake.expectClean()
  })

  test('a snapshot draws completed messages without waiting for children or starting a turn', async ($, on) => {
    const fake = fakeThreads(on)
    fake.holdChildren = new Promise<void>(() => {})
    const claude = { user_id: null, name: 'Claude' }
    for (const item of [
      remoteItem('Earlier question', { id: 'a' }),
      remoteItem('Weighing the answer', { id: 't', kind: 'agent_thought', author: claude }),
      remoteItem('Earlier answer', { id: 'b', kind: 'agent_message', author: claude }),
      remoteItem('Still typing', { id: 'c', kind: 'agent_message', author: claude, open: true }),
      remoteItem('mystery', { id: 'd', kind: 'unknown' }),
    ]) fake.server.items.set(item.id, item)
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['a', 'b'])
    // The thought in the history is drawn as its author's line, as a live one is, and Claude gets no row for it.
    expect(fake.debugLogs).toContain('Drew the Delta item t as a command output row.')
    const thought = JSON.stringify(await $.ui.render(commandOutput('show t', '.')))
    expect(thought).toContain('"Claude"')
    expect(thought).not.toContain('Weighing')
    // A message reaches the person and Claude through its command output row, not as a notice.
    expect(fake.logs.some((log) => log.startsWith('Ada:') || log.startsWith('Claude:'))).toBe(false)
    expect(fake.entered).toEqual([])
    // The rows reach Claude's transcript, never Delta again.
    expect(JSON.stringify(fake.records())).not.toContain('Earlier question')
    expect((await $.prompt.submit(prompt('continue'))).drop).toBeUndefined()
    expect(fake.entered.at(-1)?.context).toBeUndefined()
    expect(fake.rows).toHaveLength(2)
    fake.expectClean()
  })

  test('a streaming message draws one command row when it completes, in arrival order', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const claude = { user_id: null, name: 'Claude' }
    fake.upsert(remoteItem('Working on', { id: 's', kind: 'agent_message', author: claude, open: true }))
    fake.stream('s', ' the parser')
    await fake.settle()
    await drawReady($, fake)
    expect(fake.rows).toEqual([])
    fake.upsert({ ...fake.server.items.get('s')!, content: { text: 'Working on the parser. Done.' }, open: false })
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['s'])
    fake.upsert(remoteItem('Can you check the tests?\nThey fail on CI.', { id: 'q' }))
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['s', 'q'])
    expect(fake.entered).toEqual([])
    fake.expectClean()
  })

  test('a restart repeats no rows from the saved record and corrects what changed while away', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    const keep = remoteItem('Keep me', { id: 'a' })
    const change = remoteItem('Change me', { id: 'b' })
    // What an earlier process recorded after adding these rows; the test host cannot keep rows itself.
    fake.store.set(`appended:${fake.session}`, { thread: fake.threadId, items: {
      a: await itemFingerprint(keep), b: await itemFingerprint(change), c: await itemFingerprint(remoteItem('Remove me')),
    } })
    fake.server.items.set('a', keep)
    fake.server.items.set('b', { ...change, content: { text: 'Changed while away' } })
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.live()?.ready).toBe(true)
    expectOfferedItems(fake, ['b', 'c'])
    // Reconnecting sends the same snapshot again.
    fake.live()!.exit(1)
    await fake.advance(1000)
    expect(fake.live()?.ready).toBe(true)
    expect(fake.rows.filter((row) => row.includes('item a'))).toEqual([])
    // The corrections were saved to the session's files, which a later start reads before the store.
    const offered = fake.rows.length
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.live()?.ready).toBe(true)
    expect(fake.rows.length).toBe(offered)
    fake.expectClean()
  })

  test("a remote agent's thinking is drawn as one line when it completes, but never reaches Claude", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const claude = { user_id: null, name: 'Claude' }
    fake.upsert(remoteItem('Weighing', { id: 'thought', kind: 'agent_thought', author: claude, open: true }))
    fake.stream('thought', ' two approaches\nso far')
    await fake.settle()
    fake.upsert({ ...fake.server.items.get('thought')!, open: false })
    // A later re-send of the completed thought is not drawn again.
    fake.upsert({ ...fake.server.items.get('thought')!, after_id: 'moved' })
    await fake.settle()
    await drawReady($, fake)
    // The row was drawn once, so the plain line never follows; Claude got no row.
    expect(fake.debugLogs.filter((log) => log === 'Drew the Delta item thought as a command output row.')).toHaveLength(1)
    expect(fake.rows).toEqual([])
    expect(fake.logs).toEqual([])
    // The output row names who thought, in the author's color as a message header has it, without the text.
    const tree = JSON.stringify(await $.ui.render(commandOutput('show thought', '.')))
    expect(tree).toContain('"Claude"')
    expect(tree).toContain(' thought')
    expect(tree).toContain(`"color":"${personColor(personKey(claude))}"`)
    expect(tree).not.toContain('Weighing')
    fake.expectClean()
  })

  test("a host that never draws a thought's row shows the person the plain line instead", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Weighing', { id: 'thought', kind: 'agent_thought', author: { user_id: null, name: 'Claude' }, open: true }))
    await fake.settle()
    fake.upsert({ ...fake.server.items.get('thought')!, open: false })
    await fake.settle()
    await fake.advance(2_001)
    await fake.settle()
    expect(fake.logs).toEqual(['Claude thought'])
    expect(fake.rows).toEqual([])
    fake.expectClean()
  })

  test('a message row is set apart by a blank line in the terminal, and drawn as before on desktop', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Hello', { id: 'm' }))
    await fake.settle()
    await drawReady($, fake)
    const terminal = await $.ui.render(commandOutput('show m', 'x')) as any
    const desktop = await $.ui.render({ ...commandOutput('show m', 'x'), surface: 'desktop' }) as any
    expect(JSON.stringify(terminal)).toContain('(person)')
    expect(JSON.stringify(desktop)).toContain('(person)')
    expect(terminal.props.marginTop).toBe(1)
    expect(desktop.props.marginTop).toBe(0)
    fake.expectClean()
  })

  test('the internal show form is only answered for the plugin itself; typing it gets the usage text', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('# Title\n\nSecret body', { id: 'm' }))
    await fake.settle()
    const typed = await $.command.run(typedDelta('show m'))
    expect(typed.text).toContain('/delta')
    // Neither the plugin nor the test host answers an item id the person typed.
    expect(typed.text).not.toContain('Secret body')
    expect(fake.commandRuns).toEqual([])
    fake.expectClean()
  })

  test("the command output row draws its author and the item's own markdown", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('# Title\n\n**bold** and `code`', { id: 'm' }))
    await fake.settle()
    await drawReady($, fake)
    const tree = JSON.stringify(await $.ui.render(commandOutput('show m', 'delta: what the engine prefixes')))
    expect(tree).toContain('"Ada"')
    expect(tree).toContain('"bold":true')
    expect(tree).toContain('(person)')
    // The body is the item's own markdown, not the engine-prefixed row text.
    expect(tree).toContain('Markdown')
    expect(tree).toContain('# Title')
    expect(tree).not.toContain('what the engine prefixes')
    // Another agent's message is labelled apart from a person's, with the same color as on desktop.
    fake.upsert(remoteItem('Reply', { id: 'r', kind: 'agent_message', author: { user_id: null, name: 'Claude' } }))
    await fake.settle()
    await drawReady($, fake)
    const agent = JSON.stringify(await $.ui.render(commandOutput('show r', 'x')))
    expect(agent).toContain('"Claude"')
    expect(agent).toContain('(agent)')
    expect(agent).toContain(`"color":"${personColor(personKey({ user_id: null, name: 'Claude' }))}"`)
    // A row another command printed is left to the host.
    expect(JSON.stringify(await $.ui.render(commandOutput('1', 'x', 'cost')))).toContain('the output row')
    // A stored row of the plugin's own run, whose item this session no longer holds, is drawn by the
    // plugin as a placeholder instead of the near-empty text the row stores.
    const gone = JSON.stringify(await $.ui.render(commandOutput('show missing', '.')))
    expect(gone).toContain('A Delta item that is not in this session.')
    expect(gone).not.toContain('the output row')
    const before = fake.logs.length
    fake.upsert(remoteItem('', { id: 't', kind: 'tool_call', author: { user_id: null, name: 'Delta agent' },
      content: { name: 'Bash', status: 'failed', rawInput: { command: 'head -40 README.md\n  && ls' } } }))
    await fake.settle()
    await drawReady($, fake)
    // Nothing about it reaches the transcript as a plugin notice.
    expect(fake.logs.slice(before).filter((log) => log.includes('Bash'))).toEqual([])
    const toolTree = JSON.stringify(await $.ui.render(commandOutput('show t', '.')))
    expect(toolTree).toContain('"Delta agent"')
    expect(toolTree).toContain('"Bash"')
    // The key input is flattened onto the line, dim, and a failure is red.
    expect(toolTree).toContain('head -40 README.md && ls')
    expect(toolTree).toContain('(failed)')
    expect(toolTree).toContain('"red"')
    expect(toolTree).not.toContain('Markdown')
    // The whole line is one Text, cut at the end if it must be, so no part wraps on its own.
    expect(JSON.parse(toolTree)).toMatchObject({ type: 'Text', props: { wrap: 'truncate-end' } })
    // Stored command rows for removed messages and tools draw nothing, unlike unknown IDs.
    for (const id of ['m', 't']) {
      fake.remove(id)
      await fake.settle()
      const removed = await $.ui.render(commandOutput(`show ${id}`, '.'))
      expect(removed).toMatchObject({ type: 'Box' })
      const serialized = JSON.stringify(removed)
      expect(serialized).not.toContain('A Delta item that is not in this session.')
      expect(serialized).not.toContain('Text')
      expect(serialized).not.toContain('Markdown')
    }
    fake.expectClean()
  })

  test("the model's copy is the plugin's own row, and the show run's rows carry nothing", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Please rename the flag.', { id: 'a' }))
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['a'])
    // The engine stores the run's rows once it answers, and this plugin neutralizes its own as they
    // are kept; the message's own row follows, once its drawn row is stored.
    const [...rows] = fake.stored.slice(0, 3)
    const own = fake.stored[3]
    // The message's own row is the model's one copy of it; no command row carries it.
    expect(own).toMatchObject({ door: 'note', origin: { kind: 'plugin', name: 'delta' },
      content: [{ type: 'text', text: '[Delta] Ada, user message (item a):\nPlease rename the flag.' }] })
    expect(rows.map((row) => row.content)).toEqual([
      // The engine's own caveat names no command and no item id, so it arrives as it is.
      [{ type: 'text', text: localCommandCaveat }],
      // The echo, which named the internal command and its item id, stores nothing.
      [],
      // The output row keeps the wrapper the engine draws it from, around the least it accepts.
      [{ type: 'text', text: '<local-command-stdout>.</local-command-stdout>' }],
    ])
    const stored = JSON.stringify(rows)
    expect(stored).not.toContain('/delta')
    expect(stored).not.toContain('show a')
    expect(stored).not.toContain('. a')
    expect(stored).not.toContain('Please rename the flag.')
    fake.expectClean()
  })

  test('a drawn row is found by its own id, even when the transcript kept no arguments for its run', async ($, on) => {
    const fake = fakeThreads(on)
    // As the prompt queue stores a run it replayed: the echo and output carry no arguments.
    fake.showRuns = 'queued'
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Please rename the flag.', { id: 'a' }))
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['a'])
    // The echo of the plugin's own run stores nothing, though its arguments were already gone.
    expect(fake.stored[1]!.content).toEqual([])
    expect(JSON.stringify(fake.stored)).not.toContain('<command-args>')
    // The output row draws the message by the row's id; the run's arguments are empty.
    const drawn = JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'delta--output-a' }))
    expect(drawn).toContain('Please rename the flag.')
    expect(drawn).toContain('(person)')
    // A row of the plugin's command that names no item is left to the host.
    expect(JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'unknown-row' })))
      .toContain('the output row')
    expect(fake.logs.join('\n')).not.toContain('Please rename the flag.')
    // A row an earlier process drew is in the session's rows log, whose last row was cut short.
    const rows = `${CONFIG}/delta-plugin/sessions/${fake.session}/rows`
    expect(fake.files.get(`${rows}-0`)).toContain('delta--output-a\ta\n')
    fake.files.set(`${rows}-0`, 'earlier-echo\t\nearlier-row\ta\ncut-row\ta')
    await $.session.end(sessionEnd(fake.session))
    await $.session.start(sessionStart)
    await fake.settle()
    expect(JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'earlier-row' }))).toContain('Please rename the flag.')
    expect(JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'cut-row' }))).toContain('the output row')
    fake.expectClean()
  })

  test('a row an earlier version stored still draws once its key has moved to the rows log', async ($, on) => {
    const fake = fakeThreads(on)
    fake.showRuns = 'queued'
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Please rename the flag.', { id: 'a' }))
    await fake.settle()
    await drawReady($, fake)
    await $.session.end(sessionEnd(fake.session))
    // The ledger key is deleted first, and the wait after it holds the rows back.
    fake.store.set(`appended:${fake.session}`, { thread: 'stale', items: {} })
    fake.store.set(`drawn:${fake.session}:earlier-row`, 'a')
    await $.session.start(sessionStart)
    await fake.settle()
    // The rows log is read here, before the earlier version's row is in it.
    expect(JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'unknown-row' }))).toContain('the output row')
    expect(fake.store.has(`drawn:${fake.session}:earlier-row`)).toBe(true)
    await fake.advanceUntil(() => !fake.store.has(`drawn:${fake.session}:earlier-row`), DELETE_GAP_MS)
    expect(JSON.stringify(await $.ui.render({ ...commandOutput('', '.'), requestId: 'earlier-row' }))).toContain('Please rename the flag.')
    await $.session.end(sessionEnd(fake.session))
    fake.expectClean()
  })

  test("the show run's echo draws as nothing where a surface draws it as a user row", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Please rename the flag.', { id: 'a' }))
    await fake.settle()
    await drawReady($, fake)
    // As the prompt queue stores a run it replayed: its echo carries no arguments either.
    fake.showRuns = 'queued'
    fake.upsert(remoteItem('And the docs.', { id: 'b' }))
    await fake.settle()
    await drawReady($, fake)
    expectOfferedItems(fake, ['a', 'b'])
    // Desktop draws each stored echo as a user row reading the engine's words for an empty row.
    for (const echo of ['delta-show a-echo-a', 'delta--echo-b'])
      expect(JSON.stringify(await $.ui.render(userMessage(echo, '(no content)')))).not.toContain('the user row')
    expect(JSON.stringify(await $.ui.render(userMessage('someone-else', '(no content)')))).toContain('the user row')
    fake.expectClean()
  })

  test('a drawn row the transcript never stores shows the message plainly, and Claude still gets it', async ($, on) => {
    const fake = fakeThreads(on)
    fake.showRuns = 'none'
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Please rename the flag.', { id: 'a' }))
    await fake.settle()
    await drawReady($, fake)
    expect(fake.stored).toEqual([])
    await fake.advance(2000)
    await fake.settle()
    expect(fake.logs).toContain('Please rename the flag.')
    expectOfferedItems(fake, ['a'])
    expect(fake.stored.at(-1)).toMatchObject({ door: 'note',
      content: [{ type: 'text', text: '[Delta] Ada, user message (item a):\nPlease rename the flag.' }] })
    fake.expectClean()
  })

  test('a comment-only send draws each comment as its own row and gives it to Claude, with no empty message', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const before = fake.logs.length
    fake.upsert(remoteItem('', { id: 'm' }))
    fake.comment(remoteComment('Why **this** name?', { id: 'c', delivered_with: 'm', target: {
      kind: 'file', worktree: null, path: 'src/main.rs', view: 'diff', selected: null,
      regions: [{ first_line: 4, last_line: 7, status: 'added', text: 'one\ntwo\nthree\nfour' }],
    } }))
    fake.comment(remoteComment('Agreed.', { id: 'r', chain: 'c', after_id: 'c', delivered_with: 'm', target: null,
      author: { user_id: 'user-bob', name: 'Bob' } }))
    await fake.settle()
    await drawReady($, fake)
    // Claude reads one row per comment and none for the message that only carried them.
    expect(fake.rows).toEqual(['[Delta] Ada, comment (comment c):', '[Delta] Bob, reply to a comment (comment r):'])
    const model = fake.stored.flatMap((row) => row.content.flatMap((block) => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
      .filter((text) => text.startsWith('[Delta]'))
    expect(model).toHaveLength(2)
    for (const row of model) expect(row).toContain('<file>src/main.rs</file>\n  <context>\n4 + one')
    expect(model[1]).toContain('<comment from="Bob">Agreed.</comment>')
    // The person sees each comment drawn, never a blank message or a plain notice.
    expect(fake.logs.slice(before).filter((log) => log.includes('Why') || log.includes('Ada'))).toEqual([])
    const drawnComment = JSON.stringify(await $.ui.render(commandOutput('show comment:c', '.')))
    for (const part of ['"Ada"', ' commented on src/main.rs:4–7', '"│ "', '"4 + one"', '"5 + two"', '"…"', 'Markdown', 'Why **this** name?'])
      expect(drawnComment).toContain(part)
    expect(drawnComment).not.toContain('6 + three')
    // A withdrawn comment corrects Claude's row, and its stored command row draws nothing.
    fake.removeComment('c')
    await fake.settle()
    await drawReady($, fake)
    expect(fake.rows).toHaveLength(3)
    expect(JSON.stringify(await $.ui.render(commandOutput('show comment:c', '.')))).not.toContain('Text')
    expect(JSON.stringify(await $.ui.render(commandOutput('show comment:gone', '.'))))
      .toContain('A Delta comment that is not in this session.')
    expect(fake.entered).toEqual([])
    fake.expectClean()
  })

  test("an agent's reply draws once, as the reply under the line it answers, and its emptied message adds nothing", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const agent = { user_id: null, name: 'openai-subscribed/gpt-6-luna' }
    fake.upsert(remoteItem('hello dude', { id: 'q' }))
    fake.upsert(remoteItem('Hey! What can I help you with?', { id: 'a', kind: 'agent_message', author: agent }))
    fake.upsert(remoteItem('', { id: 'm' }))
    fake.comment(remoteComment('who is you?', { id: 'c', delivered_with: 'm',
      target: { kind: 'transcript', item_id: 'a', quote: 'you' } }))
    // Delta leaves the reply's block out of the agent's message, which can leave it empty.
    fake.upsert(remoteItem('', { id: 'b', kind: 'agent_message', author: agent }))
    fake.comment(remoteComment('I meant you.', { id: 'r', chain: 'c', after_id: 'c', delivered_with: 'm',
      target: null, agent: true, author: agent }))
    await fake.settle()
    await drawReady($, fake)
    expect(fake.rows).toEqual([
      '[Delta] Ada, user message (item q):',
      '[Delta] openai-subscribed/gpt-6-luna, agent message (item a):',
      '[Delta] Ada, comment (comment c):',
      '[Delta] openai-subscribed/gpt-6-luna, reply to a comment (comment r):',
    ])
    const root = JSON.stringify(await $.ui.render(commandOutput('show comment:c', '.', 'delta', 60)))
    for (const part of ['"Ada"', ' commented on', '"Hey! What can I help "', '"underline":true', '"you"', '" with?"', 'who is you?'])
      expect(root).toContain(part)
    const reply = JSON.stringify(await $.ui.render(commandOutput('show comment:r', '.', 'delta', 60)))
    for (const part of ['"↳ "', 'openai-subscribed/gpt-6-luna', ' replied to Ada', '"who is you?"', 'I meant you.'])
      expect(reply).toContain(part)
    // A stored row for the message that only held the reply draws nothing, not a placeholder.
    const emptied = await $.ui.render(commandOutput('show b', '.'))
    expect(emptied).toMatchObject({ type: 'Box' })
    expect(JSON.stringify(emptied)).not.toContain('Text')
    fake.expectClean()
  })

  test("a snapshot's comments follow their messages, and a restart repeats none of them", async ($, on) => {
    const fake = fakeThreads(on)
    fake.server.items.set('m', remoteItem('Please look at these.', { id: 'm' }))
    fake.server.comments.set('c', remoteComment('Why this?', { id: 'c', delivered_with: 'm' }))
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    await drawReady($, fake)
    expect(fake.rows).toHaveLength(2)
    expect(fake.rows[0]).toContain('(item m)')
    expect(fake.rows[1]).toContain('(comment c)')
    // Reconnecting sends the same snapshot again, which adds nothing.
    fake.live()!.exit(1)
    await fake.advance(1000)
    await drawReady($, fake)
    expect(fake.rows).toHaveLength(2)
    fake.expectClean()
  })

  test('a message row waits out a local turn and is drawn only after it ends', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    // The prompt has entered and its turn has not finished, so rows are held.
    expect((await $.prompt.submit(prompt('mine'))).drop).toBeUndefined()
    fake.upsert(remoteItem('Remote while busy', { id: 'b' }))
    await fake.settle()
    await drawBandText($)
    expect(fake.rows).toEqual([])
    await $.turn.start(turnStart('turn-1', 'mine'))
    await fake.settle()
    await drawBandText($)
    expect(fake.rows).toEqual([])
    // The turn's end releases the held row, and the host's redraw is what draws it.
    const completing = $.turn.complete(turnComplete('turn-1'))
    await fake.settle()
    await drawReady($, fake)
    await completing
    expectOfferedItems(fake, ['b'])
    fake.expectClean()
  })

  test('a host that never redraws falls back to the plain notice and still keeps the row for Claude', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.upsert(remoteItem('Hello there', { id: 'f' }))
    await fake.settle()
    // No redraw ever came, so the item is shown the plain way and the row is offered to Claude.
    await fake.advance(2_001)
    await fake.settle()
    expect(fake.logs).toEqual(['Ada:', 'Hello there'])
    expect(fake.stored.map((row) => row.content)).toEqual([
      [{ type: 'text', text: '[Delta] Ada, user message (item f):\nHello there' }],
    ])
    fake.expectClean()
  })

  for (const loss of ['supersession']) test(`${loss} aborts the owned turn and remote rows wait until it ends`, { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.prompt.submit(prompt('local turn'))
    await $.turn.start(turnStart('native-owned'))
    await fake.settle()
    fake.live()!.frame({ type: 'producer.turn', sequence: fake.starts()[0]! + 100, status: 'superseded' })
    await fake.settle()
    expect(fake.aborts).toEqual([])
    if (loss === 'supersession') {
      fake.supersede()
      while (!(await drawBandText($)).includes("Ada's agent")) await fake.settle()
      fake.upsert(remoteItem('Taking over: stop that', { id: 'takeover' }))
    } else fake.live()!.exit(1)
    await fake.settle()
    expect(fake.aborts).toEqual(['native-owned'])
    // A row added now would land inside the aborted turn.
    expect(fake.rows).toEqual([])
    if (loss === 'disconnect') {
      expect((await $.prompt.submit(prompt('disconnected'))).drop).toBeDefined()
      expect(fake.logs).toContain('Syncing interrupted. Reconnecting…')
    }
    await $.turn.complete(turnComplete('native-owned', 'aborted'))
    await fake.settle()
    // The hook returns before the released rows are drawn; the host's redraw is what draws them.
    await drawReady($, fake)
    expectOfferedItems(fake, loss === 'supersession' ? ['takeover'] : [])
    expect(fake.entered).toHaveLength(1)
    fake.expectClean()
  })

  test('incoming activity never executes or starts a turn, and the band shows only status', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    const records = fake.records().length
    const line = JSON.stringify({ type: 'item', item: remoteItem('complete response', { kind: 'agent_message' }) }) + '\n'
    const live = fake.live()!
    live.write(line.slice(0, 20))
    live.write(line.slice(20))
    await fake.settle()
    live.exit(2)
    await fake.settle()
    expect(fake.logs).toContain('Syncing interrupted. Reconnecting…')
    expect(JSON.stringify(await $.ui.render(abovePrompt))).not.toContain('complete response')
    expect(fake.entered).toEqual([])
    expect(fake.records()).toHaveLength(records)
    fake.expectClean()
  })
})

describe('the status band', () => {
  // The band composes with the next plugin's the same way whatever it shows; each surface wraps it differently.
  for (const [surface, state] of [['terminal', 'syncing'], ['desktop', 'manual']] as const) {
    test(`preserves a downstream AbovePrompt band while ${state} on ${surface} (#27)`, async ($, on) => {
      let downstreamDraws = 0
      // Stand in for the next plugin's band at the engine boundary.
      on('ui.render', { component: 'AbovePrompt' }, () => {
        downstreamDraws++
        return { type: 'Text', props: {}, children: ['hello from the downstream band'] }
      })
      const fake = fakeThreads(on)
      if (state === 'manual') fake.files.set(POLICY, policy('manual'))
      const mount = (hasSurvey = false) => $.ui.mount({
        ...abovePrompt, surface, plugin: 'delta', props: { ...abovePrompt.props, hasSurvey },
      })
      const beforeStartup = await mount()
      expect(await beforeStartup.find({ text: 'hello from the downstream band' })).toBeDefined()
      expect(downstreamDraws).toBeGreaterThan(0)
      await beforeStartup.unmount()

      await $.session.start(sessionStart)
      if (state === 'syncing') await fake.share($)
      await fake.settle()
      // The survey path still reaches the downstream renderer after startup.
      const survey = await mount(true)
      expect(await survey.find({ text: 'hello from the downstream band' })).toBeDefined()
      await survey.unmount()
      const beforeDraw = downstreamDraws
      const shown = await mount()
      if (state === 'syncing') expect(await shown.find({ text: 'Syncing' })).toBeDefined()
      else expect(await shown.find({ key: 'band' })).toBeUndefined()
      expect(downstreamDraws).toBe(beforeDraw + 1)
      expect(await shown.find({ text: 'hello from the downstream band' })).toBeDefined()
    })
  }

  test('does not nest the engine placeholder inside its band', async ($, on) => {
    let downstreamDraws = 0
    on('ui.render', { component: 'AbovePrompt' }, () => {
      downstreamDraws++
      return { type: 'engine', ref: 0 }
    })
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('manual'))
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...abovePrompt, surface, plugin: 'delta' })
      expect(await ui.find({ text: 'Syncing' })).toBeDefined()
      expect(JSON.stringify(await ui.drawn())).not.toContain('"type":"engine"')
      await ui.unmount()
    }
    expect(downstreamDraws).toBe(2)
    fake.expectClean()
  })

  test('child updates preserve siblings and reconnect replaces the inventory while the parent is idle', async ($, on) => {
    const fake = fakeThreads(on)
    fake.server.children = [
      { thread_id: 'child-one', reference: 'thread#s=child-one', kind: 'subagent', name: 'Scout', status: 'queued' },
      { thread_id: 'sibling', reference: 'thread#s=sibling', kind: 'subthread', name: 'Sibling', status: 'inactive' },
    ]
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    expect(await drawBandText($)).toContain('queued')
    fake.child({ thread_id: 'child-one', reference: 'thread#s=child-one', kind: 'subagent', name: 'Scout', status: 'running' })
    await fake.settle()
    expect(await drawBandText($)).toContain('running')
    expect(await drawBandText($)).not.toContain('inactive')
    expect(await drawBandText($)).not.toContain('queued')
    fake.child({ thread_id: 'new-child', reference: 'thread#s=new-child', kind: 'future_kind', name: 'New', status: 'running' })
    await fake.settle()
    expect(await drawBandText($)).toContain('+1 running')
    fake.removeChild('child-one')
    await fake.settle()
    expect(await drawBandText($)).not.toContain('Scout')
    expect(await drawBandText($)).toContain('New')
    fake.live()!.exit(1)
    await fake.settle()
    expect(await drawBandText($)).toContain('unknown')
    let releaseChildren!: () => void
    fake.holdChildren = new Promise<void>((resolve) => { releaseChildren = resolve })
    fake.server.children = [{ thread_id: 'child-two', reference: 'thread#s=child-two', kind: 'subthread', name: 'Review', status: 'failed' }]
    await fake.advance(1000)
    // Readiness clears the previous connection's inventory even when discovery is delayed.
    expect(await drawBandText($)).not.toContain('New')
    expect(await drawBandText($)).not.toContain('Review')
    releaseChildren()
    fake.holdChildren = undefined
    await fake.settle()
    expect(await drawBandText($)).toContain('failed')
    fake.removeChild('child-two')
    await fake.settle()
    expect(await drawBandText($)).not.toContain('Review')
    expect(fake.starts()).toEqual([])
    fake.expectClean()
  })

  test('animates only while a turn runs, and stops with the turn and with the watcher', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    expect(await drawBandText($)).not.toContain('⠋')

    fake.turn('running', { user_id: 'user-bob', name: 'Bob' }, 'spin')
    await fake.settle()
    expect(await drawBandText($)).toContain('⠋')
    await fake.advance(120)
    expect(await drawBandText($)).toContain('⠙')
    // While a turn runs, the animation's redraw is the only timer work.
    fake.invalidates = 0
    await fake.advance(120)
    expect(fake.invalidates).toBe(1)

    fake.turn('idle')
    await fake.settle()
    expect(await drawBandText($)).toContain(LIVE)
    fake.invalidates = 0
    await fake.advance(1200)
    expect(fake.invalidates).toBe(0)

    // Teardown cancels the running turn's timer as well.
    fake.turn('running', { user_id: 'user-bob', name: 'Bob' }, 'spin-again')
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    await fake.settle()
    // Teardown's own redraw is not the animation; after it, no timer ticks.
    fake.invalidates = 0
    await fake.advance(1200)
    expect(fake.invalidates).toBe(0)
    // A finished share leaves a separate notice timer; teardown cancels that too.
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    fake.invalidates = 0
    await fake.advance(30_000)
    expect(fake.invalidates).toBe(0)
    fake.expectClean()
  })

  test('Desktop /delta share waits for the audience but returns before exporting', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('a'), userText('b'), userText('c')] })
    fake.surfaces = ['desktop']
    await $.session.start(sessionStart)
    let answer!: (label: string) => void
    const choice = new Promise<string>((resolve) => { answer = resolve })
    fake.answerQuestion = async (event) => ({
      result: { answers: { [event.questions[0].question]: await choice } },
    })
    let release!: () => void
    fake.holdExport = new Promise<void>((resolve) => { release = resolve })
    let returned = false
    const command = $.command.run(shareCommand).then((result) => { returned = true; return result })
    await fake.settleUntil(() => fake.questions.length > 0)
    expect(returned).toBe(false)
    expect(fake.exports).toBe(0)
    answer('Share with Zed')
    // Progress is the band's alone: a started share adds no transcript row.
    expect((await command).text).toBeUndefined()
    // The band reports the running share even before the watch is up.
    expect(await drawBandText($)).toContain('Preparing to share')
    expect(fake.exports).toBe(0)
    await fake.advance(0)
    expect(fake.records()).toEqual([])
    const completed = fake.waitForShareLink()
    release()
    await completed
    expect(fake.records()).toHaveLength(3)
    fake.expectClean()
  })

  test('Desktop Skip cancels a share without exporting or printing an error', async ($, on) => {
    const fake = fakeThreads(on)
    fake.surfaces = ['desktop']
    await $.session.start(sessionStart)
    fake.answerQuestion = (event) => ({ result: { answers: { [event.questions[0].question]: '[No preference]' } } })
    expect((await $.command.run(shareCommand)).text).toBeUndefined()
    await fake.advance(0)
    expect(fake.exports).toBe(0)
    expect(fake.server.thread).toBeUndefined()
    expect(await drawBandText($)).not.toContain('Preparing to share')
    fake.expectClean()
  })

  test('a prompt cannot race a share, and the band reports its progress and success', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    let release!: () => void
    fake.holdStatus = new Promise<void>((resolve) => { release = resolve })
    await $.command.run(shareCommand)
    expect(await drawBandText($)).toContain('Preparing to share')
    // A prompt cannot start a turn while the share is in flight.
    expect((await $.prompt.submit(prompt('race the share'))).drop).toBeDefined()
    expect(fake.entered).toEqual([])
    await fake.settle()
    expect(await drawBandText($)).toContain('"color":"yellow"')
    release()
    await fake.settle()
    // Once the share is done, a prompt is accepted again.
    expect((await $.prompt.submit(prompt('after the share'))).drop).toBeUndefined()
    fake.expectClean()
  })

  test('a peer joins the band once their arrival settles, and leaves after a grace', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    // The first report establishes the baseline; the arrival counts only after its debounce.
    fake.presence([])
    await fake.settle()
    fake.presence([{ user_id: 'user-bob', name: 'Bob Stone' }])
    await fake.settle()
    expect(await drawBandText($)).not.toContain('Bob')
    await fake.advance(3000)
    expect(await drawBandText($)).toContain('"Bob"')
    fake.presence([])
    await fake.advance(5000)
    expect(await drawBandText($)).not.toContain('Bob')
    fake.expectClean()
  })

  // The 74 seconds this test steps through run the band's spinner frame by frame, about 600 frames.
  test("another participant's turn names its owner, counts up, and goes quiet only with nothing open", { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.turn('running', ADA, 'remote-turn')
    await fake.settle()
    expect(await drawBandText($)).toContain("Ada's agent")
    await fake.advance(12_000)
    expect(await drawBandText($)).toContain('(12s)')
    // An item still open, such as a long command, keeps the turn working however long it is silent.
    fake.upsert(remoteItem('npm test', { id: 'long', open: true }))
    await fake.advance(31_000)
    expect(await drawBandText($)).not.toContain('quiet')
    // Its completion is activity too; 30s after it, with nothing open, the turn is quiet.
    fake.upsert(remoteItem('npm test', { id: 'long' }))
    await fake.advance(29_000)
    expect(await drawBandText($)).not.toContain('quiet')
    await fake.advance(2_000)
    expect(await drawBandText($)).toContain(' quiet 31s')
    fake.turn('idle')
    await fake.settle()
    expect(await drawBandText($)).not.toContain("Ada's agent")
    fake.expectClean()
  })

  test("another participant's turn takes its owner's name once Delta resolves who requested it", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    const desktop = await $.ui.mount({ ...abovePrompt, surface: 'desktop', plugin: 'delta' })
    // Delta reports the turn before it knows the requester's user, then again once it does.
    const adaColor = `"color":"${personColor(personKey(ADA))}"`
    fake.turn('running', { user_id: null, name: null, actor_id: 'actor-ada' }, 'remote-turn')
    await fake.settle()
    expect(await drawBandText($)).toContain('An agent')
    expect(JSON.stringify(await desktop.drawn())).not.toContain(adaColor)
    // A user resolved before their name still colors the agent as theirs.
    fake.turn('running', { user_id: ADA.user_id, name: null, actor_id: 'actor-ada' }, 'remote-turn')
    await fake.settle()
    expect(await drawBandText($)).toContain('An agent')
    expect(JSON.stringify(await desktop.drawn())).toContain(adaColor)
    fake.turn('running', { ...ADA, actor_id: 'actor-ada' }, 'remote-turn')
    await fake.settle()
    expect(await drawBandText($)).toContain("Ada's agent")
    expect(JSON.stringify(await desktop.drawn())).toContain(adaColor)
    fake.expectClean()
  })

  test("another participant's agent shows what it is doing once a call or thought has been open half a second", async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    fake.turn('running', ADA, 'remote-turn')
    const tool = (id: string, title: string, open: boolean) => remoteItem('', {
      id, kind: 'tool_call', turn_id: 'remote-turn', open,
      content: { toolCallId: id, title, status: open ? 'in_progress' : 'completed' },
    })
    fake.upsert(tool('quick', 'Read src/a.rs', true))
    await fake.advance(200)
    fake.upsert(tool('quick', 'Read src/a.rs', false))
    fake.upsert(tool('test', 'cargo test -p thread', true))
    await fake.advance(300)
    // A quick call never shows, and a slow one waits out the same half second, so bursts do not flicker.
    expect(await drawBandText($)).not.toContain('Read src/a.rs')
    expect(await drawBandText($)).not.toContain('cargo test')
    await fake.advance(12_000)
    expect(await drawBandText($)).toContain('cargo test -p thread')
    expect(await drawBandText($)).toContain('(12s)')
    fake.upsert(remoteItem('', { id: 'thought', kind: 'agent_thought', turn_id: 'remote-turn', open: true, content: { text: 'Hmm' } }))
    await fake.advance(600)
    expect(await drawBandText($)).toContain('thinking')
    fake.upsert(remoteItem('', { id: 'thought', kind: 'agent_thought', turn_id: 'remote-turn', content: { text: 'Hmm' } }))
    fake.upsert(tool('test', 'cargo test -p thread', false))
    await fake.settle()
    expect(await drawBandText($)).not.toContain('thinking')
    expect(await drawBandText($)).not.toContain('cargo test')
    fake.turn('idle')
    await fake.settle()
    fake.expectClean()
  })

  test('the band uses terminal defaults and keeps the link to copy; it yields to a survey', async ($, on) => {
    const fake = fakeThreads(on)
    let configReads = 0
    on('config.list', () => { configReads++; return { value: [] } })
    const copied: string[] = []
    let refuse = false
    on('ui.copy', (_$, e) => {
      if (!refuse) copied.push(e.text)
      const value: UiCopyResult = refuse ? { isCopied: false, reason: 'no-clipboard' } : { isCopied: true }
      return { value }
    })
    await $.session.start(sessionStart)
    await fake.share($)
    const link = `https://delta.dev/join/${fake.shareId}`
    const mount = (surface: 'terminal' | 'desktop', props: Partial<{ hasSurvey: boolean; maxRows: number }> = {}) =>
      $.ui.mount({ plugin: 'delta', surface, component: 'AbovePrompt', props: { ...abovePrompt.props, ...props } })
    // A survey owns the band, and with no room at all the band is the host's.
    expect(JSON.stringify(await (await mount('terminal', { hasSurvey: true })).drawn())).not.toContain('Delta')
    expect(JSON.stringify(await (await mount('terminal', { maxRows: 0 })).drawn())).not.toContain('Delta')
    // The terminal draws the URL as an unlabelled hyperlink: a labelled one prints
    // the URL twice in a terminal Claude does not treat as hyperlink-capable. Pressing copy puts the
    // whole link on the clipboard, and says so only once the clipboard took it.
    const terminal = await mount('terminal')
    expect(JSON.stringify(await terminal.drawn())).not.toMatch(/"backgroundColor"|"dimColor"/)
    expect(await terminal.find({ text: '▏' })).toBeDefined()
    expect((await terminal.findAll({ type: 'Text', text: ' Delta' }))
      .some((element) => element.props.bold === true)).toBe(true)
    expect(configReads).toBe(0)
    expect((await terminal.find({ type: 'Link' }))?.props).toEqual({ href: link })
    await terminal.press({ key: 'copy' })
    expect(copied).toEqual([link])
    await fake.settle()
    expect(await drawBandText($)).toContain('✔ copied')
    await fake.advance(2000)
    expect(await drawBandText($)).not.toContain('✔ copied')
    refuse = true
    await terminal.press({ key: 'copy' })
    await fake.settle()
    expect(await drawBandText($)).not.toContain('✔ copied')
    // The desktop's card needs no rail, and labels its link with the short form.
    const desktop = await mount('desktop')
    expect(await desktop.find({ text: '▏' })).toBeUndefined()
    expect((await desktop.find({ type: 'Link' }))?.props).toMatchObject({ href: link, label: expect.stringContaining('…') })
    fake.expectClean()
  })
})

describe('the recording contract', () => {
  test('an out-of-range recording contract refuses to share, and a later retry re-checks', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    fake.contractRange = { min: 0, max: 0 }
    expect(await fake.share($)).toContain('Update Delta')
    expect(fake.watches).toEqual([])
    // Nothing was created, attached, published, or imported, and no record was appended.
    expect(fake.server.thread).toBeUndefined()
    expect(fake.server.mount).toBeUndefined()
    expect(fake.server.shared).toBe(false)
    expect(fake.records()).toEqual([])
    expect(fake.binding()).toBeUndefined()
    expect([...fake.files.keys()]).toEqual([])
    expect(fake.contractChecks).toBe(1)
    // The refusal is not remembered: an updated Delta shares the same session.
    fake.contractRange = undefined
    expect(await fake.share($)).toBe(`https://delta.dev/join/${fake.shareId}`)
    expect(fake.contractChecks).toBe(2)
    fake.expectClean()
  })

  test('a CLI newer than this plugin asks the person to update the plugin', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    fake.contractRange = { min: 14, max: 15 }
    expect(await fake.share($)).toContain('Update the Delta plugin')
    expect(fake.server.thread).toBeUndefined()
    expect(fake.records()).toEqual([])
    fake.expectClean()
  })

  test('a CLI that predates thread contract is treated as too old', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    fake.contractUnknownSubcommand = true
    expect(await fake.share($)).toContain('Update Delta')
    expect(fake.server.thread).toBeUndefined()
    expect(fake.records()).toEqual([])
    fake.expectClean()
  })

  test('the recording contract is checked once per session, not per command', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    const url = await fake.share($)
    expect(url).toBe(`https://delta.dev/join/${fake.shareId}`)
    // One check covers create, attach, and share, and a repeat share reuses the verdict.
    expect(fake.contractChecks).toBe(1)
    expect(await fake.share($)).toBe(url)
    expect(fake.contractChecks).toBe(1)
    fake.expectClean()
  })

  test('a resumed session refuses to participate against an incompatible contract', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('one')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const binding = structuredClone(fake.binding())
    await $.session.end(sessionEnd(fake.session))
    const watches = fake.watches.length
    // A resumed session re-checks; a Delta that now speaks only a newer contract blocks it.
    fake.contractRange = { min: 14, max: 15 }
    await $.session.start(sessionStart)
    expect(fake.binding()).toEqual(binding)
    expect(fake.watches.length).toBe(watches)
    expect(await drawBandText($)).toContain('Update the Delta plugin')
    expect(fake.logs.join('\n')).toContain('Update the Delta plugin')
    expect((await $.prompt.submit(prompt('blocked'))).drop).toContain('Update the Delta plugin')
    fake.expectClean()
  })

  test('an interrupted share negotiates the contract before recovering its outbox', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    // A thread and a queued first record, but no committed snapshot: activation recovers the
    // outbox without starting participation, which is where the contract is otherwise read.
    await seedPending(fake, [{ schemaVersion: 1, sequence: 1, update: { sessionUpdate: 'state_update', state: 'idle' } }])
    fake.setBinding(fake.session, { ...fake.binding() as object, snapshot: false })
    const checksAtAppend: number[] = []
    fake.holdRun = (operation) => { if (operation === 'append') checksAtAppend.push(fake.contractChecks) }
    // An incompatible CLI is refused before anything is appended.
    fake.contractRange = { min: 14, max: 15 }
    await $.session.start(sessionStart)
    await fake.settle()
    expect(checksAtAppend).toEqual([])
    expect(fake.logs.join('\n')).toContain('Update the Delta plugin')
    await $.session.end(sessionEnd(fake.session))
    // Against a compatible CLI the recovered first record names the producer, since Delta keeps that name.
    fake.contractRange = undefined
    const checks = fake.contractChecks
    await $.session.start(sessionStart)
    await fake.settleUntil(() => checksAtAppend.length > 0)
    expect(checksAtAppend).toEqual([checks + 1])
    expect(fake.producerNames()).toEqual(['Claude Code'])
    expect(fake.binding()).toMatchObject({ pending: [] })
    fake.expectClean()
  })

  test('a contract answer for an ended session is neither remembered nor used once it resumes', async ($, on) => {
    const fake = fakeThreads(on)
    await $.session.start(sessionStart)
    await fake.share($)
    await $.session.end(sessionEnd(fake.session))
    await seedPending(fake, [{ schemaVersion: 1, sequence: 1, update: { sessionUpdate: 'state_update', state: 'idle' } }])
    fake.setBinding(fake.session, { ...fake.binding() as object, snapshot: false })
    // Recovery asks a CLI too old for this plugin, and the session ends and resumes before the answer arrives.
    let answer!: () => void
    const held = new Promise<void>((resolve) => { answer = resolve })
    fake.holdRun = (operation) => {
      if (operation !== 'contract') return
      fake.holdRun = undefined
      return held
    }
    fake.contractRange = { min: 1, max: 4 }
    await $.session.start(sessionStart)
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    fake.contractRange = undefined
    const checks = fake.contractChecks
    await $.session.start(sessionStart)
    answer()
    await fake.settleUntil(() => fake.producerNames().length > 0)
    // The stale refusal is neither remembered nor shown: the resumed session asked again and appended once.
    expect(fake.contractChecks).toBe(checks + 1)
    expect(fake.producerNames()).toEqual(['Claude Code'])
    expect(fake.binding()).toMatchObject({ pending: [] })
    fake.expectClean()
  })
})

describe('recording titles', () => {
  test("a shared session records each new title once, a rename over Claude's own", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const transcript = transcriptCandidate(CONFIG, CHECKOUT, fake.session)
    let turns = 0
    const stop = async (...lines: object[]) => {
      fake.files.set(transcript, [...(fake.files.get(transcript) ?? '').split('\n').filter(Boolean),
        ...lines.map((line) => JSON.stringify(line))].join('\n') + '\n')
      await $.turn.start(turnStart(`turn-${++turns}`, 'hello'))
      await $.turn.complete(turnComplete(`turn-${turns}`))
      await fake.settle()
    }
    // No title yet: nothing is recorded.
    await stop({ type: 'user', message: { role: 'user', content: 'hello' } })
    expect(titles(fake)).toEqual([])
    await stop({ type: 'ai-title', aiTitle: 'Fix the parser', sessionId: fake.session })
    expect(titles(fake)).toEqual(['Fix the parser'])
    // The same title at a later turn's end is not recorded again.
    await stop()
    expect(titles(fake)).toEqual(['Fix the parser'])
    // A rename wins over a title Claude chooses after it.
    await stop({ type: 'custom-title', customTitle: 'Parser rewrite', sessionId: fake.session },
      { type: 'ai-title', aiTitle: 'Something else', sessionId: fake.session })
    expect(titles(fake)).toEqual(['Fix the parser', 'Parser rewrite'])
    expect((fake.binding() as { title?: unknown }).title).toBe('Parser rewrite')
    // Each read starts where the last one ended, never at the start of the file again.
    const reads = fake.commands.filter((argv) => argv[0] === 'tail').map((argv) => Number(argv[2]!.slice(1)))
    expect(reads[0]).toBe(1)
    expect(reads.slice(1).every((start, index) => start > reads[index]!)).toBe(true)
    fake.expectClean()
  })

  test("an automatic session takes Claude's title while its first turn runs, before its thread exists", { timeoutMs: 15_000 }, async ($, on) => {
    const fake = fakeThreads(on)
    fake.files.set(POLICY, policy('organization', 'org-1'))
    let release!: () => void
    fake.holdRun = (operation) => operation === 'attach' ? new Promise<void>((resolve) => { release = resolve }) : undefined
    fake.turns = 0
    await $.session.start(sessionStart)
    await fake.settle()
    await fake.advance(0)
    await fake.settle()
    expect((await $.prompt.submit(prompt('fix the parser'))).drop).toBeUndefined()
    await $.turn.start(turnStart('native-title'))
    fake.files.set(transcriptCandidate(CONFIG, CHECKOUT, fake.session),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Fix the parser', sessionId: fake.session }) + '\n')
    await fake.advance(TITLE_POLL_DELAYS_MS[0]!)
    // Staged while the thread is still being attached, with no reply yet and before the turn ends.
    const stored = fake.binding() as { thread?: unknown; title?: unknown }
    expect(stored.thread).toBeUndefined()
    expect(stored.title).toBe('Fix the parser')
    release()
    await fake.settle()
    await fake.advance(120_000)
    await fake.settle()
    expect(titles(fake)).toEqual(['Fix the parser'])
    fake.expectClean()
  })

  test("a shared session's thread takes Claude's title as soon as it is written, not at a reply or the turn's end", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const transcript = transcriptCandidate(CONFIG, CHECKOUT, fake.session)
    fake.files.set(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix the parser' } }) + '\n')
    const reads = () => fake.commands.filter((argv) => argv[0] === 'tail').length
    await $.turn.start(turnStart('turn-1', 'fix the parser'))
    await fake.advance(TITLE_POLL_DELAYS_MS[0]!)
    expect(titles(fake)).toEqual([])
    // Claude writes its title a moment after the prompt, while its reply is still being written.
    fake.files.set(transcript, fake.files.get(transcript)! +
      JSON.stringify({ type: 'ai-title', aiTitle: 'Fix the parser', sessionId: fake.session }) + '\n')
    await fake.advance(TITLE_POLL_DELAYS_MS[1]!)
    expect(titles(fake)).toEqual(['Fix the parser'])
    // A titled session stops polling, this turn and the next, while its transcript grows; only a turn's
    // end reads it again.
    const titled = reads()
    const reply = (uuid: string) =>
      fake.files.set(transcript, fake.files.get(transcript)! + JSON.stringify({ type: 'assistant', uuid }) + '\n')
    reply('first')
    await fake.advance(60_000)
    expect(reads()).toBe(titled)
    await $.turn.complete(turnComplete('turn-1'))
    await fake.settle()
    expect(reads()).toBe(titled + 1)
    await $.turn.start(turnStart('turn-2', 'again'))
    reply('second')
    await fake.advance(60_000)
    expect(reads()).toBe(titled + 1)
    expect(titles(fake)).toEqual(['Fix the parser'])
    fake.expectClean()
  })

  test('sharing a session Claude already titled names its thread with the share, without another turn', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    const transcript = transcriptCandidate(CONFIG, CHECKOUT, fake.session)
    // A long turn after the title, larger than the first window a read takes in, as agentic work writes.
    const work = JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(1024) } }) + '\n'
    fake.files.set(transcript, JSON.stringify({ type: 'ai-title', aiTitle: 'Fix the parser', sessionId: fake.session }) + '\n' +
      work.repeat(Math.ceil(TITLE_WINDOW_BYTES / work.length) + 1))
    // An unshared session's turn records no title.
    await $.turn.start(turnStart('turn-1', 'hello'))
    await $.turn.complete(turnComplete('turn-1'))
    await fake.advance(60_000)
    expect(fake.commands.filter((argv) => argv[0] === 'tail')).toEqual([])
    await fake.share($)
    await fake.settle()
    expect(titles(fake)).toEqual(['Fix the parser'])
    // The export reads where the transcript ends; the title's first window held no title, so the next
    // took in the whole file.
    const size = new TextEncoder().encode(fake.files.get(transcript)!).byteLength
    expect(fake.commands.filter((argv) => argv[0] === 'tail').map((argv) => argv[2])).toEqual([
      `+${size - TAIL_BYTES + 1}`, `+${size - TITLE_WINDOW_BYTES + 1}`, '+1',
    ])
    fake.expectClean()
  })

  test('/rename renames the thread at once, even while another read of the transcript runs', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    const transcript = transcriptCandidate(CONFIG, CHECKOUT, fake.session)
    const append = (row: object) => fake.files.set(transcript, (fake.files.get(transcript) ?? '') + JSON.stringify(row) + '\n')
    const rename = (args: string) => $.command.run({ ...shareCommand, command: 'rename', args })
    append({ type: 'ai-title', aiTitle: 'Fix the parser', sessionId: fake.session })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    expect(titles(fake)).toEqual(['Fix the parser'])
    expect((await rename('Parser rewrite')).text).toBe('Session renamed to: Parser rewrite')
    await fake.settle()
    expect(titles(fake)).toEqual(['Fix the parser', 'Parser rewrite'])
    // A rename while a turn's end is still reading the transcript is read after it, not dropped.
    let release!: () => void
    fake.holdTranscriptRead = new Promise<void>((resolve) => { release = resolve })
    await $.turn.start(turnStart('turn-1', 'hello'))
    append({ type: 'assistant', uuid: 'reply' })
    await $.turn.complete(turnComplete('turn-1'))
    await fake.settle()
    await rename('')
    await fake.settle()
    fake.holdTranscriptRead = undefined
    release()
    await fake.settle()
    expect(titles(fake)).toEqual(['Fix the parser', 'Parser rewrite', 'chosen-by-claude'])
    fake.expectClean()
  })

  test('a /rename while the session is being shared is delivered by the share, and never pauses it', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    let release: (() => void) | undefined
    fake.holdRun = (operation) => operation === 'attach' ? new Promise<void>((resolve) => { release = resolve }) : undefined
    await $.session.start(sessionStart)
    const shared = fake.share($)
    // The thread exists and the snapshot is staged, but the thread is not attached or published yet.
    await fake.settleUntil(() => release !== undefined)
    await $.command.run({ ...shareCommand, command: 'rename', args: 'Parser rewrite' })
    await fake.settle()
    fake.holdRun = undefined
    release!()
    expect(await shared).toBe(`https://delta.dev/join/${fake.shareId}`)
    await fake.settle()
    expect(titles(fake)).toEqual(['Parser rewrite'])
    fake.expectClean()
  })

  test("a session finds its transcript in another project's folder after a move", async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    await fake.share($)
    // A `/cd` moved the file, or Claude shortened the folder's name; the working directory's folder has none.
    const transcript = `${CONFIG}/projects/elsewhere/${fake.session}.jsonl`
    fake.files.set(`${CONFIG}/projects/other/unrelated.jsonl`, '')
    fake.files.set(transcript, JSON.stringify({ type: 'ai-title', aiTitle: 'Found it', sessionId: fake.session }) + '\n')
    await $.turn.start(turnStart('turn-1', 'hello'))
    await $.turn.complete(turnComplete('turn-1'))
    await fake.settle()
    expect(fake.records().flatMap((record) =>
      record.update?.sessionUpdate === 'session_info_update' ? [record.update.title] : [])).toEqual(['Found it'])
    expect((fake.binding() as { transcript?: unknown }).transcript).toBe(transcript)
    fake.expectClean()
  })

  test('a session that keeps no transcript stops looking for one after a few turns', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    await fake.share($)
    await fake.settle()
    // Counted from here: pruning also lists the projects when a session starts, and the share has
    // already looked once.
    const lookups = () => fake.listed.filter((path) => path === `${CONFIG}/projects`).length
    const before = lookups()
    for (let turn = 1; turn <= 5; turn++) {
      await $.turn.start(turnStart(`turn-${turn}`, 'hello'))
      await $.turn.complete(turnComplete(`turn-${turn}`))
      await fake.settle()
    }
    expect(lookups() - before).toBe(2)
    fake.expectClean()
  })

  test('a title still arrives when reading from an offset fails, and a missing transcript fails nothing', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('initial')] })
    await $.session.start(sessionStart)
    await fake.share($)
    const transcript = transcriptCandidate(CONFIG, CHECKOUT, fake.session)
    let turns = 0
    const stop = async () => {
      await $.turn.start(turnStart(`turn-${++turns}`, 'hello'))
      await $.turn.complete(turnComplete(`turn-${turns}`))
      await fake.settle()
    }
    // Neither a missing transcript nor a missing reader pauses sharing or says anything.
    await stop()
    fake.failTranscriptRead = true
    fake.files.set(transcript, JSON.stringify({ type: 'ai-title', aiTitle: 'Read whole', sessionId: fake.session }) + '\n')
    await stop()
    expect(titles(fake)).toEqual(['Read whole'])
    // The session reads its transcript whole from then on, without trying the offset read again.
    const tries = fake.commands.filter((argv) => argv[0] === 'tail').length
    fake.files.set(transcript, fake.files.get(transcript)! + JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' }) + '\n')
    await stop()
    expect(titles(fake)).toEqual(['Read whole', 'Renamed'])
    expect(fake.commands.filter((argv) => argv[0] === 'tail')).toHaveLength(tries)
    expect(fake.logs.join('\n')).not.toContain('title')
    expect((await $.prompt.submit(prompt('still sharing'))).drop).toBeUndefined()
    fake.expectClean()
  })
})

/** The titles the session recorded for its thread, in order. */
/** How many `operation` commands the plugin has run so far. */
function count(fake: ReturnType<typeof fakeThreads>, operation: string) {
  return fake.operations().filter((ran) => ran === operation).length
}

function titles(fake: ReturnType<typeof fakeThreads>) {
  return fake.records().flatMap((record) =>
    record.update?.sessionUpdate === 'session_info_update' ? [record.update.title] : [])
}
