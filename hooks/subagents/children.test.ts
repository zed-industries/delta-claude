import { describe, type Engine, expect, test as kitTest, tier } from 'claude-code/testing'
import type { On } from 'claude-code'
import {
  agentInfo, bash, CHECKOUT, childActor, fakeThreads, prompt, remoteItem, sessionEnd, sessionStart, testsWithHeldClockWait,
  turnComplete, turnStart, typedDelta, userText,
} from '../testing/fake-thread-commands'
import { cliFixture } from '../testing/cli-fixtures'
import { childKey } from './children'

tier('user')

const test = testsWithHeldClockWait(kitTest)

describe('subagents', () => {
  test('a subagent is its own child thread, prompted by its parent, with turns of its own', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    await $.session.append(childPrompt(agentId))
    await fake.settle()
    // Its first turn says whose checkout it works in, so its thread waits for that turn.
    expect(fake.server.subagents.has(agentId)).toBe(false)
    await $.turn.start({ ...turnStart('child-turn', 'Inspect the parser'), agentId } as never)
    await $.session.append({ agentId, door: 'response', uuid: 'child-answer', message: {
      type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Parser looks fine' }] } } as never)
    await $.turn.complete({ ...turnComplete('child-turn'), agentId } as never)
    await fake.settle()

    // Working in the session's checkout, its thread shares the session's worktree.
    expect(fake.server.subagents.get(agentId)).toMatchObject({
      parent: fake.threadId, name: 'Inspect the parser', sharedWorktrees: true,
    })
    const records = fake.childRecords(agentId)
    expect(records.map((record) => [record.update?.sessionUpdate, record.update?.state, record.turnSequence])).toEqual([
      ['state_update', 'running', 1], ['user_message', undefined, 1], ['agent_message', undefined, 1],
      ['state_update', 'idle', 1],
    ])
    // The parent's agent sent the prompt; the child's own output is only on the child's thread.
    expect(records[1]!.update?._meta?.delta?.sender).toEqual({ external_id: fake.session })
    expect(JSON.stringify(fake.records())).not.toContain('Parser looks fine')
    fake.expectClean()
  })

  test("a subagent's turn that ends without its saved state reports that and still ends", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('child-turn', 'Inspect the parser'), agentId } as never)
    await fake.settle()
    // The child's state file, and the store entry an earlier version of the plugin kept it in.
    for (const path of [...fake.files.keys()]) if (path.includes(`/${fake.session}/children/`)) fake.files.delete(path)
    fake.store.delete(childKey(fake.session, agentId))
    await $.turn.complete({ ...turnComplete('child-turn'), agentId } as never)
    await fake.settle()

    // The turn had ended by then, so the hook reports the failure itself rather than failing.
    expect(fake.debugLogs).toContainEqual(
      `Delta could not record the subagent ${agentId}: Error: the recorded subagent ${agentId} lost its saved state`)
  })

  test('child captures retain their timestamps until the thread exists, without holding up tools', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    let releaseCreation!: () => void
    const creation = new Promise<void>((resolve) => { releaseCreation = resolve })
    fake.holdRun = (operation) => operation === 'create' ? creation : undefined
    await $.turn.start({ ...turnStart('child-turn'), agentId } as never)
    const finishedAt = String(fake.clock.now())
    await $.tool.call({ ...bash('finished', 'echo first'), agentId } as never)
    await fake.settle()
    // Old starts are submitted unchanged; Delta, not the plugin, decides whether to refuse them.
    await fake.advance(61_000)
    const startedAt = String(fake.clock.now())
    let releaseTool!: () => void
    fake.holdTool = new Promise<void>((resolve) => { releaseTool = resolve })
    const running = $.tool.call({ ...bash('running', 'echo second'), agentId } as never)
    await fake.settle()
    expect(fake.captures).toEqual([])

    fake.holdRun = undefined
    releaseCreation()
    await fake.settleUntil(() => fake.captures.length === 3)
    const reference = fake.server.subagents.get(agentId)!.reference
    const submitted = [
      ['start', reference, 'finished', finishedAt, agentId],
      ['stop', reference, 'finished', finishedAt, agentId],
      ['start', reference, 'running', startedAt, agentId],
    ]
    expect(fake.captures).toEqual(submitted)
    await fake.advance(61_000)
    const endedAt = String(fake.clock.now())
    fake.holdTool = undefined
    releaseTool()
    await running
    await fake.settle()
    const readyAt = String(fake.clock.now())
    await $.tool.call({ ...bash('ready', 'echo third'), agentId } as never)
    await fake.settle()
    expect(fake.captures).toEqual([
      ...submitted, ['stop', reference, 'running', endedAt, agentId],
      ['start', reference, 'ready', readyAt, agentId], ['stop', reference, 'ready', readyAt, agentId],
    ])
    fake.expectClean()
  })

  test('a child with its own checkout retains captures until the mount is ready', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    fake.cwd = `${CHECKOUT}/.claude/worktrees/own-${agentId}`
    let release!: () => void
    fake.holdCheckoutMount = new Promise<void>((resolve) => { release = resolve })
    await $.turn.start({ ...turnStart('child-turn'), agentId } as never)
    await fake.settleUntil(() => fake.commands.some((argv) => argv.includes('mount') && argv.includes(fake.cwd)))
    const at = String(fake.clock.now())
    await $.tool.call({ ...bash('edit', 'echo edit'), agentId } as never)
    await fake.settle()
    expect(fake.captures).toEqual([])
    fake.holdCheckoutMount = undefined
    release()
    await fake.settle()
    const reference = fake.server.subagents.get(agentId)!.reference
    expect(fake.captures).toEqual([
      ['start', reference, 'edit', at, agentId], ['stop', reference, 'edit', at, agentId],
    ])
    fake.expectClean()
  })

  test('ending the session discards captures still waiting for a child thread', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    let release!: () => void
    const creation = new Promise<void>((resolve) => { release = resolve })
    fake.holdRun = (operation) => operation === 'create' ? creation : undefined
    await $.turn.start({ ...turnStart('child-turn'), agentId } as never)
    await $.tool.call({ ...bash('edit', 'echo edit'), agentId } as never)
    await fake.settle()
    await $.session.end(sessionEnd(fake.session))
    fake.holdRun = undefined
    release()
    await fake.settle()
    expect(fake.captures).toEqual([])
    fake.expectClean()
  })

  test("a subagent's hooks that run before its spawn resolves are recorded once it does", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    let release!: () => void
    fake.holdSpawn = new Promise<void>((resolve) => { release = resolve })
    const spawned = $.agent.spawn(spawnInput() as never)
    await fake.settle()
    // The host names the agent only after its first turn already started.
    await $.turn.start({ ...turnStart('early-turn', 'Inspect the parser'), agentId: 'agent1' } as never)
    await $.session.append(childPrompt('agent1'))
    release()
    await spawned
    await $.turn.complete({ ...turnComplete('early-turn'), agentId: 'agent1' } as never)
    await fake.settle()
    expect(fake.childRecords('agent1').map((record) => record.update?.sessionUpdate))
      .toEqual(['state_update', 'user_message', 'state_update'])
    fake.expectClean()
  })

  test("a subagent's hooks that run while its first hook finds out whether it is recorded are recorded in order", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    await spawn($)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    fake.holdStoreGet = (key) => key.startsWith('child:') ? held : undefined
    const prompted = $.session.append(childPrompt('agent1'))
    await fake.settle()
    const started = $.turn.start({ ...turnStart('late-turn', 'Inspect the parser'), agentId: 'agent1' } as never)
    await fake.settle()
    fake.holdStoreGet = undefined
    release()
    await prompted
    await started
    await $.turn.complete({ ...turnComplete('late-turn'), agentId: 'agent1' } as never)
    await fake.settle()
    expect(fake.childRecords('agent1').map((record) => record.update?.sessionUpdate))
      .toEqual(['state_update', 'user_message', 'state_update'])
    fake.expectClean()
  })

  test('forks and teammates are not recorded, nor is anything their own agents spawn', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const fork = await spawn($, { fork: true })
    const teammate = await spawn($, { isTeammate: true })
    const grandchild = await spawn($, { parentAgentId: teammate })
    for (const agentId of [fork, teammate, grandchild]) await childRun($, agentId, `${agentId}-turn`, 'done')
    await fake.settle()
    expect(fake.server.subagents.size).toBe(0)
    expect(fake.operations().filter((operation) => operation === 'create')).toHaveLength(1)
    fake.expectClean()
  })

  test("a subagent's run ends only once Delta stops syncing the worktree Claude may then remove", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    const worktree = `${CHECKOUT}/.claude/worktrees/own-${agentId}`
    fake.cwd = worktree
    let release = () => {}
    fake.holdCheckoutRelease = new Promise((resolve) => { release = resolve })
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('held-turn', 'Inspect the parser'), agentId } as never)
    let ended = false
    const ending = $.turn.complete({ ...turnComplete('held-turn'), agentId } as never).then(() => { ended = true })
    await fake.settleUntil(() => fake.releasingCheckouts.has(worktree))
    // The mount command has ended, but Delta still syncs the directory, so the hook keeps waiting.
    expect(fake.activeCheckouts.has(worktree)).toBe(false)
    await fake.advance(1_000)
    expect(ended).toBe(false)
    release()
    // The next check of the directory finds it released.
    await fake.advance(1_000)
    await ending
    expect(fake.releasingCheckouts.has(worktree)).toBe(false)
    fake.cwd = CHECKOUT
    fake.expectClean()
  })

  test("a slow check late in the wait still sees Delta stop syncing a subagent's worktree", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    const worktree = `${CHECKOUT}/.claude/worktrees/own-${agentId}`
    fake.cwd = worktree
    let release = () => {}
    fake.holdCheckoutRelease = new Promise((resolve) => { release = resolve })
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('held-turn', 'Inspect the parser'), agentId } as never)
    let ended = false
    const ending = $.turn.complete({ ...turnComplete('held-turn'), agentId } as never).then(() => { ended = true })
    await fake.settleUntil(() => fake.releasingCheckouts.has(worktree))
    // From here each check of the worktree answers only when the test lets it, as a slow Delta would.
    const checks: (() => void)[] = []
    fake.holdRun = (operation) => operation === 'list'
      ? new Promise<void>((resolve) => { checks.push(resolve) })
      : undefined
    while (!checks.length) await fake.advance(100)
    const slow = fake.listTimeouts.length - 1
    // This check takes most of the wait and finds the worktree still synced.
    await fake.advance(5_500)
    checks.shift()!()
    while (!checks.length) await fake.advance(100)
    // The next one starts with half a second of the wait left, but may take as long as the first, and
    // Delta lets go while it runs.
    expect(fake.listTimeouts).toHaveLength(slow + 2)
    expect(fake.listTimeouts[slow + 1]).toBe(fake.listTimeouts[slow])
    release()
    await fake.advance(2_000)
    checks.shift()!()
    await ending
    expect(ended).toBe(true)
    expect(fake.debugLogs.filter((log) => log.includes(agentId))).toEqual([])
    fake.holdRun = undefined
    fake.cwd = CHECKOUT
    fake.expectClean()
  })

  test("a nested subagent's thread is under its parent subagent's, which prompts it, and shares that parent's checkout", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const parent = await spawn($)
    const worktree = `${CHECKOUT}/.claude/worktrees/own-${parent}`
    fake.cwd = worktree
    await $.session.append(childPrompt(parent))
    await $.turn.start({ ...turnStart('parent-turn', 'Inspect the parser'), agentId: parent } as never)
    const nested = await spawn($, { parentAgentId: parent, description: 'Check the lexer' })
    await childRun($, nested, 'nested-turn', 'Lexer is fine')
    await fake.settle()
    const parentThread = fake.server.subagents.get(parent)!
    expect(parentThread).toMatchObject({ sharedWorktrees: false, checkout: { directory: worktree } })
    // The nested child works in its parent's worktree, so it attaches no checkout of its own.
    const child = fake.server.subagents.get(nested)!
    expect([child.parent, child.sharedWorktrees, child.checkout])
      .toEqual([parentThread.reference, true, undefined])
    expect(fake.childRecords(nested)[1]!.update?._meta?.delta?.sender).toEqual({ external_id: parent })
    await $.turn.complete({ ...turnComplete('parent-turn'), agentId: parent } as never)
    fake.cwd = CHECKOUT
    await fake.settle()
    fake.expectClean()
  })

  for (const foreground of [false, true]) {
    test(`a ${foreground ? 'foreground' : 'background'} subagent someone takes over in Delta is stopped`, async ($, on) => {
      const fake = await sharedSession($, on)
      await mainTurn($, 'main')
      fake.fenceChildTurns.add(1)
      // A foreground subagent runs while its Agent call waits for it.
      let agentId = ''
      fake.spawnForAgentCall = async () => {
        agentId = await spawn($)
        await $.session.append(childPrompt(agentId))
        await $.turn.start({ ...turnStart('fenced-turn', 'Inspect the parser'), agentId } as never)
        await fake.settle()
        return { agentId }
      }
      await $.tool.call(agentCall({ run_in_background: !foreground }) as never)
      await fake.settle()
      if (foreground) {
        expect(fake.aborts).toEqual(['main'])
        expect(fake.taskStops).toEqual([])
      } else {
        expect(fake.taskStops).toEqual([agentId])
        expect(fake.aborts).toEqual([])
      }
      fake.expectClean()
    })
  }

  test('a subagent queues while Delta is unreachable and is delivered on retry', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    fake.childAppendOffline = true
    const agentId = await spawn($)
    await childRun($, agentId, 'offline-turn', 'Queued answer')
    await fake.settle()
    expect(fake.childRecords(agentId)).toEqual([])
    fake.childAppendOffline = false
    await fake.advance(60_000)
    await fake.settle()
    expect(fake.childRecords(agentId)).toHaveLength(4)
    fake.expectClean()
  })

  test('sharing records the subagents that already ran, and a running one once its run ends', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('delegate')] })
    await $.session.start(sessionStart)
    fake.agents = [
      agentInfo({ id: 'earlier', description: 'Read the docs', type: 'general-purpose', status: 'completed' }),
      agentInfo({ id: 'running', description: 'Run the tests', type: 'general-purpose', status: 'running' }),
      { id: 'mate', description: 'Teammate', type: 'teammate', status: 'idle', teammateId: 'mate@team' } as never,
    ]
    // A finished foreground agent is no longer listed; only its call's result names it.
    fake.summaries = [{ role: 'assistant', text: '', toolUses: [{
      tool_use_id: 'call', tool: 'Agent', input: { description: 'Check the lexer', subagent_type: 'general-purpose' },
      result: { status: 'completed', agentId: 'vanished' },
    }, {
      // Its isolated worktree may already be gone, so its thread neither shares nor attaches one.
      tool_use_id: 'isolated-call', tool: 'Agent',
      input: { description: 'Fix the lexer', subagent_type: 'general-purpose', isolation: 'worktree' },
      result: { status: 'completed', agentId: 'isolated' },
    }, {
      // A worktree Claude kept remains attached after its mount is stopped.
      tool_use_id: 'kept-call', tool: 'Agent',
      input: { description: 'Rename the lexer', subagent_type: 'general-purpose', isolation: 'worktree' },
      result: { status: 'completed', agentId: 'kept', worktreePath: `${CHECKOUT}/.claude/worktrees/agent-kept` },
    }] }]
    fake.agentMessages.set('kept', [userText('Rename the lexer'), answer('Renamed')])
    fake.agentMessages.set('isolated', [userText('Fix the lexer'), answer('Lexer fixed')])
    fake.agentMessages.set('earlier', [userText('Read the docs'), answer('Docs read')])
    fake.agentMessages.set('running', [userText('Run the tests'), answer('Tests pass')])
    fake.agentMessages.set('vanished', [userText('Check the lexer'), answer('Lexer is fine')])
    await fake.share($)
    await fake.settle()
    expect([...fake.server.subagents.keys()].sort()).toEqual(['earlier', 'isolated', 'kept', 'running', 'vanished'])
    expect(Object.fromEntries([...fake.server.subagents].map(([id, child]) => [id, child.sharedWorktrees]))).toEqual({
      earlier: true, isolated: false, kept: false, running: true, vanished: true,
    })
    expect(fake.server.subagents.get('kept')?.checkout?.directory).toBe(`${CHECKOUT}/.claude/worktrees/agent-kept`)
    expect(fake.server.subagents.get('vanished')?.name).toBe('Check the lexer')
    expect(fake.childRecords('vanished')).toHaveLength(2)
    const earlier = fake.childRecords('earlier')
    expect(earlier.map((record) => [record.update?.sessionUpdate, record.turnSequence])).toEqual([
      ['user_message', undefined], ['agent_message', undefined],
    ])
    expect(earlier[0]!.update?._meta?.delta?.sender).toEqual({ external_id: fake.session })
    // The running agent shows as running at once; its live rows are left to the read of its whole
    // transcript when it ends, which is recorded in that turn.
    const turn = (agentId: string) => fake.childRecords(agentId)
      .map((record) => [record.update?.state ?? record.update?.content?.[0]?.text, record.turnSequence])
    expect(turn('running')).toEqual([['running', 1]])
    await $.session.append({ agentId: 'running', door: 'response', uuid: 'live', message: {
      type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Tests pass' }] } } as never)
    await $.turn.complete({ ...turnComplete('running-turn'), agentId: 'running' } as never)
    await fake.settle()
    expect(turn('running')).toEqual([['running', 1], ['Run the tests', 1], ['Tests pass', 1], ['idle', 1]])
    fake.expectClean()
  })

  test('a subagent whose spawning agent cannot be read is recorded as sharing its parent checkout', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('delegate')] })
    await $.session.start(sessionStart)
    fake.agents = [
      agentInfo({ id: 'outer', description: 'Plan the fix', type: 'general-purpose', status: 'completed' }),
      agentInfo({ id: 'nested', description: 'Check the parser', type: 'general-purpose', status: 'completed', parentId: 'outer' }),
    ]
    fake.unreadableAgents.add('outer')
    await fake.share($)
    await fake.settle()
    expect(fake.server.subagents.get('nested')?.sharedWorktrees).toBe(true)
    fake.expectClean()
  })

  test('a subagent running when sharing starts stops when Delta takes it over, and its own checkout reaches Delta', async ($, on) => {
    const fake = fakeThreads(on, { messages: [userText('delegate')] })
    await $.session.start(sessionStart)
    fake.agents = [agentInfo({ id: 'apart', description: 'Fix the lexer', type: 'general-purpose', status: 'running' })]
    fake.summaries = [{ role: 'assistant', text: '', toolUses: [{
      tool_use_id: 'apart-call', tool: 'Agent',
      input: { description: 'Fix the lexer', subagent_type: 'general-purpose', isolation: 'worktree', run_in_background: true },
      result: { status: 'async_launched', agentId: 'apart', description: 'Fix the lexer' },
    }] }]
    fake.agentMessages.set('apart', [userText('Fix the lexer'), answer('Lexer fixed')])
    await fake.share($)
    await fake.settle()
    expect(fake.server.subagents.get('apart')?.sharedWorktrees).toBe(false)

    // Someone takes it over in Delta: its running turn is superseded, and Claude stops it.
    fake.supersedeChild('apart')
    await fake.settle()
    expect(fake.taskStops).toEqual(['apart'])

    // Its run ends in its isolated checkout; the mount stops but membership remains.
    const worktree = `${CHECKOUT}/.claude/worktrees/agent-apart`
    fake.cwd = worktree
    await $.turn.complete({ ...turnComplete('apart-turn'), agentId: 'apart' } as never)
    fake.cwd = CHECKOUT
    await fake.settle()
    expect(fake.server.subagents.get('apart')?.checkout?.directory).toBe(worktree)
    expect(fake.activeCheckouts.has(worktree)).toBe(false)
    fake.expectClean()
  })

  test('a refusal Delta calls permanent stops recording the subagent, once', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    fake.commandFault = permanentRefusal
    const logged = fake.logs.length
    const agentId = await spawn($)
    await childRun($, agentId, 'child-turn', 'Parser looks fine')
    await fake.settle()
    await fake.advance(60_000)
    expect(fake.server.subagents.has(agentId)).toBe(false)
    expect(fake.logs.slice(logged).filter((line) => line.includes('Delta stopped recording the subagent'))).toHaveLength(1)
    fake.commandFault = undefined
  })

  test('a restart delivers what a subagent queued and closes the turn it left open', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    fake.childAppendOffline = true
    const agentId = await spawn($)
    await $.turn.start({ ...turnStart('interrupted', 'Inspect the parser'), agentId } as never)
    await fake.settleUntil(() => fake.childWatches.has(agentId))
    const watch = fake.childWatches.get(agentId)!
    watch.exit(1)
    await fake.settleUntil(() => watch.closed)
    await $.session.end({ reason: 'other', sessionId: fake.session, resume: { id: fake.session } } as never)
    await fake.advance(1_000)
    expect(fake.childWatches.get(agentId)).toBe(watch)
    fake.childAppendOffline = false
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.childRecords(agentId).map((record) => [record.update?.state, record.update?.stopReason]))
      .toEqual([['running', undefined], ['idle', 'cancelled']])
    fake.expectClean()
  })
})

describe('isolated subagents', () => {
  test('a restarted subagent retries a lost attach receipt with the same worktree', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    const worktree = `${CHECKOUT}/.claude/worktrees/agent-${agentId}`
    fake.worktreeDirectories.add(worktree)
    fake.cwd = worktree
    fake.commandFault = {
      operation: 'attach', after: true, retryable: true, code: 'app_unavailable', message: 'lost reply',
    }
    await $.turn.start({ ...turnStart('interrupted'), agentId } as never)
    await fake.settle()
    const child = fake.server.subagents.get(agentId)!
    const attached = child.checkout
    expect(attached?.directory).toBe(worktree)
    expect(fake.activeCheckouts.has(worktree)).toBe(false)

    await $.session.end(sessionEnd(fake.session))
    fake.commandFault = undefined
    fake.cwd = CHECKOUT
    await $.session.start(sessionStart)
    await fake.settle()
    const attempts = fake.commands.filter((argv) => argv.includes('attach') && argv.includes(child.thread))
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toEqual(attempts[0])
    expect(child.checkout).toEqual(attached)
    expect(fake.childRecords(agentId).map((record) => record.update?.state)).toEqual(['running', 'idle'])
    fake.expectClean()
  })

  test("an isolated subagent records Claude's worktree as its own checkout while each run goes on", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    let agentId = ''
    fake.spawnForAgentCall = async () => {
      agentId = await spawn($, { description: 'Fix the lexer' })
      const worktree = `${CHECKOUT}/.claude/worktrees/agent-${agentId}`
      fake.worktreeDirectories.add(worktree)
      fake.cwd = worktree
      await childRun($, agentId, 'isolated-turn', 'Fixed the lexer')
      fake.cwd = CHECKOUT
      return { agentId }
    }
    await $.tool.call(agentCall({ isolation: 'worktree' }) as never)
    expect(fake.agentCalls.at(-1)?.isolation).toBe('worktree')
    await fake.settle()
    const worktree = `${CHECKOUT}/.claude/worktrees/agent-${agentId}`
    const child = fake.server.subagents.get(agentId)!
    expect(child).toMatchObject({ sharedWorktrees: false, name: 'Fix the lexer' })
    expect(child.checkout?.directory).toBe(worktree)
    // Claude's worktree stays where Claude made it, and Delta stops syncing it once the run ends.
    expect(fake.linkCommands).toEqual([])
    expect(fake.activeCheckouts.has(worktree)).toBe(false)
    const reference = child.checkout?.reference

    // A resumed run syncs the same worktree again, under the identity its first run created, and its
    // tools wait for the mount, which brings in what Delta changed since.
    fake.server.threads.set(child.reference, { thread: child.thread, name: child.name, worktrees: [], items: [] })
    expect(await $.session.send({ to: agentId, text: 'Again' } as never)).toEqual({ isDelivered: true })
    fake.cwd = worktree
    const mounts = () => fake.commands.filter((argv) => argv.includes('mount') && argv.includes(worktree)).length
    const earlier = mounts()
    let release!: () => void
    fake.holdCheckoutMount = new Promise<void>((resolve) => { release = resolve })
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('resumed-turn', 'Inspect the parser'), agentId } as never)
    let ran = false
    const call = Promise.resolve($.tool.call({ ...bash('look', 'git log'), agentId } as never)).then(() => { ran = true })
    await fake.settleUntil(() => mounts() > earlier)
    await fake.settle()
    expect(ran).toBe(false)
    fake.holdCheckoutMount = undefined
    release()
    await call
    await $.session.append({ agentId, door: 'response', uuid: 'resumed-turn-answer', message: {
      type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Fixed it again' }] } } as never)
    await $.turn.complete({ ...turnComplete('resumed-turn'), agentId } as never)
    fake.cwd = CHECKOUT
    await fake.settle()
    expect(fake.server.subagents.get(agentId)?.checkout).toEqual({ directory: worktree, reference })
    expect(fake.commands.filter((argv) => argv.at(-1) === worktree && argv.includes('create'))).toHaveLength(1)
    await $.turn.complete(turnComplete('main'))
    await $.session.end(sessionEnd(fake.session))
    await fake.settle()
    expect(fake.linkCommands).toEqual([])
    expect(fake.commands.some((argv) => argv[0] === 'git' && argv[1] === 'worktree')).toBe(false)
    expect(fake.worktreeDirectories.has(worktree)).toBe(true)
    fake.expectClean()
  })

  test("a subagent's run that ends before its checkout mounts waits for the mount, so Delta adopts what it did", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    const worktree = `${CHECKOUT}/.claude/worktrees/agent-${agentId}`
    fake.worktreeDirectories.add(worktree)
    fake.cwd = worktree
    let release!: () => void
    fake.holdCheckoutMount = new Promise<void>((resolve) => { release = resolve })
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('quick-turn', 'Inspect the parser'), agentId } as never)
    await fake.settleUntil(() => fake.commands.some((argv) => argv.includes('mount') && argv.includes(worktree)))
    let ended = false
    const end = Promise.resolve($.turn.complete({ ...turnComplete('quick-turn'), agentId } as never)).then(() => { ended = true })
    // Past the run end's delivery budget, but within the mount's.
    await fake.advance(5_000)
    expect(ended).toBe(false)
    fake.holdCheckoutMount = undefined
    release()
    await end
    // The mount became ready, so Delta adopted the worktree, before the run's end stopped it.
    expect(fake.mountStreams.some((watch) => watch.argv.includes(worktree))).toBe(true)
    expect(fake.activeCheckouts.has(worktree)).toBe(false)
    fake.cwd = CHECKOUT
    fake.expectClean()
  })

  test("Claude's worktrees a session left moved aside are put back when the next one starts, unless a fork still has their place", async ($, on) => {
    const fake = fakeThreads(on)
    const folder = `${CHECKOUT}/.claude/worktrees`
    fake.files.set(`${CHECKOUT}/.git/HEAD`, 'ref: refs/heads/main\n')
    for (const name of ['agent-gone', 'agent-bare', 'agent-live']) fake.worktreeDirectories.add(`${folder}/${name}.claude-worktree`)
    fake.links.set(`${folder}/agent-gone`, '/gone/fork')
    fake.danglingLinks.add(`${folder}/agent-gone`)
    fake.links.set(`${folder}/agent-live`, `${CHECKOUT}/.delta/worktrees/other/repo`)
    await $.session.start(sessionStart)
    await fake.settle()
    expect(fake.linkCommands).toEqual([
      `rm -- ${folder}/agent-gone`, `mv -- ${folder}/agent-gone.claude-worktree ${folder}/agent-gone`,
      `mv -- ${folder}/agent-bare.claude-worktree ${folder}/agent-bare`,
    ])
    expect(fake.links.get(`${folder}/agent-live`)).toBe(`${CHECKOUT}/.delta/worktrees/other/repo`)
  })

})

describe('Delta threads as subagents', () => {
  test('a message to a thread of the conversation runs it here, recorded on that thread, and the parent hears its reply', async ($, on) => {
    const fake = await sharedSession($, on)
    fake.server.worktrees = [{ reference: 'worktree-1#t=1', name: 'repo' }]
    fake.live()!.frame({ type: 'worktrees', worktrees: fake.server.worktrees })
    await mainTurn($, 'main')
    await $.turn.complete(turnComplete('main'))
    fake.server.threads.set('root#s=notes', {
      thread: 'notes-thread', name: 'Release notes', worktrees: [{ reference: 'worktree-1#t=1', name: 'repo' }],
      items: [remoteItem('We should ship release notes', { id: 'ask' })],
    })
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    await fake.settle()
    expect(notes(fake).join('\n')).toContain('"Release notes" (inactive)')

    const creates = fake.operations().filter((operation) => operation === 'create').length
    // The plugin's spawn answers without the agent's ID, so the subagent's first hook names it.
    const sending = $.session.send({ to: 'Release notes', text: 'Write RELEASE.md' } as never)
    await fake.settle()
    const agentId = threadAgent(fake)
    await $.turn.start({ ...turnStart('notes-turn'), agentId } as never)
    await $.session.append({ agentId, door: 'prompt', uuid: 'adopted-prompt', message: {
      type: 'user', role: 'user', content: [{ type: 'text', text: 'the history, then Write RELEASE.md' }] } } as never)
    expect(await sending).toEqual({ isDelivered: true })
    // The plugin ran the thread itself: Claude delivered nothing.
    expect(fake.sends).toEqual([])
    await $.session.append({ agentId, door: 'response', uuid: 'notes-answer', message: {
      type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Wrote RELEASE.md' }] } } as never)
    fake.agentSummaries.set(agentId, [{ role: 'assistant', text: 'Wrote RELEASE.md', toolUses: [] }])
    await $.turn.complete({ ...turnComplete('notes-turn'), agentId } as never)
    await fake.settle()

    // Its turn is recorded on the existing thread, prompted with the message alone; no thread was created.
    const recorded = fake.server.subagents.get(agentId)!
    expect(recorded.thread).toBe('notes-thread')
    expect(fake.operations().filter((operation) => operation === 'create')).toHaveLength(creates)
    const records = fake.childRecords(agentId)
    expect(records.map((record) => [record.update?.sessionUpdate, record.update?.content?.[0]?.text ?? record.update?.state]))
      .toEqual([['state_update', 'running'], ['user_message', 'Write RELEASE.md'], ['agent_message', 'Wrote RELEASE.md'], ['state_update', 'idle']])
    expect(records[1]!.update?._meta?.delta?.sender).toEqual({ external_id: fake.session })
    expect(fake.entered.at(-1)?.text).toBe('The Delta thread "Release notes" finished its turn. Its reply:\n\nWrote RELEASE.md')
    fake.expectClean()
  })

  test('/delta pause leaves a running thread run the mount it works in until the session ends', async ($, on) => {
    const fake = await sharedSession($, on)
    fake.server.worktrees = [{ reference: 'worktree-1#t=1', name: 'repo' }]
    const tree = { reference: 'notes-tree#t=1', name: 'notes' }
    fake.server.threads.set('root#s=notes', { thread: 'notes-thread', name: 'Release notes', worktrees: [tree], items: [] })
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    fake.mountReply = (owner) => cliFixture('mount', { thread_id: 'notes-thread', owner, directory: '/mounts/notes',
      worktrees: [{ ...tree, directory: '/mounts/notes/notes', state: 'mounted' }] })
    await fake.settle()
    const sending = $.session.send({ to: 'Release notes', text: 'Write RELEASE.md' } as never)
    await fake.settle()
    const agentId = threadAgent(fake)
    await $.turn.start({ ...turnStart('first'), agentId } as never)
    expect(await sending).toEqual({ isDelivered: true })
    await fake.settle()
    const owner = fake.mountRequests.at(-1)!.owner

    expect((await $.command.run(typedDelta('pause'))).text).toStartWith('Delta is paused for this session')
    await fake.settle()
    expect(fake.unmounts).toEqual([])
    await $.session.end(sessionEnd(fake.session))
    await fake.settle()
    expect(fake.unmounts.map((unmount) => unmount.owner)).toEqual([owner])
  })

  test("a thread run's own mount is released after 5 idle minutes and mounted again when it resumes", async ($, on) => {
    const fake = await sharedSession($, on)
    fake.server.worktrees = [{ reference: 'worktree-1#t=1', name: 'repo' }]
    const tree = { reference: 'notes-tree#t=1', name: 'notes' }
    fake.server.threads.set('root#s=notes', { thread: 'notes-thread', name: 'Release notes', worktrees: [tree], items: [] })
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    let directory = '/mounts/notes'
    fake.mountReply = (owner) => cliFixture('mount', { thread_id: 'notes-thread', owner, directory,
      worktrees: [{ ...tree, directory: `${directory}/notes`, state: 'mounted' }] })
    await fake.settle()
    const sending = $.session.send({ to: 'Release notes', text: 'Write RELEASE.md' } as never)
    await fake.settle()
    const agentId = threadAgent(fake)
    await $.turn.start({ ...turnStart('first'), agentId } as never)
    expect(await sending).toEqual({ isDelivered: true })
    await $.turn.complete({ ...turnComplete('first'), agentId } as never)
    await fake.settle()
    const owner = fake.mountRequests.at(-1)!.owner
    const run = async (turnId: string, text: string) => {
      expect(await $.session.send({ to: 'Release notes', text } as never)).toEqual({ isDelivered: true })
      await $.turn.start({ ...turnStart(turnId), agentId } as never)
      await $.turn.complete({ ...turnComplete(turnId), agentId } as never)
      await fake.settle()
    }

    // A resume within the idle time keeps the mount, and its end starts the idle time again.
    await fake.advance(4 * 60_000)
    await run('second', 'Add a summary')
    expect(fake.mountRequests).toHaveLength(1)
    // Claude Code ignores a plugin spawn's `cwd`, so each run is told to work in the worktree's checkout.
    expect(fake.sends.at(-1)!.text).toStartWith('[Delta] This thread\'s worktree is checked out at /mounts/notes/notes.')
    await fake.advance(4 * 60_000)
    expect(fake.unmounts).toEqual([])
    await fake.advance(2 * 60_000)
    expect(fake.unmounts.map((unmount) => unmount.owner)).toEqual([owner])

    // A later resume mounts it again under the same owner, and hears where its worktrees moved.
    directory = '/mounts/notes-2'
    await run('third', 'Fix a typo')
    expect(fake.mountRequests.map((request) => request.owner)).toEqual([owner, owner])
    expect(fake.sends.at(-1)!.text).toStartWith("[Delta] This thread's checkout moved; the directory you worked in before is gone. This thread's worktree is checked out at /mounts/notes-2/notes.")
    fake.expectClean()
  })

  test('each session is told which threads it can message, even when an earlier session in the process was told the same', async ($, on) => {
    const fake = await sharedSession($, on)
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    await fake.settle()
    expect(notes(fake).filter((note) => note.includes('"Release notes"'))).toHaveLength(1)

    // Another session in this process records the same conversation and is told again.
    const first = fake.session
    const binding = fake.binding(first) as Record<string, unknown>
    await $.session.end(sessionEnd(first))
    fake.session = 'second-session'
    fake.producer = first
    fake.setBinding(fake.session, { ...binding, session: fake.session, producer: first })
    await $.session.start(sessionStart)
    await fake.settle()
    // The second session watches the thread once a prompt needs it.
    expect((await $.prompt.submit(prompt('continue'))).drop).toBeUndefined()
    await fake.settle()
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    await fake.settle()
    expect(notes(fake).filter((note) => note.includes('"Release notes"'))).toHaveLength(2)
  })

  test('a message to a thread is not delivered when no subagent starts for it', async ($, on) => {
    const fake = await sharedSession($, on)
    fake.server.worktrees = [{ reference: 'worktree-1#t=1', name: 'repo' }]
    fake.live()!.frame({ type: 'worktrees', worktrees: fake.server.worktrees })
    await mainTurn($, 'main')
    await $.turn.complete(turnComplete('main'))
    fake.server.threads.set('root#s=notes', {
      thread: 'notes-thread', name: 'Release notes', worktrees: [{ reference: 'worktree-1#t=1', name: 'repo' }],
      items: [remoteItem('We should ship release notes', { id: 'ask' })],
    })
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'inactive' })
    await fake.settle()
    // No subagent's hook names it within the wait.
    const sending = $.session.send({ to: 'Release notes', text: 'Write RELEASE.md' } as never)
    await fake.advance(5_000)
    expect(await sending).toEqual({ isDelivered: false, reason: 'Claude started no subagent to run the Delta thread "Release notes".' })
    expect(fake.server.subagents.size).toBe(0)
    fake.expectClean()
  })

  test('Claude takes over a thread someone else is running only when the person agrees', async ($, on) => {
    const fake = await sharedSession($, on)
    fake.server.worktrees = [{ reference: 'worktree-1#t=1', name: 'repo' }]
    fake.live()!.frame({ type: 'worktrees', worktrees: fake.server.worktrees })
    fake.server.threads.set('root#s=notes', {
      thread: 'notes-thread', name: 'Release notes', worktrees: [{ reference: 'worktree-1#t=1', name: 'repo' }],
      items: [remoteItem('We should ship release notes', { id: 'ask' })], runningBy: 'Antonio',
    })
    fake.child({ thread_id: 'notes-thread', reference: 'root#s=notes', kind: 'subthread', name: 'Release notes', status: 'running' })
    await fake.settle()
    const send = () => $.session.send({ to: 'Release notes', text: 'Write RELEASE.md' } as never)

    // A session no one can answer leaves the thread alone without asking.
    fake.questions.length = 0
    fake.surfaces = []
    expect(await send()).toMatchObject({ isDelivered: false, reason: expect.stringContaining('running in Delta (Antonio)') })
    expect(fake.questions).toHaveLength(0)

    // Asked, the person may leave it running.
    fake.surfaces = ['terminal']
    const answer = (choice: string) => (question: any) => ({ result: { answers: { [question.questions[0].question]: choice } } })
    fake.answerQuestion = answer('Leave it running')
    expect(await send()).toMatchObject({ isDelivered: false })
    expect(fake.questions.at(-1)?.questions[0].question).toBe('Claude wants to take over "Release notes", which Antonio is running in Delta. Take it over?')

    // Or let Claude take it over.
    fake.answerQuestion = answer('Take it over')
    const taking = send()
    await fake.settle()
    await $.session.append(childPrompt(threadAgent(fake)))
    expect(await taking).toEqual({ isDelivered: true })
  })

  test('a subagent resumed by a message hears what happened in Delta since it last ran, and its message is recorded', async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    await childRun($, agentId, 'first-turn', 'Parser looks fine')
    await fake.settle()
    const child = fake.server.subagents.get(agentId)!
    fake.server.threads.set(child.reference, {
      thread: child.thread, name: child.name, worktrees: [],
      items: [
        remoteItem('Parser looks fine', { id: 'own', kind: 'agent_message', turn_id: '1', author: { user_id: null, name: 'Claude Code', actor_id: childActor(agentId) } }),
        remoteItem('Also check the lexer', { id: 'ask' }),
        remoteItem('The lexer is fine too', { id: 'delta', kind: 'agent_message', turn_id: 'delta-turn', author: { user_id: null, name: 'Delta agent' } }),
      ],
    })
    fake.child({ thread_id: child.thread, reference: child.reference, kind: 'subthread', name: child.name, status: 'inactive' })
    await fake.settle()

    expect(await $.session.send({ to: 'Inspect the parser', text: 'Summarize both' } as never)).toEqual({ isDelivered: true })
    // Claude's own delivery resumes it, readdressed to the agent and told what it missed.
    const [sent] = fake.sends
    expect(sent!.to).toBe(agentId)
    for (const part of ['Also check the lexer', 'The lexer is fine too', 'Summarize both']) expect(sent!.text).toContain(part)
    expect(sent!.text).not.toContain('Parser looks fine')
    // The resumed run's prompt row holds what Claude delivered, with the history.
    await $.session.append({ agentId, door: 'prompt', uuid: 'resumed-prompt', message: {
      type: 'user', role: 'user', content: [{ type: 'text', text: sent!.text }] } } as never)
    await $.turn.start({ ...turnStart('second-turn'), agentId } as never)
    await $.turn.complete({ ...turnComplete('second-turn'), agentId } as never)
    await fake.settle()
    const prompts = fake.childRecords(agentId).filter((record) => record.update?.sessionUpdate === 'user_message')
    expect(prompts.map((record) => [record.update?.content?.[0]?.text, record.turnSequence]))
      .toEqual([['Inspect the parser', 1], ['Summarize both', 5]])

    // Delta reports the resumed turn's end too; it was Claude's own, so the parent hears nothing of it.
    const reports = () => notes(fake).filter((note) => note.includes('ran a turn in the thread'))
    fake.server.threads.get(child.reference)!.items.push(
      remoteItem('Both are fine', { id: 'own-2', kind: 'agent_message', turn_id: '3', author: { user_id: null, name: 'Claude Code', actor_id: childActor(agentId) } }))
    fake.child({ thread_id: child.thread, reference: child.reference, kind: 'subthread', name: child.name, status: 'running' })
    fake.child({ thread_id: child.thread, reference: child.reference, kind: 'subthread', name: child.name, status: 'inactive' })
    await fake.settle()
    expect(reports()).toEqual([])
    fake.expectClean()
  })

  test("a takeover in Delta stops a running subagent at once, and the parent hears Delta's reply, then later Delta turns as context", async ($, on) => {
    const fake = await sharedSession($, on)
    await mainTurn($, 'main')
    const agentId = await spawn($)
    await $.session.append(childPrompt(agentId))
    await $.turn.start({ ...turnStart('long-tool', 'Inspect the parser'), agentId } as never)
    await fake.settleUntil(() => fake.childRecords(agentId).some((record) =>
      record.update?.sessionUpdate === 'state_update' && record.update.state === 'running') &&
      fake.childWatches.has(agentId))
    const appends = fake.operations().filter((operation) => operation === 'append').length
    // Delta takes over during a disconnect while the child is in a long tool call with no appends.
    const watch = fake.childWatches.get(agentId)!
    watch.frame(cliFixture('error', { error: { code: 'failed', reason: 'remote', message: 'disconnected', retryable: true } }))
    await fake.settleUntil(() => watch.closed)
    fake.supersedeChild(agentId)
    await fake.advance(1_000)
    await fake.settleUntil(() => fake.taskStops.includes(agentId))
    expect(fake.taskStops).toEqual([agentId])
    expect(fake.operations().filter((operation) => operation === 'append')).toHaveLength(appends)
    // Claude ends the stopped run; its watch closes with the turn, and it is stopped only once.
    await $.turn.complete({ ...turnComplete('long-tool'), agentId, isAborted: true } as never)
    await $.turn.complete(turnComplete('main'))
    await fake.settle()
    expect(fake.childWatches.get(agentId)?.closed).toBe(true)
    expect(fake.taskStops).toEqual([agentId])

    const child = fake.server.subagents.get(agentId)!
    const items = [remoteItem('Inspect the parser', { id: 'prompt', author: null })]
    fake.server.threads.set(child.reference, { thread: child.thread, name: child.name, worktrees: [], items })
    const status = (value: string) =>
      fake.child({ thread_id: child.thread, reference: child.reference, kind: 'subthread', name: child.name, status: value })
    status('running')
    items.push(remoteItem('The parser is fine', { id: 'reply', kind: 'agent_message', turn_id: 'delta-1', author: { user_id: null, name: 'Delta agent' } }))
    status('inactive')
    await fake.settle()
    // The parent waited on that turn, so its reply starts a turn of the parent's own.
    expect(fake.entered.at(-1)?.text).toContain('Delta agent ran a turn in the thread "Inspect the parser" in Delta')
    expect(fake.entered.at(-1)?.text).toContain('The parser is fine')
    const entered = fake.entered.length

    status('running')
    items.push(remoteItem('Check the lexer too', { id: 'ask-2' }))
    items.push(remoteItem('The lexer is fine', { id: 'reply-2', kind: 'agent_message', turn_id: 'delta-2', author: { user_id: null, name: 'Delta agent' } }))
    status('inactive')
    await fake.settle()
    // Nobody waits on this one: it is context for the parent's next turn, reported from where the last report ended.
    expect(fake.entered).toHaveLength(entered)
    const report = notes(fake).at(-1)!
    expect(report).toContain('The lexer is fine')
    expect(report).not.toContain('The parser is fine')
    fake.expectClean()
  })
})

/** The rows the plugin added to Claude's context. */
function notes(fake: ReturnType<typeof fakeThreads>): string[] {
  return fake.stored.filter((row) => isPluginOrigin(row.origin)).flatMap((row) =>
    row.content.flatMap((block) => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
}

/** Whether a stored row's origin names a plugin. */
function isPluginOrigin(origin: unknown): boolean {
  return typeof origin === 'object' && origin !== null && 'kind' in origin && origin.kind === 'plugin'
}

const answer = (value: string) => ({ role: 'assistant' as const, content: [{ type: 'text' as const, text: value }] })

/** A child thread's creation refused with an error Delta says retrying will not fix. */
const permanentRefusal = {
  operation: 'create', code: 'failed', reason: 'remote_refused', retryable: false,
  message: 'the server will not serve this request',
}

/** A session shared before the test's subagents run. */
async function sharedSession($: Engine, on: On) {
  const fake = fakeThreads(on)
  await $.session.start(sessionStart)
  await fake.share($)
  return fake
}

async function mainTurn($: Engine, turnId: string) {
  await $.prompt.submit(prompt('delegate'))
  await $.turn.start(turnStart(turnId))
}

function spawnInput(fields: Record<string, unknown> = {}) {
  return {
    tool_use_id: 'agent-call', prompt: 'Inspect the parser', description: 'Inspect the parser',
    subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'test-model',
    background: true, fork: false, ...fields,
  }
}

/** An Agent tool call, as the model makes it. */
function agentCall(fields: Record<string, unknown> = {}) {
  return {
    tool: 'Agent', tool_use_id: 'agent-call', subagent_type: 'general-purpose', description: 'Fix the lexer',
    prompt: 'Inspect the parser', ...fields,
  }
}

/** The subagent Claude starts for the plugin's own spawn, as `$.agent.list()` names it: by the thread's name. */
function threadAgent(fake: ReturnType<typeof fakeThreads>): string {
  const agentId = `thread-agent${fake.agents.length + 1}`
  fake.agents.push(agentInfo({ id: agentId, description: 'Release notes', type: 'general-purpose', status: 'running' }))
  return agentId
}

/** Spawn a subagent as the Agent tool does and return the agent ID the host gave it. */
async function spawn($: Engine, fields: Record<string, unknown> = {}): Promise<string> {
  const result = await $.agent.spawn(spawnInput(fields) as never) as { agentId?: string }
  return result.agentId!
}

function childPrompt(agentId: string) {
  return { agentId, door: 'prompt', uuid: `${agentId}-prompt`, message: {
    type: 'user', role: 'user', content: [{ type: 'text', text: 'Inspect the parser' }] } } as never
}

/** One run of a subagent: its prompt, its turn, and its answer. */
async function childRun($: Engine, agentId: string, turnId: string, reply: string) {
  await $.session.append(childPrompt(agentId))
  await $.turn.start({ ...turnStart(turnId, 'Inspect the parser'), agentId } as never)
  await $.session.append({ agentId, door: 'response', uuid: `${turnId}-answer`, message: {
    type: 'assistant', role: 'assistant', content: [{ type: 'text', text: reply }] } } as never)
  await $.turn.complete({ ...turnComplete(turnId), agentId } as never)
}
