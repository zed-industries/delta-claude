import { describe, expect, test } from 'claude-code/testing'
import { exportForkPoints, forkedMessages, forkOriginOf, forkPoints, forksWithoutWorktrees } from './fork'

describe('forked conversations', () => {
  test("a fork names the session it was copied from, as /fork's and /branch's transcripts each say", () => {
    expect(forkOriginOf([
      { type: 'agent-name', sessionId: 'child', agentName: 'Parser fix ⑂ try the lexer' },
      { type: 'derived-from', sessionId: 'child',
        sessions: [{ type: 'claude_code_session', id: 'parent', via: 'background' }] },
      user('a', 'Fix the parser'),
    ], 'child')).toEqual({ parent: 'parent', name: 'Parser fix ⑂ try the lexer' })
    expect(forkOriginOf([
      { ...user('a', 'Fix the parser'), sessionId: 'child', forkedFrom: { sessionId: 'parent', messageUuid: 'a' } },
    ], 'child')).toEqual({ parent: 'parent' })
    expect(forkOriginOf([user('a', 'Fix the parser'), assistant('b', [text('Done')])], 'child')).toBeUndefined()
    // `claude --bg` names the session that launched it, which it copied nothing from.
    expect(forkOriginOf([
      { type: 'derived-from', sessionId: 'child', sessions: [{ type: 'claude_code_session', id: 'launcher', via: 'launch' }] },
      user('a', 'Fix the parser'),
    ], 'child')).toBeUndefined()
  })

  test('a Desktop fork of a fork waits for its own marker and uses the immediate parent', () => {
    const source = (id: string, via: string) => ({ type: 'claude_code_session', id, via })
    const ancestry = [source('original', 'fork'), source('original', 'clear'), source('original', 'launch')]
    const inherited = [
      { ...user('a', 'Copied prompt'), sessionId: 'first-fork', forkedFrom: { sessionId: 'original', messageUuid: 'a' } },
      { type: 'derived-from', sessionId: 'first-fork', sessions: ancestry },
    ]
    expect(forkOriginOf(inherited, 'second-fork')).toBeUndefined()
    expect(forkOriginOf([
      ...inherited,
      { type: 'derived-from', sessionId: 'second-fork', sessions: [
        ...ancestry, source('first-fork', 'fork'), source('first-fork', 'clear'), source('original', 'launch'),
      ] },
    ], 'second-fork')).toEqual({ parent: 'first-fork' })
  })

  test('fork points are the shared rows, latest first, named as recording names their last record', () => {
    const rows = [
      user('a', 'Fix the parser'),
      assistant('b', [text('Reading it'), { type: 'tool_use', id: 'call-1', name: 'Read', input: {} }]),
      user('c', [{ type: 'tool_result', tool_use_id: 'call-1', content: 'source' }]),
      { ...user('d', 'framing the model reads'), isMeta: true },
      { type: 'system', uuid: 'e', content: 'turn took 2s' },
      assistant('f', [text('Fixed')]),
      user('g', 'Now the lexer'),
    ]
    expect(forkPoints(rows, new Set(['a', 'b', 'c', 'd', 'e', 'f'])))
      .toEqual(['f:message:0', 'call-1', 'a:message:0'])
  })

  test('an exported batch offers its last record where it ended, which no row of it names', () => {
    const rows = [
      user('a', 'Tell me a joke'),
      assistant('b', [text('A joke')]),
      user('share', '<command-name>/delta-share</command-name>'),
      { type: 'system', uuid: 'shared' },
      user('c', 'Another one'),
      assistant('d', [text('Another joke')]),
      user('e', 'One more'),
    ]
    const exports = [{ throughRow: 'share', lastRecord: 'snapshot:1:message:0' }]
    // Forked right after the share: only the export's record can name the point.
    expect(forkPoints(rows, new Set(['a', 'b', 'share', 'shared']), exports))
      .toEqual(['snapshot:1:message:0', 'share:message:0', 'b:message:0', 'a:message:0'])
    // Forked later: live rows come first, and the export stays a candidate behind them.
    expect(forkPoints(rows, new Set(['a', 'b', 'share', 'shared', 'c', 'd']), exports))
      .toEqual(['d:message:0', 'c:message:0', 'snapshot:1:message:0', 'share:message:0', 'b:message:0', 'a:message:0'])
  })

  test("a Desktop fork can keep the exported reply without copying the share command", () => {
    const prompt = user('prompt', 'Reply with "A"')
    const reply = { ...assistant('reply', [text('A')]), parentUuid: 'prompt' }
    const copied = [
      prompt, reply,
      { type: 'attachment', uuid: 'attachment', parentUuid: 'reply' },
      { type: 'system', subtype: 'stop_hook_summary', uuid: 'stop', parentUuid: 'attachment' },
      { ...user('caveat', 'Local command caveat'), isMeta: true, parentUuid: 'stop' },
    ]
    const parent = [...copied, { ...user('share', '<command-name>/delta-share</command-name>'), parentUuid: 'caveat' }]
    const exports = exportForkPoints(parent, [{ throughRow: 'share', lastRecord: 'snapshot:1:message:0' }])
    const parentIds = new Set(parent.map(({ uuid }) => uuid))
    expect(forkPoints(copied, parentIds, exports)).toEqual(['snapshot:1:message:0', 'reply:message:0', 'prompt:message:0'])
    // A fork before the reply must not inherit that reply.
    expect(forkPoints([prompt], parentIds, exports)).toEqual(['prompt:message:0'])
  })

  test("the fork's own messages are what follows the shared history, without framing nobody wrote", () => {
    const rows = [
      user('a', 'Fix the parser'),
      assistant('b', [text('Fixed')]),
      user('c', '<local-command-stdout>.</local-command-stdout>'),
      user('d', 'Now the lexer'),
      assistant('e', [text('On it')]),
    ]
    expect(forkedMessages(rows, new Set(['a', 'b'])).map(({ uuid }) => uuid)).toEqual(['d', 'e'])
  })

  test('SDK forks use the immediate parent ids for copied history', () => {
    const rows = [
      { ...user('copy-a', 'Fix the parser'), forkedFrom: { sessionId: 'parent', messageUuid: 'a' } },
      { ...assistant('copy-b', [text('Fixed')]), forkedFrom: { sessionId: 'parent', messageUuid: 'b' } },
      { ...user('new', 'Now the lexer'), forkedFrom: { sessionId: 'grandparent', messageUuid: 'a' } },
      assistant('own', [text('On it')]),
    ]
    const parentRows = new Set(['a', 'b'])
    expect(forkPoints(rows, parentRows, [{ throughRow: 'b', lastRecord: 'snapshot:1:message:0' }], 'parent'))
      .toEqual(['snapshot:1:message:0', 'b:message:0', 'a:message:0'])
  })

  test('SDK copied messages are not recorded again, but other ancestors do not hide new messages', () => {
    const rows = [
      { ...user('copy-a', 'Fix the parser'), forkedFrom: { sessionId: 'parent', messageUuid: 'a' } },
      { ...user('new', 'Now the lexer'), forkedFrom: { sessionId: 'grandparent', messageUuid: 'a' } },
      assistant('own', [text('On it')]),
    ]
    expect(forkedMessages(rows, new Set(['a', 'b']), 'parent').map(({ uuid }) => uuid)).toEqual(['new', 'own'])
  })

  test("a fork starts without its parent's worktrees when it has its own checkout or its parent shared outside Git", () => {
    expect(forksWithoutWorktrees({ checkout: '/repo' }, undefined)).toBe(false)
    expect(forksWithoutWorktrees({ checkout: '/repo' }, '/repo/.claude/worktrees/fork')).toBe(true)
    // The checkouts added to a session shared outside Git are mounted only by that session.
    expect(forksWithoutWorktrees({ neutralDirectory: '/projects' }, undefined)).toBe(true)
    expect(forksWithoutWorktrees({}, undefined)).toBe(false)
  })
})

function text(value: string) {
  return { type: 'text', text: value }
}

function user(uuid: string, content: string | object[]) {
  return { type: 'user', uuid, message: { role: 'user', content } }
}

function assistant(uuid: string, content: object[]) {
  return { type: 'assistant', uuid, message: { role: 'assistant', content } }
}
