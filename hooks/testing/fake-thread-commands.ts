/** CLI boundary fixture and Claude host; watching never creates, mounts, or publishes. */
import { type Engine, expect, mock, type MockClock, type Plugin, type TestRest } from 'claude-code/testing'
import type { AgentInfo, ApiMessage, On, ProcessRunResult, ToolCallResult } from 'claude-code'
import type { ThreadState, ThreadUser, WatchChild, WatchComment, WatchItem } from '../cli/thread-commands'
import { cliErrorCodes, cliFixture } from './cli-fixtures'
import { MINIMUM_CLAUDE_VERSION } from '../core/compatibility'
import { fileNameOf, samePath } from '../core/paths'
import { transcriptCandidate } from '../core/transcript'
import { showAnswer } from '../watch/row-delivery'

export type Envelope = {
  schemaVersion: 1
  sequence: number
  update?: Record<string, any>
  summary?: Record<string, any>
  turnSequence?: number
}
export type Disposition = 'recorded' | 'fenced' | 'duplicate'
export type TurnState = { sequence: number; status: 'running' | 'finished' | 'superseded' }
export type Accepted = { line: string; envelope: Envelope; disposition: Disposition; version: string }
export type AppendFault = {
  disposition?: Disposition
  frames?: Record<string, unknown>[]
  /** Accept and acknowledge only this many leading records. */
  accept?: number
  exitCode?: number
  stderr?: string
  /** Accept every record durably, then lose the whole response. */
  throwAfterAccept?: boolean
  /** Rewrite each acknowledgment line the CLI prints. */
  ack?: (ack: Record<string, any>) => Record<string, any>
  /** Change response formatting without changing the accepted operations. */
  stdout?: (stdout: string) => string
}
type WatchOutput = { kind: 'text'; stream: 'stdout' | 'stderr'; text: string } |
  { kind: 'exit'; result: { code: number | null; signal: string | null } }
export type Watch = {
  argv: string[]; ready: boolean; closed: boolean
  write(text: string, stream?: 'stdout' | 'stderr'): void
  frame(value: unknown): void
  exit(code?: number | null): void
  observe(): boolean
  take(signal: AbortSignal): Promise<WatchOutput>
}

/** One row a `session.append` implementation stored, as the plugin's hook passed it down. */
export type AppendedRow = {
  door: string
  type: string
  name?: string
  role?: string
  isMeta?: true
  origin: unknown
  content: readonly { type: string; text?: string }[]
}

/** A recorded subagent's child thread, as the fake CLI keeps it. */
export type FakeChild = {
  thread: string
  reference: string
  parent: string
  name: string
  /** The child's producer turn as Delta last reported it, once someone takes it over. */
  turn?: { sequence: number; status: 'running' | 'finished' | 'superseded' }
  /** Created with `--shared-worktrees`: the child uses its parent's worktrees. */
  sharedWorktrees: boolean
  next: number
  records: Map<number, Accepted>
  /** The subagent's own checkout while attached. */
  checkout?: { directory: string; reference: string }
}

export const CHECKOUT = '/repo'
/** Where a checkout's Delta policy lives, which says how its new sessions sync. */
export const POLICY = '/repo/.delta/settings.json'

/** A checkout policy's text for `mode`, saving `organization` as its team. */
export function policy(mode: 'manual' | 'private' | 'organization', organization?: string) {
  return JSON.stringify({ threads: { mode, organization } })
}
/** The actor the fake Delta records a recorded subagent's output as. */
export const childActor = (agentId: string) => `actor-${agentId}`
export const CONFIG = '/sandbox/config'
/** Where the fake host mounts a joiner's worktrees, and the thread folders that hold links to several. */
export const MOUNTS = '/mounts'
export const FOLDERS = '/thread-folders'
/** The Delta CLI `where.exe` finds when a test sets `OS` to `Windows_NT`. */
export const WINDOWS_DELTA = 'C:\\Delta\\bin\\delta.exe'
/** The install helper a Windows `delta update --download-only` leaves for the plugin to run. */
export const UPDATE_HELPER = 'C:\\Updates\\cli-update-1\\delta-update-helper.exe'
/** The whole command line that update returns for the helper. */
export const UPDATE_HELPER_ARGV = [
  UPDATE_HELPER, '--internal-windows-update-install', 'C:\\Delta\\delta-app.exe', 'C:\\Updates\\cli-update-1', '1.1.0',
]
/** What the helper asks of the person once the installer starts. */
export const UPDATE_HELPER_APPROVAL = 'Approve the Windows installer prompt if one appears.'

/** One `delta update --json` progress line, as the CLI writes it to stderr. */
function progressEvent(fields: { phase: string; version?: string; percent?: number }): string {
  return `${JSON.stringify({ schema_version: 1, type: 'progress', ...fields })}\n`
}

/** The fixture has one virtual root; Windows hosts qualify its slash-led paths with a drive. */
function fixturePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[a-z]:/i, '')
}

/**
 * How long `settle` gives the plugin to digest what it read of the conversation, in real
 * milliseconds. One digest takes about 0.2 ms here, and finding where a pause began takes one per
 * reply.
 *
 * A timed wait is the only one there is. The plugin computes a digest with `crypto.subtle`, off the
 * engine, so while it waits on one it makes no call this fake could count. The kit loads the plugin as
 * a module instance of its own, so the fake cannot read a count the plugin keeps, and `crypto.subtle`
 * is frozen here, so the fake cannot wrap it to keep one.
 */
const DIGEST_WAIT_MS = 3

/** The runtime's real timer, which the types the plugin is checked against leave out. */
declare function setTimeout(run: () => void, ms: number): unknown

/** The store key an earlier version of the plugin kept the state file at `path` under, if it is one. */
function stateKey(path: string): string | undefined {
  const match = /\/delta-plugin\/sessions\/([^/]+)\/(?:(binding|ledger-[^/]+-\d+)|children\/([^/]+?))(?:\.tmp)?$/.exec(path.replace(/\\/g, '/'))
  if (!match) return
  if (match[2]?.startsWith('ledger')) return `appended:${match[1]}`
  return match[3] === undefined ? `session:${match[1]}` : `child:${match[1]}:${match[3]}`
}

/** The records after `acknowledged` and before `next` in the outbox folder `folder`, each with its files in order. */
function stagedRecords(files: Map<string, string>, folder: string, binding: { next: number; acknowledged: number }) {
  const staged: { sequence: number; files: string[] }[] = []
  for (let sequence = binding.acknowledged + 1; sequence < binding.next; sequence++) {
    const chunks: string[] = []
    while (files.has(`${CONFIG}/delta-plugin/outbox/${folder}/${sequence}-${chunks.length}.json`))
      chunks.push(`${CONFIG}/delta-plugin/outbox/${folder}/${sequence}-${chunks.length}.json`)
    staged.push({ sequence, files: chunks })
  }
  return staged
}

/** The state saved in the file at `path`, as `core/state-file.ts` writes it. */
function savedState(files: Map<string, string>, path: string): unknown {
  const text = files.get(path)
  return text === undefined ? undefined : JSON.parse(text)
}

/** The ledger saved in the session folder `folder`: its thread, as the file is named, and each item's last line. */
function savedLedger(files: Map<string, string>, folder: string): unknown {
  const segments = new Map<number, string>()
  let thread = ''
  for (const [path, text] of files) {
    const [, name, segment] = /^ledger-(.+)-(\d+)$/.exec(path.startsWith(folder) ? path.slice(folder.length) : '') ?? []
    if (name === undefined) continue
    thread = name
    segments.set(Number(segment), text)
  }
  if (!segments.size) return

  const items: Record<string, string> = {}
  for (const segment of [...segments.keys()].sort((left, right) => left - right)) {
    for (const line of segments.get(segment)!.split('\n').slice(0, -1)) {
      const [id = '', shown = ''] = line.split('\t')
      if (shown) items[id] = shown
      else delete items[id]
    }
  }
  return { thread, items }
}

/** Apply the same host-path translation to test setup, assertions, and filesystem hooks. */
/** A map keyed by path, which test setup and the engine's calls spell differently on Windows. */
class FixtureMap<Value> extends Map<string, Value> {
  override set(path: string, value: Value): this { return super.set(fixturePath(path), value) }
  override get(path: string): Value | undefined { return super.get(fixturePath(path)) }
  override has(path: string): boolean { return super.has(fixturePath(path)) }
  override delete(path: string): boolean { return super.delete(fixturePath(path)) }
}

class FixtureFiles extends Map<string, string> {
  override set(path: string, text: string): this { return super.set(fixturePath(path), text) }
  override get(path: string): string | undefined { return super.get(fixturePath(path)) }
  override has(path: string): boolean { return super.has(fixturePath(path)) }
  override delete(path: string): boolean { return super.delete(fixturePath(path)) }
}

export const sessionStart = { surface: 'terminal', isInteractive: true, cwd: CHECKOUT } as const
export const shareCommand = {
  command: 'delta', args: 'share', origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const
/** The band above the prompt: the hook context the plugin draws its status and queued message rows in. */
export const abovePrompt = {
  component: 'AbovePrompt', requestId: 'above-prompt', surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 12 }, view: {} },
} as const

/** Draw the band once, as JSON text: what the person sees, and a redraw that gives queued rows their hook context. */
export async function drawBandText($: Engine): Promise<string> {
  return JSON.stringify(await $.ui.render(abovePrompt))
}

/** A person's text message, as Claude's transcript holds it. */
export function userText(value: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text: value }] }
}
/** The band's mark while the watch is live: the band draws it however its other parts change. */
export const LIVE = JSON.stringify({ type: 'Text', props: { color: 'green' }, children: ['●'] })
/** The band's mark while it connects, or reconnects past a drop's grace. */
export const PENDING = JSON.stringify({ type: 'Text', props: { color: 'yellow' }, children: ['◌'] })
/** The row a slash command printed, under its echo, as the host raises it for its hook. */
export function commandOutput(args: string, text: string, command = 'delta', columns?: number) {
  return {
    component: 'CommandOutput', requestId: `command-${args}`, surface: 'terminal',
    ...columns === undefined ? {} : { viewport: { columns, rows: 40, isFullscreen: false } },
    props: { command, args, text, isErrored: false },
  } as const
}

/** A user row as Desktop raises it: every row reads as the SDK's, drawn in full. */
export function userMessage(requestId: string, text: string) {
  return {
    component: 'UserMessage', requestId, surface: 'desktop',
    props: { text, origin: { kind: 'sdk' }, isExpanded: true },
  } as const
}

/** The caveat the engine stores above every command run, which the person never sees as typed. */
export const localCommandCaveat =
  '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a ' +
  "request, and its output goes straight to the user. It's recorded here as context for later " +
  'messages.</local-command-caveat>'

/**
 * One run of `/<command> <args>` as the engine stores it, in the order it appends the rows: the
 * caveat, the echo naming the command and the arguments it had, and the output row wrapping what
 * the command answered under the plugin that raised it. `origin` is the run's, as `command.run`
 * reads it: the plugin's own for a plugin's internal call, the person's for their typed one.
 */
export function commandRunRows(command: string, args: string, answer: string,
    origin: { kind: string; name?: string }) {
  return [
    { door: 'command', origin,
      message: { type: 'user', role: 'user', isMeta: true,
        content: [{ type: 'text', text: localCommandCaveat }] },
      uuid: `${command}-${args}-caveat` },
    { door: 'command', origin,
      message: { type: 'user', role: 'user', content: [{ type: 'text',
        text: `<command-name>/${command}</command-name>\n            ` +
          `<command-message>${command}</command-message>\n            ` +
          `<command-args>${args}</command-args>` }] },
      uuid: `${command}-${args}-echo` },
    { door: 'command', origin: { kind: 'engine' },
      message: { type: 'system', name: 'local_command', role: 'user',
        content: [{ type: 'text', text: `<local-command-stdout>${origin.name ?? command}: ${answer}</local-command-stdout>` }] },
      uuid: `${command}-${args}-output` },
  ] as const
}
/** A command the person typed, with the origin and presentation the engine stamps on it. */
export function typedDelta(args: string) {
  return {
    command: 'delta', args, origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  } as const
}

export function sessionEnd(sessionId: string) {
  return { reason: 'other', sessionId, resume: { id: sessionId } } as const
}
export function prompt(text: string, turnId?: string) {
  return { text, wait: false, origin: { kind: 'composer' }, ...(turnId ? { turnId } : {}) } as const
}
export function turnStart(turnId: string, text = '') {
  return { text, turnId }
}
export function turnComplete(turnId: string, reason: 'answer' | 'aborted' = 'answer') {
  return { turnId, answer: '', durationMs: 1, isAborted: reason === 'aborted', reason } as const
}
export function bash(toolUseId: string, command: string) {
  return { tool: 'Bash', tool_use_id: toolUseId, command } as const
}
export const ADA: ThreadUser = { user_id: 'user-ada', name: 'Ada' }
let items = 0
/** A completed remote item; override any field. */
export function remoteItem(text: string, fields: Partial<WatchItem> = {}): WatchItem {
  return {
    ...cliFixture('item').item, id: `item-${++items}`, kind: 'user_message', after_id: null, turn_id: null,
    author: ADA, created_at: 1_759_700_000_000, open: false, content: { text }, ...fields,
  }
}

let comments = 0
/** A delivered comment by Ada on a passage of the transcript; override any field. */
export function remoteComment(text: string, fields: Partial<WatchComment> = {}): WatchComment {
  const id = fields.id ?? `comment-${++comments}`
  return {
    id, chain: id, after_id: null, delivered_with: 'item-delivering', routed_to: null, author: ADA, co_authors: [],
    agent: false, created_at: 1_759_700_000_000, text, target: { kind: 'transcript', item_id: null, quote: 'the parser' },
    ...fields,
  }
}

let sessions = 0

/**
 * A plugin loaded beside the one under test, which holds one clock wait for the whole test.
 *
 * The kit's mock clock steps by asking the host to settle, and with a host call still open and
 * nothing happening the host waits out a real 500 ms with no progress. A live `thread watch`
 * stream is such a call for the whole run, so every clock step in these tests would cost that. The
 * kit answers a wait with a hook of its own, and the host stops waiting while a hook of the test's
 * runs, so a held wait is what makes the step immediate. The kit lets a wait go once it outruns a
 * hook's budget (ten seconds), past which a longer test pays the budget again.
 */
export const heldClockWait: Plugin = {
  name: 'held-clock-wait',
  register(on) {
    on('session.start', async ($, e, next) => {
      // Self-contained on purpose: the kit re-evaluates this source outside the module, so only
      // what the text itself names exists here.
      void $.clock.after(1_000_000_000, () => undefined)
      return next(e)
    })
  },
}

/**
 * The running test's engine, which raises rows as a session stores them; a hook beneath the plugin
 * may not append rows itself.
 */
let testEngine: Engine | undefined

/** `test`, with {@link heldClockWait} loaded beside the plugin under test for every case. */
export function testsWithHeldClockWait(test: (name: string, ...rest: TestRest) => void) {
  return (name: string, ...rest: TestRest) => {
    const options = rest.length === 2 ? rest[0] : {}
    const body = rest.length === 2 ? rest[1] : rest[0]
    const run: typeof body = (...args) => {
      testEngine = args[0]
      return body(...args)
    }
    test(name, { ...options, plugins: [heldClockWait, ...(options.plugins ?? [])] }, run)
  }
}

/** Keep redrawing, as a live host does, until the plugin has drawn every row it had ready. */
export async function drawReady($: Engine, fake: ReturnType<typeof fakeThreads>) {
  // A drawn thought adds no row, so its draw is progress too.
  const progress = () => fake.rows.length + fake.debugLogs.filter((log) => log.startsWith('Drew the Delta item')).length
  for (let attempt = 0; attempt < 10; attempt++) {
    const before = progress()
    await drawBandText($)
    // A row's draw is awaited by the row loop, so let its continuation queue the next one.
    await fake.settle()
    if (progress() === before) return
  }
}

export function expectNoSetupCommands(fake: ReturnType<typeof fakeThreads>, since: number) {
  expect(fake.operations().slice(since).filter((operation) => ['create', 'attach', 'share'].includes(operation!)))
    .toEqual([])
}

export function expectStagedRecords(fake: ReturnType<typeof fakeThreads>, sequences: number[]) {
  const { pending } = fake.binding() as {
    pending: { sequence: number, files: string[] }[]
  }
  expect(pending.map((entry) => entry.sequence)).toEqual(sequences)
  expect(pending.every((entry) => entry.files.every((path) => fake.files.has(path)))).toBe(true)
}

export async function seedPending(
  fake: ReturnType<typeof fakeThreads>, records: (Record<string, unknown> | string)[], execution?: Record<string, unknown>,
) {
  const binding = fake.binding()
  const pending = []
  for (const [index, record] of records.entries()) {
    const sequence = index + 1
    const line = (typeof record === 'string' ? record : JSON.stringify(record)) + '\n'
    const file = `${CONFIG}/delta-plugin/outbox/${fake.session}/${sequence}-0.json`
    fake.files.set(file, line)
    pending.push({ sequence, files: [file] })
  }
  fake.setBinding(fake.session, { ...binding, next: records.length + 1, pending, execution })
}

export function expectOfferedItems(fake: ReturnType<typeof fakeThreads>, ids: string[]) {
  expect(fake.rows).toHaveLength(ids.length)
  ids.forEach((id, index) => expect(fake.rows[index]).toContain(`(item ${id})`))
}

/**
 * Installs thread command responses, host, filesystem, and store beneath the plugin.
 *
 * Tests change behavior through the returned object's mutable fields rather
 * than registering competing hooks for the same events.
 */
/**
 * An agent as `agent.list` reports it, from the fields a test cares about.
 *
 * Claude Code 2.1.326 requires fields earlier versions do not declare, so the defaults are spread
 * from a value: in an object literal they would be unknown properties under the older types.
 */
export function agentInfo(fields: Pick<AgentInfo, 'id' | 'description' | 'type' | 'status'> & Partial<AgentInfo>): AgentInfo {
  return { ...AGENT_DEFAULTS, ...fields } as AgentInfo
}

const AGENT_DEFAULTS = {
  kind: 'local_agent', taskStatus: 'running', label: '', startTime: 0, cwd: '/', tokenCount: 0, tokenSamples: [], hasRow: false,
}

export function fakeThreads(hostOn: On, options: {
  session?: string
  thread?: string
  messages?: ApiMessage[]
  env?: Record<string, string>
} = {}) {
  const session = options.session ?? `session-${++sessions}`
  const engine = testEngine
  /**
   * Counts each call the fake answers, once as it starts and once as it ends, so `settle` can tell
   * when the plugin has gone quiet.
   */
  let activity = 0
  /**
   * Whether the plugin read the conversation since `settle` last gave its digests time to finish. It
   * digests Claude's replies to find where a pause began, and `settle` waits for that: one that
   * returned meanwhile would call the plugin quiet in the middle of a catch-up.
   */
  let digesting = false
  // The kit's `On` is overloaded per event, which a forwarding wrapper cannot spell; `any` stays in this fake.
  const on = ((event: any, ...rest: any[]) => {
    const handler = rest.pop()
    // A streaming event takes an async generator, which the kit checks for by kind.
    const counted = Object.prototype.toString.call(handler) === '[object AsyncGeneratorFunction]'
      ? async function* (...args: any[]) {
        activity++
        try { return yield* handler(...args) } finally { activity++ }
      }
      : (...args: any[]) => {
        activity++
        const result = handler(...args)
        if (result instanceof Promise) return result.finally(() => { activity++ })
        activity++
        return result
      }
    return (hostOn as any)(event, ...rest, counted)
  }) as On
  /**
   * Answer an engine call that came after the oldest Claude Code the plugin supports. That version's
   * kit refuses a test that answers a call it lacks, so there the call is left unanswered and the
   * plugin's use of it throws, as it does in that version of Claude Code.
   *
   * The kit does not say its version or which calls it has. What it shows is the events a test can
   * raise, so `arrivedWith` names a session event that the kit gained no later than the call:
   * `load` came in 2.1.333 with `fs.rename` and `fs.remove`, and `stop` was there by 2.1.332, as
   * `session.info` was. Neither is in 2.1.303.
   */
  const onNewer = (event: string, arrivedWith: 'load' | 'stop', handler: (...args: any[]) => unknown) => {
    if (arrivedWith in ((engine as any)?.session ?? {})) (on as any)(event, handler)
  }
  /** Waiters for `waitForLog`; the `ui.log` hook answers them as matching lines arrive. */
  const logWaiters: { start: number; match: (log: string) => boolean; resolve: (log: string) => void }[] = []
  /** Waiters for a share link, which the plugin writes only to the debug log. */
  const linkWaiters: ((url: string) => void)[] = []
  const fake = {
    session,
    cwd: CHECKOUT,
    pluginVersion: '0.1.1',
    /** Plugin-manager listings are local reads; tests opt into a marketplace installation. */
    pluginInstalled: false,
    pluginRoot: '',
    pluginInstalledVersion: '0.1.1',
    pluginInstallPath: undefined as string | undefined,
    pluginScope: 'user' as 'user' | 'project' | 'local' | 'managed',
    pluginMarketplace: { name: 'zed-industries', source: 'github', repo: 'zed-industries/delta-claude' } as Record<string, unknown>,
    pluginReleaseVersion: '0.1.2',
    pluginHttpStatus: 200,
    pluginHttpCalls: [] as string[],
    pluginListCalls: 0,
    pluginMarketplaceRefreshes: [] as string[][],
    pluginMarketplaceFailure: undefined as string | undefined,
    pluginUpdateCalls: [] as { argv: string[]; cwd?: string; timeoutMs?: number }[],
    pluginUpdateFailure: undefined as string | undefined,
    claudeMissing: false,
    pluginUpdateDebug: [] as string[],
    holdPluginHttp: undefined as Promise<void> | undefined,
    holdPluginUpdate: undefined as Promise<void> | undefined,
    reloadFailure: undefined as string | undefined,
    reloadResponse: undefined as string | undefined,
    cliIntegrations: [] as { operation: string; integration?: string; commandForm?: string }[],
    surfaces: ['terminal'] as ('terminal' | 'desktop')[],
    builtins: ['clear', 'cd', 'add-dir'],
    sessionCommands: [] as { command: string; args: string }[],
    /** The directories `/add-dir` added to the session, which Claude forgets when the session ends. */
    addedDirectories: [] as string[],
    /** The variables the plugin set in Claude's environment. */
    envSet: {} as Record<string, string | undefined>,
    refuseClear: false,
    refuseCd: false,
    /** Every link the plugin opened with `open`, such as Desktop's new-session link. */
    opened: [] as string[],
    /** `open` fails, as it does where there is no macOS `open` to run. */
    failOpen: false,
    /** Each `thread mount` process the plugin started. */
    mountRequests: [] as { owner: string; folder: boolean; join: boolean }[],
    holdCommandListFor: undefined as ((session: string) => Promise<void> | undefined) | undefined,
    root: undefined as string | undefined,
    claudeVersion: MINIMUM_CLAUDE_VERSION,
    /** The agents `$.agent.list()` names, which a spawn adds to before its agent's loop raises anything. */
    agents: [] as AgentInfo[],
    endSession: undefined as ((session: string) => Promise<unknown>) | undefined,
    clock: mock.clock(on) as MockClock,
    store: new Map<string, unknown>(),
    /** The Claude processes running on the machine; the first is the one the plugin runs in. */
    processes: [{ pid: 4242, started: 'Mon Jan  1 00:00:00 2024' }],
    storeKeysError: undefined as string | undefined,
    files: new FixtureFiles(),
    commands: [] as string[][],
    /** The arguments of each `claude --bg` run. */
    backgroundRuns: [] as string[][],
    /** The timeout each `delta --json org` command ran with, in order. */
    orgTimeouts: [] as (number | undefined)[],
    watches: [] as Watch[],
    mountStreams: [] as Watch[],
    activeCheckouts: new Map<string, Watch>(),
    /** A `worktree mount` that has not answered yet waits for this before its readiness line. */
    holdCheckoutMount: undefined as Promise<void> | undefined,
    /** After a `worktree mount` ends, Delta keeps syncing its directory until this resolves. */
    holdCheckoutRelease: undefined as Promise<void> | undefined,
    /** The timeout each `worktree list` was given; the mock CLI doesn't enforce it. */
    listTimeouts: [] as (number | undefined)[],
    /** Directories whose mount ended while Delta still syncs them, listed as mounted. */
    releasingCheckouts: new Set<string>(),
    statusProcesses: [] as { closed: boolean; emittedBytes: number }[],
    nextWorktree: 0,
    violations: [] as string[],
    /** Shared state survives watcher restarts, which have no write effects. */
    server: {
      thread: undefined as string | undefined,
      next: 1,
      records: new Map<number, Accepted>(),
      turn: undefined as TurnState | undefined,
      version: 0,
      checkout: 'missing' as 'attached' | 'inactive' | 'detached' | 'missing',
      /** The sharer's own checkout, attached to the thread; a joiner's mounts are separate. */
      mount: undefined as { thread: string; directory: string; reference: string } | undefined,
      localWorktrees: new Map<string, { directory: string; mounted: boolean }>(),
      /** The worktrees attached to the thread, in attachment order; `thread mount` places each one. */
      worktrees: undefined as { reference: string; name: string }[] | undefined,
      /** The mounted checkouts of each owner that asked for them, and the directory each was told to work in. */
      groups: new Map<string, { directory: string; mounts: Map<string, { name: string; directory: string; active: boolean }> }>(),
      shared: false,
      /** Cloud visibility can differ from the upload intent after an unshare. */
      visibility: undefined as 'private' | 'organization' | undefined,
      /** Every address `thread invite` sent, in order. */
      invited: [] as string[],
      /** The upload intent `thread create` recorded, before or after the thread registers with the cloud. */
      upload: undefined as { organization: string; visibility: 'private' | 'organization' } | undefined,
      /** Whether Delta has registered the thread with the cloud, which upgrades local-only access. */
      registered: false,
      /** Whether status names the upload's organization; real CLIs have reported null for a thread created with one. */
      reportsOrganization: true,
      /** Whether Delta has confirmed the thread's content upload; only then is `upload.state` `uploaded`. */
      confirmed: false,
      /** A failure reason Delta reports for the thread's background upload, replacing any success. */
      uploadFailure: undefined as string | undefined,
      /** The thread's items as other clients recorded them; this producer's own are never watched. */
      items: new Map<string, WatchItem>(),
      /** The thread's delivered comments, which a snapshot sends after the items. */
      comments: new Map<string, WatchComment>(),
      children: [] as WatchChild[],
      /** Each recorded subagent's child thread and the records its producer appended, by agent ID. */
      subagents: new Map<string, FakeChild>(),
      /**
       * What a plain `thread watch` of a thread reads, by reference: a thread someone made in Delta,
       * or a recorded subagent's, with its items as Delta keeps them and the worktrees it reports.
       */
      threads: new Map<string, {
        thread: string; name: string; items: WatchItem[]; worktrees: { reference: string; name: string }[]
        /** Who runs the thread's current turn, when someone does. */
        runningBy?: string
      }>(),
    },
    /** The messages the host delivered for SendMessage, after the plugin's hooks. */
    sends: [] as { to: string; text: string }[],
    /** The agent ID the host gives the next spawn. */
    spawns: 0,
    /**
     * The prompts and commands the main conversation holds, as `session.turns()` counts them. A session
     * that starts with none is new, so a test stands for a resumed session, or a plugin loaded into a
     * running one, unless it sets this to 0.
     */
    turns: 1,
    /** Every folder the plugin listed, in order. */
    listed: [] as string[],
    /** Directory links the plugin made, by path, each to its target. */
    links: new Map<string, string>(),
    /** Links whose target is gone, as a fork's is once its mount went with a session that did not end. */
    danglingLinks: new Set<string>(),
    /** Where Claude says this session's transcript is; undefined is its usual place under `projects`. */
    transcriptPath: undefined as string | undefined,
    /** Whether this kit lets the fake answer `$.session.info`, which says where the transcript is. */
    saysTranscriptPath: 'stop' in ((testEngine as any)?.session ?? {}),
    /** Folders that can't be listed, as one that is missing or unreadable. */
    unlistable: new Set<string>(),
    /** Claude Code's `cleanupPeriodDays` setting; undefined is unset. */
    cleanupPeriodDays: undefined as number | undefined,
    /** When each file was last written, for those a test gives a time; the rest say 0. */
    modified: new FixtureMap<number>(),
    /** The `mv`, `ln`, and link `rm` commands the plugin ran, in order. */
    linkCommands: [] as string[],
    /** Directories that exist besides the files, such as a git worktree Claude made for a subagent. */
    worktreeDirectories: new Set<string>(),
    /** Checkout folders deleted or moved away, which `fs.exists` no longer finds. */
    deletedDirectories: new Set<string>(),
    /** The worktree the main session moved into with EnterWorktree, until ExitWorktree. */
    sessionWorktree: undefined as string | undefined,
    /** Every Agent tool call as it reached Claude, after the plugin's hooks. */
    agentCalls: [] as Record<string, unknown>[],
    /** Stands in for Claude running an Agent call's subagent, which it starts and, in the foreground, waits for inside the call. */
    spawnForAgentCall: undefined as ((call: { tool_use_id: string; description?: string; name?: string }) => Promise<{ agentId?: string }>) | undefined,
    /** The main conversation's rows with their tool uses, as `session.messages()` summarizes them. */
    summaries: [] as { role: string; text: string; toolUses: { tool_use_id: string; tool: string; input: Record<string, unknown>; result?: unknown }[] }[],
    /** Each subagent's transcript, which `session.messages({ agentId })` reads. */
    agentMessages: new Map<string, ApiMessage[]>(),
    /** Each agent's own transcript rows, holding the Agent calls it made. */
    agentSummaries: new Map<string, { role: string; text: string; toolUses: { tool_use_id: string; tool: string; input: Record<string, unknown>; result?: unknown }[] }[]>(),
    /** Agents whose transcript `session.messages({ agentId })` refuses to read, as the engine does for one it cannot. */
    unreadableAgents: new Set<string>(),
    /** The background tasks the plugin stopped with TaskStop. */
    taskStops: [] as string[],
    /** Holds a spawn's answer, as Claude does while the agent's first hooks already run. */
    holdSpawn: undefined as Promise<void> | undefined,
    /** Every subagent append fails before accepting anything until cleared. */
    childAppendOffline: false,
    /** Turn sequences a subagent's thread fences, as if someone in Delta took the turn over. */
    fenceChildTurns: new Set<number>(),
    /** The open watch of each recorded subagent's thread, by agent ID. */
    childWatches: new Map<string, Watch>(),
    threadId: options.thread ?? `thread-for-${session}`,
    shareId: `thread_cloud-${session}`,
    /** Holds every watch's `live` event, after its snapshot items, until it settles. */
    holdLive: undefined as Promise<void> | undefined,
    /** Child discovery is independent of parent transcript readiness. */
    holdChildren: undefined as Promise<void> | undefined,
    holdStatus: undefined as Promise<void> | undefined,
    holdStatusFor: undefined as ((session: string) => Promise<void> | undefined) | undefined,
    ignoreReadCancellation: false,
    /** API export used by the initial share. */
    messages: options.messages ?? [] as ApiMessage[],
    toolResult: { result: { stdout: 'tool output', stderr: '', interrupted: false } } as ToolCallResult,
    exports: 0,
    appendFaults: [] as AppendFault[],
    /** Every append fails before accepting anything until cleared. */
    appendOffline: false,
    /** The server refuses the thread's recorded changes until the person forks them into a kept thread or discards them. */
    refusedChanges: undefined as { fork?: string } | undefined,
    appendCalls: 0,
    /** Patches every ready frame, e.g. to simulate a different conversation. */
    readyPatch: undefined as Record<string, unknown> | undefined,
    statusPatch: undefined as Record<string, unknown> | undefined,
    summaryReply: undefined as string | undefined,
    summaryRequests: [] as { model: string; prompt: string }[],
    worktreeItems: undefined as Extract<ThreadState['worktrees'], { status: 'available' }>['items'] | undefined,
    mountReply: undefined as ((owner: string) => Record<string, any>) | undefined,
    attachmentPatch: undefined as Record<string, unknown> | undefined,
    mountPatch: undefined as Record<string, unknown> | undefined,
    checkoutMountPatch: undefined as Record<string, unknown> | undefined,
    /** Every `thread unmount` the plugin asked for. */
    unmounts: [] as { thread: string; owner: string }[],
    publicationPatch: undefined as Record<string, unknown> | undefined,
    /** Addresses `thread invite` reports as failed, with the reason it gives. */
    inviteFailures: {} as Record<string, string>,
    /** Replaces the default watch readiness and snapshot. */
    onWatch: undefined as ((watch: Watch, index: number) => void) | undefined,
    /**
     * A `thread` command fails with Delta's envelope, or with `hang` never answers: the run rejects once
     * its timeout passes, as the engine rejects a command still running then.
     */
    commandFault: undefined as { operation: string; message: string; code?: string; reason?: string; retryable?: boolean; after?: boolean; exitCode?: number; hang?: boolean } | undefined,
    /** The thread whose managed checkout the session's folder is, answering its own status. */
    managedParent: undefined as { thread: string; title?: string; visibility?: string; registered?: boolean } | undefined,
    /** `worktree list`'s managed checkouts; undefined answers as a Delta from before it listed them. */
    managedCheckouts: undefined as { directory: string; reference: string; thread_id: string | null }[] | undefined,
    /** The thread the session's own subthread was created under, once it was. */
    subthreadParent: undefined as string | undefined,
    /** The recording-contract range `thread contract` reports; overrides the fixture's range. */
    contractRange: undefined as { min?: number; max?: number } | undefined,
    /** Answers `thread contract` like a CLI that predates it: clap error on stderr, exit 2, no JSON. */
    contractUnknownSubcommand: false,
    /** Every `thread contract` the plugin asked for, counted apart from the recording commands. */
    contractChecks: 0,
    /**
     * Every `thread capture` as `[action, reference, tool_use_id, time, external_id]`, apart from the
     * recording commands. `time` is its `--started-at` or `--ended-at`.
     */
    captures: [] as string[][],
    captureFailure: undefined as string | undefined,
    /** Holds each capture's answer so tests can exercise calls without a CLI response. */
    holdCaptures: undefined as Promise<void> | undefined,
    authCalls: [] as string[][],
    authReplies: [] as { status: string; [key: string]: unknown }[],
    holdAuth: undefined as Promise<void> | undefined,
    authWaitClosed: false,
    organizationResult: { stdout: '', stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false },
    cliMissing: false,
    cliSetups: [] as string[],
    updateDiscoveries: 0,
    updateDebug: [] as string[],
    installUpdates: [] as { argv: string[]; timeoutMs?: number; env?: Record<string, string> }[],
    updateStatus: 'up_to_date' as 'up_to_date' | 'update_available' | 'unsupported' | 'updated' | 'install_ready',
    updateInstallStatus: 'updated' as 'updated' | 'install_ready',
    /**
     * What the Windows install helper does once run: finish, finish needing a restart, finish without saying
     * whether it needs one, refuse with a typed error, or crash without a word.
     */
    helperOutcome: 'installed' as 'installed' | 'restart' | 'unsaid' | 'crash' | { code: string; message: string },
    holdHelper: undefined as Promise<void> | undefined,
    helperStopped: false,
    updateCanInstall: true,
    updateMessage: 'Update test',
    updateFailure: undefined as undefined | 'old-cli' | 'old-options' | 'network' | 'app-running' | 'app-working' | 'malformed' | 'crash',
    holdUpdate: undefined as Promise<void> | undefined,
    holdCliSetup: undefined as ((install: boolean) => Promise<void> | undefined) | undefined,
    holdCliResolution: undefined as (() => Promise<void> | undefined) | undefined,
    /** Reading a transcript from an offset cannot start, as without `tail` or a usable PowerShell. */
    failTranscriptRead: false,
    /** A transcript read that has read the file waits for this before it prints anything. */
    holdTranscriptRead: undefined as Promise<void> | undefined,
    failWrite: false,
    /** Git fails inside the checkout, as when it refuses a repository it doesn't trust. */
    failGit: false,
    /** Directories Git reports as outside every checkout, while Git works everywhere else. */
    outsideGit: new Set<string>(),
    /** What `git remote` lists for the checkout. */
    gitRemotes: ['origin'] as string[],
    /** The organizations `delta --json org list` reports. */
    organizations: undefined as { id: string; name: string; current: boolean }[] | undefined,
    /** `delta --json org list` fails with a typed error envelope. */
    failOrgList: false,
    /** What `git rev-parse --show-toplevel` reports, so a test can simulate a linked worktree. */
    checkoutRoot: CHECKOUT,
    /** The producer Delta expects, when a continued conversation records as an earlier session. */
    producer: undefined as string | undefined,
    /** What `git rev-parse --git-common-dir` reports, shared by worktrees. */
    gitCommonDir: `${CHECKOUT}/.git`,
    /** Fails a store write, and a save of a session's or a subagent's state file. */
    failStoreSet: false as boolean | (() => boolean),
    /** Refuses every store delete, as a store another process holds locked does. */
    failStoreDelete: false,
    /** Runs after each key the plugin sets, as another process acting at that moment. */
    afterStoreSet: undefined as ((key: string) => void) | undefined,
    /** Whether the store is at its size cap, where it refuses a write and still takes a delete. */
    storeFull: undefined as (() => boolean) | undefined,
    failRemoval: false,
    /** How many times the plugin ran a command to remove outbox files. */
    removals: 0,
    /** Holds listing the outbox, as a blocked collector sees it; other folders list at once. */
    holdOutboxListing: undefined as Promise<void> | undefined,
    /** Holds the plugin's next read of the main conversation until it resolves, then clears. */
    holdConversationRead: undefined as Promise<void> | undefined,
    /** Pauses `process.run` for the named operations, so a test can read the band mid-step. */
    holdRun: undefined as ((operation: string | undefined) => Promise<void> | undefined) | undefined,
    /** Pauses the initial API export, between its fetch and its staging. */
    holdExport: undefined as Promise<void> | undefined,
    /** Pauses a native session command, such as join's `/clear` and `/cd`. */
    holdSessionCommand: undefined as ((command: string) => Promise<void> | undefined) | undefined,
    /** Pauses a store read, and a read of a session's or a subagent's state file, named by the key it had in the store. */
    holdStoreGet: undefined as ((key: string) => Promise<void> | undefined) | undefined,
    holdTool: undefined as Promise<void> | undefined,
    holdAppend: undefined as Promise<void> | undefined,
    holdAbort: undefined as Promise<void> | undefined,
    refusePrompt: undefined as string | undefined,
    entered: [] as { text: string; context?: readonly string[]; turnId?: string }[],
    aborts: [] as string[],
    statuses: [] as (string | undefined)[],
    logs: [] as string[],
    /** Every line the plugin wrote to the debug log alone. */
    debugLogs: [] as string[],
    /** Every `AskUserQuestion` the plugin asked, and the answer it receives. */
    answerQuestion: undefined as ((question: any) => unknown) | undefined,
    questions: [] as any[],
    /** Every redraw the plugin asked for, including the band animation's timer. */
    invalidates: 0,
    /** The first line of each row the plugin tried to add to Claude's transcript, from its debug log. */
    rows: [] as string[],
    /** Every run of the plugin's own command that reached the host instead of the plugin. */
    commandRuns: [] as { command: string; args: string }[],
    /**
     * How the host records the plugin's own `show` runs, as a session stores a command's echo and
     * output after it answers: `args` as a direct run keeps them, `queued` as a run the prompt queue
     * replayed stores them without, `none` stores nothing.
     */
    showRuns: 'args' as 'args' | 'queued' | 'none',
    /** Every row passed down to `session.append` after the plugin's own hook rewrote it: what the model receives. */
    stored: [] as AppendedRow[],

    state(): ThreadState & { worktrees: Extract<ThreadState['worktrees'], { status: 'available' }> } {
      const thread = fake.server.thread!
      const shared = fake.server.shared
      const upload = fake.server.upload
      const fixture = cliFixture('status')
      return {
        ...fixture,
        // Spreading the untyped fixture does not satisfy a required field, so name it.
        title: fixture.title,
        thread_id: thread,
        url: shared || fake.server.registered ? urlOf() : null,
        access: {
          state: shared || fake.server.registered ? 'granted' : 'local_only',
          is_owner: shared || fake.server.registered ? true : null,
        },
        visibility: fake.server.visibility ?? (shared ? 'organization' : upload && fake.server.registered ? upload.visibility : null),
        upload: upload ? {
          state: fake.server.uploadFailure ? 'failed'
            : fake.server.confirmed ? 'uploaded'
              : fake.server.registered ? 'uploading' : 'queued',
          organization_id: fake.server.reportsOrganization ? upload.organization : null,
          error: fake.server.uploadFailure
            ? { code: 'upload_failed', reason: 'upload_failed', message: fake.server.uploadFailure }
            : null,
        } : null,
        worktrees: { status: 'available', items: fake.worktreeItems ?? (fake.server.mount ? [{
          reference: fake.server.mount.reference,
          checkouts: [{ directory: fake.server.mount.directory, state: fake.server.checkout }],
        }] : []) },
        producer: { source: 'claude-code', external_id: fake.producer ?? fake.session, next_sequence: fake.server.next,
          turn: fake.server.turn ? { ...fake.server.turn } : null },
      }
    },

    /** A recorded subagent's accepted envelopes, in sequence order. */
    childRecords(agentId: string): Envelope[] {
      const child = fake.server.subagents.get(agentId)
      if (!child) return []
      return [...child.records.keys()].sort((a, b) => a - b).map((sequence) => child.records.get(sequence)!.envelope)
    },
    /** Accepted envelopes in sequence order. */
    records(): Envelope[] {
      return [...fake.server.records.keys()].sort((a, b) => a - b).map((sequence) => fake.server.records.get(sequence)!.envelope)
    },
    updates(): Envelope[] { return fake.records().filter((record) => record.update) },
    starts(): number[] {
      return fake.records().filter((record) => record.turnSequence === record.sequence &&
        record.update?.sessionUpdate === 'state_update' && record.update.state === 'running').map((record) => record.sequence)
    },
    finishes(): number[] {
      return fake.records().flatMap((record) => record.turnSequence !== undefined &&
        record.update?.sessionUpdate === 'state_update' && record.update.state === 'idle' ? [record.turnSequence] : [])
    },
    delta(): string[][] { return fake.commands.filter((argv) => argv[0] === '/selected/delta') },
    /**
     * The binding the plugin last saved for `session`: what its state file holds, or what an
     * earlier version of the plugin left in the store.
     *
     * It is given a `pending` the plugin does not save: the records staged after the last one Delta
     * acknowledged, each with the outbox files that hold it, as an earlier version listed them.
     */
    binding(session?: string): any {
      session ??= fake.session
      const folder = `${CONFIG}/delta-plugin/sessions/${session}`
      const saved: any = savedState(fake.files, `${folder}/binding`) ?? fake.store.get(`session:${session}`)
      if (!saved) return saved
      // A session that continues the conversation marks it in a file beside the binding.
      const continuedIn = fake.files.get(`${folder}/continued-in`)?.trim()
      const pending = saved.pending ?? stagedRecords(fake.files, saved.producer ?? session, saved)
      return { ...saved, pending, ...continuedIn ? { continuedIn } : {} }
    },
    /** What the state file `name` in `session`'s folder holds. */
    saved(session: string, name: string): any {
      return savedState(fake.files, `${CONFIG}/delta-plugin/sessions/${session}/${name}`)
    },
    /** The record the plugin last saved of the remote items added to `session`'s transcript. */
    ledger(session?: string): any {
      session ??= fake.session
      return savedLedger(fake.files, `${CONFIG}/delta-plugin/sessions/${session}/`) ?? fake.store.get(`appended:${session}`)
    },
    /** The state the plugin last saved for a recorded subagent of `session`. */
    childBinding(agentId: string, session?: string): any {
      session ??= fake.session
      return savedState(fake.files, `${CONFIG}/delta-plugin/sessions/${session}/children/${fileNameOf(agentId)}`) ??
        fake.store.get(`child:${session}:${agentId}`)
    },
    /** Replace `session`'s saved binding, as a session an earlier version of the plugin saved has it. */
    setBinding(session: string, binding: unknown) {
      fake.deleteBinding(session)
      fake.store.set(`session:${session}`, binding)
    },
    deleteBinding(session: string) {
      fake.files.delete(`${CONFIG}/delta-plugin/sessions/${session}/binding`)
      fake.store.delete(`session:${session}`)
    },
    operations(): (string | undefined)[] {
      return fake.delta().map((argv) => {
        const parsed = cliArguments(argv)
        const operation = parsed?.positionals[1]
        return parsed?.positionals[0] === 'worktree' && ['create', 'mount', 'list'].includes(operation ?? '')
          ? `worktree ${operation}` : operation
      })
    },
    /** The `--producer-name` each `append` passed, in order; undefined where it passed none. */
    producerNames(): (string | undefined)[] {
      return fake.delta().map(cliArguments).filter((parsed) => parsed?.positionals[1] === 'append')
        .map((parsed) => parsed!.options['--producer-name'] as string | undefined)
    },
    live(): Watch | undefined { return fake.watches.findLast((watch) => !watch.closed) },
    /** Another client records or changes an item; a live watch sees the whole item. */
    upsert(item: WatchItem) {
      fake.server.items.set(item.id, item)
      fake.live()?.frame(cliFixture('item', { item }))
    },
    /** Another client streams more text into an open item. */
    stream(id: string, text: string) {
      const item = fake.server.items.get(id)!
      fake.server.items.set(id, { ...item, content: { ...item.content, text: `${item.content.text ?? ''}${text}` } })
      fake.live()?.frame(cliFixture('itemAppend', { id, text }))
    },
    remove(id: string) {
      fake.server.items.delete(id)
      fake.live()?.frame(cliFixture('remove', { id }))
    },
    /** A comment is delivered, or changes; a live watch sees the whole comment. */
    comment(comment: WatchComment) {
      fake.server.comments.set(comment.id, comment)
      fake.live()?.frame(cliFixture('comment', { comment }))
    },
    removeComment(id: string) {
      fake.server.comments.delete(id)
      fake.live()?.frame(cliFixture('commentRemove', { id }))
    },
    /** The thread's generation state, as every client sees it. */
    turn(state: 'idle' | 'running', user: ThreadUser | null = ADA, turnId: string | null = 'remote-turn') {
      fake.live()?.frame(cliFixture('turn', { state, turn_id: state === 'running' ? turnId : null, user: state === 'running' ? user : null }))
    },
    presence(users: ThreadUser[]) { fake.live()?.frame(cliFixture('presence', { users })) },
    child(child: WatchChild) {
      const index = fake.server.children.findIndex((entry) => entry.thread_id === child.thread_id)
      if (index < 0) fake.server.children.push(child)
      else fake.server.children[index] = child
      fake.live()?.frame({ type: 'child', child })
    },
    removeChild(thread_id: string) {
      fake.server.children = fake.server.children.filter((child) => child.thread_id !== thread_id)
      fake.live()?.frame({ type: 'child.remove', thread_id })
    },
    /**
     * Someone takes a recorded subagent's running turn over in Delta: its watch reports the turn
     * superseded, and the turn's later records are fenced.
     */
    supersedeChild(agentId: string): number {
      const child = fake.server.subagents.get(agentId)
      const sequence = [...child?.records.values() ?? []]
        .filter((record) => record.envelope.update?.sessionUpdate === 'state_update' && record.envelope.update.state === 'running')
        .at(-1)?.envelope.sequence
      if (!child || sequence === undefined) throw new Error('Script a recorded child start before supersession')
      child.turn = { sequence, status: 'superseded' }
      fake.fenceChildTurns.add(sequence)
      fake.childWatches.get(agentId)?.frame(cliFixture('producerTurn', { sequence, status: 'superseded' }))
      return sequence
    },
    /** Another Delta client takes the turn away from the current owner. */
    supersede(): number {
      const sequence = fake.starts().at(-1)
      if (sequence === undefined) throw new Error('Script a recorded start before supersession')
      fake.server.turn = { sequence, status: 'superseded' }
      fake.live()?.frame(cliFixture('producerTurn', { sequence, status: 'superseded' }))
      fake.turn('running', ADA, 'takeover-turn')
      return sequence
    },
    /** The competing remote turn finished. */
    releaseRemote() {
      fake.turn('idle')
    },
    waitForShareLink(): Promise<string> {
      return new Promise<string>((resolve) => { linkWaiters.push(resolve) })
    },
    async share($: { command: { run: (input: typeof shareCommand) => Promise<{ text?: string }> } }): Promise<string> {
      const start = fake.logs.length
      const result = await $.command.run(shareCommand)
      // Any text is a refusal before the background share starts; a started share shows none.
      if (result.text !== undefined) return result.text
      // `/delta share` returns at once and runs on the clock; drive it, then await its outcome:
      // a failure in the transcript, or the link the band shows, which only the debug log names.
      const link = fake.waitForShareLink()
      await fake.clock.advance(0)
      return Promise.race([fake.waitForLog(start, (log) =>
        log.startsWith('Delta sharing failed') || log.startsWith("Delta didn't share")), link])
    },
    /** Script an attachment event; tests separately script the daemon's next mount answer. */
    addWorktree(name: string, reference = `${name}-history#t=0`) {
      fake.server.worktrees = [...fake.server.worktrees ?? [], { reference, name }]
      announceWorktrees()
    },
    removeWorktree(name: string) {
      fake.server.worktrees = fake.server.worktrees!.filter((tree) => tree.name !== name)
      announceWorktrees()
    },
    expectClean() { expect(fake.violations).toEqual([]) },
    /**
     * Settle the clock until `done` holds; the test's timeout bounds the wait. One settle can return
     * while a chain of host calls (a contract check, a status read, then an append) is still between
     * steps on a loaded machine, and any fixed number of settles can run out first.
     */
    async settleUntil(done: () => boolean) {
      while (!done()) await fake.clock.settle()
    },
    /**
     * Settle the clock until the plugin has gone quiet: until a settle passes in which the plugin made no
     * call the fake answers. One settle can return while a chain of host calls is still between steps on a
     * loaded machine, so a test that looks at what the plugin did waits for this instead.
     */
    async settle() {
      let before: number
      do {
        before = activity
        await fake.clock.settle()
        // A digest is computed off the engine, where neither the clock nor this fake sees it.
        if (activity === before && digesting) {
          digesting = false
          await new Promise<void>((resolve) => { setTimeout(resolve, DIGEST_WAIT_MS) })
          activity++
        }
      } while (activity !== before)
    },
    /** Move the clock `ms` on, then settle until the plugin has gone quiet, as `settle` does. */
    async advance(ms: number) {
      await fake.clock.advance(ms)
      await fake.settle()
    },
    /** Advance the clock `stepMs` at a time until `done`, for work that waits between its own steps. */
    async advanceUntil(done: () => boolean, stepMs: number) {
      for (let steps = 0; !done(); steps++) {
        if (steps > 5000) throw new Error('the plugin never got there, however far the clock advanced')
        await fake.advance(stepMs)
      }
    },
    /** Resolves with the first log at or after `start` that `match` accepts, now or later. */
    waitForLog(start: number, match: (log: string) => boolean): Promise<string> {
      const found = fake.logs.slice(start).find(match)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve) => { logWaiters.push({ start, match, resolve }) })
    },
  }

  // The kit's `On` is overloaded per event, which a forwarding wrapper cannot spell; `any` stays in this fake.
  mock.env(((event: any, handler: any) => {
    if (event === 'env.get') on(event, async ($: any, e: any, next: any) => {
      await fake.holdCliResolution?.()
      return handler($, e, next)
    })
    else on(event, handler)
  }) as On, { CLAUDE_CONFIG_DIR: CONFIG, HOME: '/sandbox', ...options.env })
  on('env.set', ($, e) => {
    fake.envSet[e.name] = e.value
    return { value: {} }
  })
  // The kit's bottom stores each row; this records it as the plugin's own hook passed it down.
  on('session.append', ($, e, next) => {
    fake.stored.push({
      door: e.door, type: e.message.type, name: e.message.name, role: e.message.role,
      isMeta: e.message.isMeta, origin: e.origin, content: [...e.message.content],
    } as AppendedRow)
    return next(e)
  })
  on('store.get', async ($, e) => {
    const hold = fake.holdStoreGet?.(e.key)
    if (hold) await hold
    return { value: fake.store.get(e.key) as any }
  })
  on('store.set', ($, e) => {
    if (typeof fake.failStoreSet === 'function' ? fake.failStoreSet() : fake.failStoreSet)
      throw new Error('store unavailable')
    if (fake.storeFull?.()) throw new Error('$.store.set: the store would be 4473033 characters, over the 4194304 limit')
    fake.store.set(e.key, e.value)
    fake.afterStoreSet?.(e.key)
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    if (fake.failStoreDelete) throw new Error('store unavailable')
    fake.store.delete(e.key)
    return { value: undefined }
  })
  // The engine picks a key out of the settings the hook answers with.
  // The kit hands the plugin the one setting it asked for where Claude Code does, and all of them before that.
  on('settings.read', () => ({ value: fake.cleanupPeriodDays === undefined ? {} : { cleanupPeriodDays: fake.cleanupPeriodDays } }))
  on('store.keys', () => fake.storeKeysError ? { deny: fake.storeKeysError } : { value: [...fake.store.keys()] })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.attach', ($, e) => ({ clientId: e.clientId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: fake.session }))
  onNewer('session.info', 'stop', () => ({ value: { transcriptPath: fake.transcriptPath ?? `${CONFIG}/projects/project/${fake.session}.jsonl` } }) as any)
  on('session.cwd', () => ({ value: fake.cwd }))
  on('session.turns', () => ({ value: fake.turns }))
  on('session.root', () => ({ value: fake.root ?? fake.cwd }))
  on('session.surfaces', () => ({ value: fake.surfaces }))
  on('session.version', () => ({ value: { version: fake.claudeVersion } }))
  on('agent.list', () => ({ value: fake.agents }))
  on('agent.spawn', async ($, e) => {
    const agentId = e.resume?.agentId ?? `agent${++fake.spawns}`
    if (!e.resume && !e.workflow) fake.agents.push(agentInfo({
      id: agentId, description: e.description, type: e.fork ? 'fork' : e.subagentType, status: 'running',
      ...e.parentAgentId ? { parentId: e.parentAgentId } : {}, ...e.name ? { name: e.name } : {},
      ...e.isTeammate ? { teammateId: `${e.name ?? agentId}@team` } : {},
    }))
    if (fake.holdSpawn) await fake.holdSpawn
    return { model: 'test-model', agentId }
  })
  on('session.send', ($, e) => {
    fake.sends.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  on('command.list', async () => {
    await fake.holdCommandListFor?.(fake.session)
    return { value: fake.builtins.map((name) => ({ name, description: name, source: 'builtin' as const })) }
  })
  on('command.run', async ($, e) => {
    // The plugin answers its own command; this stands in when its hook does not.
    if (e.command === 'delta') {
      fake.commandRuns.push({ command: e.command, args: e.args })
      return { text: 'the test host answered /delta' }
    }
    fake.sessionCommands.push({ command: e.command, args: e.args })
    const hold = await fake.holdSessionCommand?.(e.command)
    if (hold) await hold
    if (e.command === 'clear' && !fake.refuseClear) {
      await fake.endSession?.(fake.session)
      fake.session = `${fake.session}-fresh`
    } else if (e.command === 'cd' && !fake.refuseCd) fake.cwd = e.args
    else if (e.command === 'add-dir') {
      if (fake.addedDirectories.includes(e.args)) return { text: `${e.args} is already added as a working directory.` }
      fake.addedDirectories.push(e.args)
    }
    else if (e.command === 'rename') {
      // Claude writes the new title, or one it chose when none was typed, before the command returns.
      const title = e.args.trim() || 'chosen-by-claude'
      const transcript = transcriptCandidate(CONFIG, fake.cwd, fake.session)
      fake.files.set(transcript, (fake.files.get(transcript) ?? '') +
        JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: fake.session }) + '\n')
      return { text: `Session renamed to: ${title}` }
    }
    else if (e.command === 'reload-plugins') {
      if (fake.reloadFailure) throw new Error(fake.reloadFailure)
      if (fake.reloadResponse !== undefined) return { text: fake.reloadResponse }
    } else if (!['clear', 'cd', 'add-dir', 'rename'].includes(e.command)) throw new Error(`Unexpected fixture session command ${e.command}`)
    return {}
  })
  on('session.messages', async ($, e) => {
    digesting = true
    const hold = e.agentId === undefined ? fake.holdConversationRead : undefined
    if (hold) {
      fake.holdConversationRead = undefined
      await hold
    }
    if (e.agentId !== undefined && fake.unreadableAgents.has(e.agentId))
      return { value: { deny: `cannot read agent ${e.agentId}` } } as never
    if (e.agentId !== undefined)
      return { value: e.as === 'api' ? fake.agentMessages.get(e.agentId) ?? [] : fake.agentSummaries.get(e.agentId) ?? [] } as never
    if (e.as !== 'api') return { value: fake.summaries } as never
    if (fake.holdExport) await fake.holdExport
    fake.exports++
    return { value: fake.messages }
  })
  on('model.complete', ($, e) => {
    fake.summaryRequests.push({ model: e.model, prompt: e.prompt })
    return { value: {
      isAnswered: true, text: fake.summaryReply ?? '{"summary":"Finished","threadSearchSummary":null}',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } }
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'Compacted summary', toolUses: [] }] }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.invalidate', ($, e, next) => { fake.invalidates++; return next(e) })
  // The host draws these sites itself when the plugin passes them on unchanged.
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Text', props: {}, children: ['the band'] }))
  on('ui.render', { component: 'CommandOutput' }, ($, e) =>
    ({ type: 'Text', props: {}, children: [`the output row: ${e.props.text}`] }))
  on('ui.render', { component: 'UserMessage' }, ($, e) =>
    ({ type: 'Text', props: {}, children: [`the user row: ${e.props.text}`] }))
  on('ui.status', ($, e) => { fake.statuses.push(e.text); return { value: undefined } })
  on('ui.log', async (_$, e) => {
    // Claude drops a log whose destination is anything else, so the person never sees it.
    if (e.to !== undefined && e.to !== 'transcript' && e.to !== 'debug')
      fake.violations.push(`ui.log with an invalid destination ${JSON.stringify(e.to)}: ${e.text}`)
    const ran = e.to === 'debug' ? /^Ran the plugin's own command to draw the Delta item (\S+)\.$/.exec(e.text) : null
    if (ran && fake.showRuns !== 'none') {
      const id = ran[1]!
      const rows = commandRunRows('delta', fake.showRuns === 'queued' ? '' : `show ${id}`, showAnswer(id), { kind: 'plugin', name: 'delta' })
      for (const stored of rows) await engine?.session.append({ ...stored, uuid: `${stored.uuid}-${id}` } as never)
    }
    const row = /^Adding a row to Claude's context: (.*)$/s.exec(e.text)
    if (e.to === 'debug' && e.text.startsWith('Delta update check:')) fake.updateDebug.push(e.text)
    if (e.to === 'debug' && e.text.startsWith('Delta plugin update check:')) fake.pluginUpdateDebug.push(e.text)
    if (e.to !== 'debug') fake.logs.push(e.text)
    else {
      fake.debugLogs.push(e.text)
      if (row) fake.rows.push(row[1]!)
    }
    const shared = e.to === 'debug' ? /^Delta share link: (.*)$/.exec(e.text) : null
    if (shared) for (const resolve of linkWaiters.splice(0)) resolve(shared[1]!)
    if (e.to !== 'debug') {
      const index = fake.logs.length - 1
      for (let position = logWaiters.length - 1; position >= 0; position--) {
        const waiter = logWaiters[position]!
        if (index >= waiter.start && waiter.match(e.text)) {
          logWaiters.splice(position, 1)
          waiter.resolve(e.text)
        }
      }
    }
    return { value: undefined }
  })
  on('prompt.submit', ($, e) => {
    fake.entered.push({ text: e.text, context: e.context, turnId: e.turnId })
    return fake.refusePrompt ? { drop: fake.refusePrompt } : { text: e.text, context: e.context }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.abort', async ($, e) => {
    fake.aborts.push(e.turnId)
    if (fake.holdAbort) await fake.holdAbort
    return { value: undefined }
  })
  on('tool.call', async ($, e) => {
    // Joining asks nothing of its own; Claude's folder trust prompt is the only question.
    if (e.tool === 'TaskStop') {
      fake.taskStops.push(String((e as Record<string, unknown>).task_id))
      return { result: { message: 'stopped' } } as any
    }
    if (e.tool === 'AskUserQuestion') {
      fake.questions.push(e)
      // A test answers the dialog through `answerQuestion`; otherwise it is dismissed, as a person
      // who closes the prompt would.
      const answer = fake.answerQuestion?.(e as never)
      if (answer !== undefined) return await answer as never
      // `/delta share` asks who should see the session; unless a test answers, it takes the first
      // option, sharing with the organization as the command did before it asked.
      const question = (e as any).input?.questions?.[0] ?? (e as any).questions?.[0]
      // Sign-in asks before opening the browser; unless a test answers, the person agrees.
      if (question?.question?.startsWith('Delta needs you to sign in'))
        return { result: { answers: { [question.question]: 'Sign in' } } } as never
      if (question?.question?.includes('Who should see this session?'))
        return { result: { answers: { [question.question]: question.options[0].label } } } as never
      return { deny: 'the person dismissed the question' } as never
    }
    if (e.tool === 'Agent') {
      fake.agentCalls.push({ ...e } as Record<string, unknown>)
      const spawned = await fake.spawnForAgentCall?.(e as never)
      const background = (e as Record<string, unknown>).run_in_background === true
      return { result: { status: background ? 'async_launched' : 'completed', agentId: spawned?.agentId } } as any
    }
    // Claude makes a worktree of the checkout and moves the session into it, and back out.
    if (e.tool === 'EnterWorktree') {
      const worktreePath = `${fake.checkoutRoot}/.claude/worktrees/${(e as any).name ?? 'session'}`
      fake.worktreeDirectories.add(worktreePath)
      fake.sessionWorktree = worktreePath
      return { result: { worktreePath, worktreeBranch: `claude/${(e as any).name ?? 'session'}`, message: 'entered' } } as any
    }
    if (e.tool === 'ExitWorktree') {
      const worktreePath = fake.sessionWorktree
      if (!worktreePath) return { result: 'Not in a worktree', isError: true } as any
      if ((e as any).action === 'remove') {
        if (fake.activeCheckouts.has(worktreePath) || fake.releasingCheckouts.has(worktreePath))
          fake.violations.push(`removed the worktree ${worktreePath} while Delta still synced it`)
        fake.worktreeDirectories.delete(worktreePath)
      }
      fake.sessionWorktree = undefined
      return { result: { action: (e as any).action, originalCwd: CHECKOUT, worktreePath, message: 'exited' } } as any
    }
    if (fake.holdTool) await fake.holdTool
    return fake.toolResult
  })
  const removeFile = (named: string) => {
    const path = fixturePath(named)
    const sequence = Number(/\/([0-9]+)-[0-9]+\.json$/.exec(path)?.[1])
    // A session whose binding is gone stopped recording and owns no records, so its outbox may go.
    const owner = /\/outbox\/([^/]+)\//.exec(path)?.[1]
    const abandoned = owner !== undefined && fake.binding(owner) === undefined
    if (path.includes('/outbox/') && !(sequence < fake.server.next) && !abandoned) fake.violations.push(`deleted an unsynchronized record: ${path}`)
    fake.files.delete(path)
  }
  on('fs.write', ($, e) => {
    if (fake.failWrite) throw new Error('disk full')
    if (stateKey(e.path) && (typeof fake.failStoreSet === 'function' ? fake.failStoreSet() : fake.failStoreSet))
      throw new Error('store unavailable')
    fake.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.read', async ($, e) => {
    const state = stateKey(e.path)
    const hold = state === undefined ? undefined : fake.holdStoreGet?.(state)
    if (hold) await hold
    if (e.path.replace(/\\/g, '/').endsWith('/.claude-plugin/plugin.json'))
      fake.pluginRoot = e.path.slice(0, -'/.claude-plugin/plugin.json'.length)
    const value = fake.files.get(e.path) ??
      (e.path.replace(/\\/g, '/').endsWith('/.claude-plugin/plugin.json') ? JSON.stringify({ name: 'delta', version: fake.pluginVersion }) : undefined)
    // A state file not yet saved is an ordinary miss, which the engine refuses; any other is a test's mistake.
    if (value === undefined && fixturePath(e.path).includes('/delta-plugin/sessions/')) return { deny: `ENOENT: no such file or directory, open '${e.path}'` }
    if (value === undefined) throw new Error(`Missing fixture file: ${e.path}`)
    return { value }
  })
  onNewer('fs.rename', 'load', ($: unknown, e: { from: string; to: string }) => {
    const text = fake.files.get(e.from)
    if (text === undefined) throw new Error(`ENOENT: ${e.from}`)
    fake.files.set(e.to, text)
    fake.files.delete(e.from)
    return { value: undefined }
  })
  onNewer('fs.remove', 'load', ($: unknown, e: { path: string }) => {
    if ([...fake.files.keys()].some((path) => path.startsWith(`${fixturePath(e.path)}/`))) throw new Error(`ENOTEMPTY: ${e.path}`)
    if (!fake.files.has(e.path)) return { value: undefined }
    fake.removals++
    if (fake.failRemoval) throw new Error('removal denied')
    removeFile(e.path)
    return { value: undefined }
  })
  on('fs.stat', ($, e) => {
    // Claude's `fs.stat` answers for a link that leads nowhere rather than rejecting.
    if (fake.danglingLinks.has(e.path)) return { value: { kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true } }
    if (fake.links.has(e.path)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: true } }
    if (fake.worktreeDirectories.has(e.path)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }
    const text = fake.files.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'file' as const, size: new TextEncoder().encode(text).byteLength, mtimeMs: fake.modified.get(e.path) ?? 0, isLink: false } }
  })
  on('fs.exists', ($, e) => ({ value: !fake.deletedDirectories.has(e.path) && (fake.links.has(e.path) ||
    fake.worktreeDirectories.has(e.path) || e.path === CHECKOUT || e.path === fake.checkoutRoot ||
    [...fake.files.keys()].some((path) => path === fixturePath(e.path) || path.startsWith(`${fixturePath(e.path)}/`))) }))
  on('fs.list', async ($, e) => {
    fake.listed.push(e.path)
    if (fake.unlistable.has(fixturePath(e.path))) throw new Error(`ENOENT: ${e.path}`)
    if (fake.holdOutboxListing && fixturePath(e.path).includes('/delta-plugin/outbox')) await fake.holdOutboxListing
    const prefix = `${fixturePath(e.path)}/`
    const below = [...fake.files.keys()].filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length))
    // A file deeper down makes a folder here, listed once.
    const folders = [...new Set(below.filter((name) => name.includes('/')).map((name) => name.slice(0, name.indexOf('/'))))]
    // Links and worktrees directly in the folder, as a link stands, not what it leads to.
    const within = (paths: Iterable<string>) => [...paths].filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
      .map((path) => path.slice(prefix.length))
    return { value: [
      ...below.filter((name) => !name.includes('/'))
        .map((name) => ({ name, kind: 'file' as const, size: 1, mtimeMs: fake.modified.get(`${prefix}${name}`) ?? 0, isLink: false })),
      ...folders.map((name) => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })),
      ...within(fake.worktreeDirectories.keys()).map((name) => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })),
      ...within(fake.links.keys()).map((name) => ({ name, kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true })),
    ] }
  })
  on('http.fetch', async ($, e) => {
    if (!/^https:\/\/raw\.githubusercontent\.com\/zed-industries\/delta-claude\/(main|develop)\/\.claude-plugin\/plugin\.json$/.test(e.url))
      throw new Error(`Unexpected fixture HTTP request: ${e.url}`)
    fake.pluginHttpCalls.push(e.url)
    await fake.holdPluginHttp
    return { value: { status: fake.pluginHttpStatus, ok: fake.pluginHttpStatus === 200, headers: {},
      text: JSON.stringify({ name: 'delta', version: fake.pluginReleaseVersion }) } }
  })
  /** Delta's telemetry counts each integration's commands, so every Delta command the plugin runs says it is Claude Code's. */
  const expectLabelled = (argv: readonly string[], env: Record<string, string> | undefined) => {
    if (/(^|[\\/])delta(\.exe)?$/i.test(argv[0] ?? '') && env?.DELTA_CLI_INTEGRATION !== 'claude_code')
      fake.violations.push(`Delta command without the Claude Code label: ${argv.slice(1).join(' ')}`)
  }

  async function updateOutput(argv: readonly string[]) {
    await fake.holdUpdate
    if (fake.updateFailure === 'old-cli')
      return { stdout: '', exitCode: 2, stderr: "error: unrecognized subcommand 'update'" }
    if (fake.updateFailure === 'old-options' && argv.includes('--download-only'))
      return { stdout: '', exitCode: 2, stderr: "error: unexpected argument '--download-only' found\n\nUsage: delta.exe update [OPTIONS]\n" }
    if (fake.updateFailure === 'crash')
      return { stdout: '', exitCode: 101, stderr: "thread 'main' panicked at src/main.rs:1:1:\nboom\n" }
    if (fake.updateFailure === 'app-working')
      return { stdout: JSON.stringify({ error: {
        code: 'app_working', retryable: true,
        message: 'Delta is running agent work, such as a turn or a terminal. Nothing was stopped; run `delta update` again once it finishes.',
      } }), exitCode: 2, stderr: '' }
    if (fake.updateFailure === 'network' || fake.updateFailure === 'app-running')
      return { stdout: JSON.stringify({ error: {
        code: fake.updateFailure === 'network' ? 'network_error' : 'app_running',
        message: fake.updateFailure === 'network' ? 'Check network access.' : 'Quit Delta and retry.',
        retryable: true,
      } }), exitCode: 1, stderr: '' }
    const status = argv.includes('--check') || !fake.updateCanInstall ? fake.updateStatus : fake.updateInstallStatus
    return { stdout: fake.updateFailure === 'malformed' ? '{}' : JSON.stringify({
      schema_version: 1, status, current_version: '1.0.0', latest_version: '1.1.0', channel: 'stable',
      can_install: fake.updateCanInstall, message: fake.updateMessage,
      ...status === 'install_ready' ? { install_argv: UPDATE_HELPER_ARGV } : {},
    }), exitCode: 0, stderr: '' }
  }
  on('process.run', async ($, e) => {
    expectLabelled(e.argv, e.init?.env)
    if (e.init?.env?.DELTA_CLI_INTEGRATION === 'claude_code' && fake.deletedDirectories.has(e.init.cwd ?? fake.cwd))
      return { deny: 'ENOENT: process working directory was removed' }
    const argv = [...e.argv]
    const output = (stdout: string, exitCode = 0, stderr = '') => {
      const bytes = new TextEncoder().encode(stdout)
      const limit = 4 * 1024 * 1024
      return { value: { exitCode, stdout: new TextDecoder().decode(bytes.subarray(0, limit)), stderr,
        isStdoutTruncated: bytes.length > limit, isStderrTruncated: false } }
    }
    if (argv[0] === 'claude' && fake.claudeMissing) return output('', 127, 'claude: command not found')
    if (argv[0] === 'claude' && argv[1] === '--bg') {
      fake.backgroundRuns.push(argv)
      return output('backgrounded · 3f8b154b\n')
    }
    if (argv[0] === 'claude' && argv.slice(1).join(' ') === 'plugin list --json') {
      fake.pluginListCalls++
      return output(JSON.stringify(fake.pluginInstalled ? [{
        id: 'delta@zed-industries', enabled: true, scope: fake.pluginScope,
        version: fake.pluginInstalledVersion, installPath: fake.pluginInstallPath ?? fake.pluginRoot,
        ...['project', 'local'].includes(fake.pluginScope) ? { projectPath: fake.root ?? fake.cwd } : {},
      }] : []))
    }
    if (argv[0] === 'claude' && argv.slice(1).join(' ') === 'plugin marketplace list --json')
      return output(JSON.stringify([fake.pluginMarketplace]))
    if (argv[0] === 'claude' && argv[1] === 'plugin' && argv[2] === 'marketplace' && argv[3] === 'update') {
      fake.pluginMarketplaceRefreshes.push(argv)
      if (fake.pluginMarketplaceFailure) return output('', 1, fake.pluginMarketplaceFailure)
      return output(JSON.stringify({ command: 'marketplace-update', outcome: 'ok', marketplace: 'zed-industries',
        message: 'Refreshed marketplace.' }))
    }
    if (argv[0] === 'claude' && argv[1] === 'plugin' && argv[2] === 'update') {
      fake.pluginUpdateCalls.push({ argv, cwd: e.init?.cwd, timeoutMs: e.init?.timeoutMs })
      await fake.holdPluginUpdate
      if (fake.pluginUpdateFailure) return output('', 1, fake.pluginUpdateFailure)
      fake.pluginInstalledVersion = fake.pluginReleaseVersion
      return output(JSON.stringify({ command: 'update', outcome: 'ok', pluginId: 'delta@zed-industries',
        message: `Delta plugin ${fake.pluginInstalledVersion} is installed.` }))
    }
    if (argv[0] === 'where.exe') return output(`${WINDOWS_DELTA}\r\n`)
    // Discovery asks a CLI found on PATH whether it is Delta before selecting it.
    if (argv[0] === WINDOWS_DELTA && argv.slice(1).join(' ') === '--json thread contract')
      return output(JSON.stringify(cliFixture('contract', {})))
    // The plugin reads its own Claude process, then asks which of a session's claimants still run.
    if (argv[0] === 'sh' && argv[2]?.includes('ps -o pid=,lstart='))
      return output(fake.processes.filter((process) => argv[4] === undefined || argv[4].split(',').includes(String(process.pid)))
        .slice(0, argv[4] === undefined ? 1 : undefined).map((process) => `${process.pid} ${process.started}\n`).join(''))
    if (argv[0] === 'sh') {
      const discovery = !argv[2]?.includes('--non-interactive')
      if (discovery && e.init?.timeoutMs === 5_000) fake.updateDiscoveries++
      else fake.cliSetups.push(discovery ? 'discover' : 'install')
      await fake.holdCliSetup?.(!discovery)
      // The fake's CLI sits at an install location, which discovery selects without probing it.
      if (discovery) return fake.cliMissing ? output('') : output('installed /selected/delta\n')
      fake.cliMissing = false
      return output('/selected/delta\n')
    }
    const parsed = cliArguments(argv)
    if ((argv[0] === '/selected/delta' || argv[0] === WINDOWS_DELTA) && argv[1] === 'update' &&
        (argv.slice(2).join(' ') === '--check --json' || argv.slice(2).join(' ') === '--json')) {
      fake.installUpdates.push({ argv, timeoutMs: e.init?.timeoutMs, env: e.init?.env })
      const result = await updateOutput(argv)
      return output(result.stdout, result.exitCode, result.stderr)
    }
    const operation = parsed?.positionals[1]
    if (operation) fake.cliIntegrations.push({ operation, integration: e.init?.env?.DELTA_CLI_INTEGRATION,
      ...e.init?.env?.DELTA_CLI_COMMAND_FORM ? { commandForm: e.init.env.DELTA_CLI_COMMAND_FORM } : {} })
    // Setup reads the account's login to recognise its personal organization; the read changes nothing.
    if (parsed?.positionals[0] === 'auth' && operation === 'status' && argv.includes('--json'))
      return output(JSON.stringify({ status: 'signed_in', account: { account_id: 'user', login: 'tester' } }))
    if (parsed?.positionals[0] === 'org' && argv.includes('--json')) {
      fake.commands.push(argv)
      fake.orgTimeouts.push(e.init?.timeoutMs)
      // Setup creates a team organization only when the account has none; the name follows `--`.
      if (parsed.positionals[1] === 'create' && argv.at(-2) === '--' && !(fake.organizations ?? []).length) {
        const organization = { id: 'org-created', name: parsed.positionals[2]!, current: false }
        fake.organizations = [organization]
        return output(JSON.stringify({ operation: 'created', organization, refresh_warning: null }))
      }
      if (parsed.positionals[1] !== 'list') {
        fake.violations.push(`forbidden command: ${argv.join(' ')}`)
        throw new Error(`forbidden command ${argv.join(' ')}`)
      }
      if (fake.failOrgList)
        return output(JSON.stringify(cliFixture('error', faultEnvelope({
          code: 'authentication_required', message: 'Sign in to Delta to list organizations',
        }))), 2)
      return output(JSON.stringify({
        operation: 'listed',
        organizations: fake.organizations ?? [{ id: 'org-1', name: 'Zed', current: true }],
      }))
    }
    // Capture runs around tool calls, so it is recorded apart from the recording commands.
    if (operation === 'capture') {
      const [action, reference] = [parsed!.positionals[2]!, parsed!.positionals[3]!]
      const toolUseId = String(parsed!.options['--tool-call-id'])
      fake.captures.push([action, reference, toolUseId,
        String(parsed!.options[action === 'start' ? '--started-at' : '--ended-at']),
        String(parsed!.options['--external-id'])])
      const answer = fake.captureFailure ? output('', 1, fake.captureFailure)
        : output(JSON.stringify({
          operation: 'capture', thread_id: fake.server.thread, tool_call_id: toolUseId,
          capturing: action === 'start', checkouts: action === 'start' ? 1 : 0,
        }))
      await fake.holdCaptures
      return answer
    }
    // The recording-contract probe is counted on its own (`contractChecks`) so tests asserting the
    // plugin's recording commands through `commands`/`delta()`/`operations()` stay unaffected by it.
    if (operation === 'contract') {
      // A test may hold policy discovery or the contract check itself, as it holds create/upload/attach.
      // The answer is fixed when asked, so a held check reports the CLI that was asked.
      fake.contractChecks++
      const answer = fake.contractUnknownSubcommand ? output('', 2, "error: unrecognized subcommand 'contract'")
        : output(JSON.stringify(cliFixture('contract', fake.contractRange ?? {})))
      const contractHold = await fake.holdRun?.(operation)
      if (contractHold) await contractHold
      return answer
    }
    // How a file is replaced before Claude Code 2.1.333: no command of Delta's to record.
    const moved = argv[0] === 'mv' && argv[1] === '-f' ? argv.slice(3)
      : argv[0] === 'powershell.exe' && argv.at(-1)!.includes('::Move') ? JSON.parse((e as any).init.stdin) as string[] : undefined
    if (moved) {
      fake.files.set(moved[1]!, fake.files.get(moved[0]!)!)
      fake.files.delete(moved[0]!)
      return output('')
    }
    fake.commands.push(argv)
    if (argv[0] === '/selected/delta' && argv[1] === 'org')
      return { value: fake.organizationResult }
    if (argv[0] === 'git') {
      if (fake.failGit) return output('', 128, "fatal: detected dubious ownership in repository at '/repo'\n")
      if (fake.outsideGit.has(String((e as any).init?.cwd ?? '')))
        return output('', 128, 'fatal: not a git repository (or any of the parent directories): .git\n')
      if (argv[1] === 'remote') return output(fake.gitRemotes.map((name) => `${name}\n`).join(''))
      if (argv.includes('--git-common-dir')) return output(`${fake.gitCommonDir}\n`)
      // Claude names the branch of a worktree it makes for a subagent after the agent.
      if (argv[1] === 'worktree' && argv[2] === 'list') return output([...fake.worktreeDirectories]
        .filter((path) => !path.endsWith('.claude-worktree'))
        .map((path) => `worktree ${path}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/claude/${path.slice(path.lastIndexOf('/') + 1)}\n\n`).join(''))
      // A subagent's isolated worktree is a checkout of its own.
      const cwd = String((e as any).init?.cwd ?? '')
      if (cwd.includes('/.claude/worktrees/')) return output(`${cwd}\n`)
      return output(`${fake.checkoutRoot}\n`)
    }
    if (argv[0] === 'pwd') return output(`${(e as any).init?.cwd ?? CONFIG}\n`)
    if (argv[0] === 'open') {
      if (fake.failOpen) return output('', 1, 'open: command not found')
      fake.opened.push(argv[1]!)
      return output('')
    }
    // Moving Claude's worktree aside and linking its path to a fork, as a subagent's own definition isolates it.
    // How files and folders are removed on Windows before Claude Code 2.1.333.
    if (argv[0] === 'powershell.exe' && argv.at(-1)!.includes('::Delete')) {
      fake.removals++
      if (fake.failRemoval) return output('', 1, 'removal denied')
      for (const named of JSON.parse((e as any).init.stdin) as string[]) {
        for (const path of [...fake.files.keys()]) {
          if (path === fixturePath(named) || path.startsWith(`${fixturePath(named)}/`)) removeFile(path)
        }
      }
      return output('')
    }
    if (argv[0] === 'mv' || argv[0] === 'ln' || (argv[0] === 'rm' && fake.links.has(argv[2]!))) {
      fake.linkCommands.push(argv.join(' '))
      if (argv[0] === 'ln') fake.links.set(argv[4]!, argv[3]!)
      if (argv[0] === 'mv' && fake.worktreeDirectories.delete(argv[2]!)) fake.worktreeDirectories.add(argv[3]!)
      if (argv[0] === 'rm') {
        fake.links.delete(argv[2]!)
        fake.danglingLinks.delete(argv[2]!)
      }
      return output('')
    }
    if (argv[0] === 'rm') {
      fake.removals++
      if (fake.failRemoval) return output('', 1, 'removal denied')
      // `-rf` names folders, and removes every file below each.
      const removed = argv[1] !== '-rf' ? argv.slice(3) : argv.slice(3).flatMap((folder) =>
        [...fake.files.keys()].filter((path) => path.startsWith(`${folder}/`)))
      for (const path of removed) removeFile(path)
      return output('')
    }
    if (parsed?.positionals[0] === 'worktree' && operation === 'list') fake.listTimeouts.push((e as any).init?.timeoutMs)
    const runHold = await fake.holdRun?.(parsed?.positionals[0] === 'worktree' && operation === 'create'
      ? 'worktree create' : operation)
    if (runHold) await runHold
    const subagent = subagentCommand(parsed, argv, operation, (e as any).init?.stdin ?? '', output)
    if (subagent) return subagent
    if (parsed?.positionals[0] === 'worktree' && operation === 'list') {
      if (!matchesCommand(argv, ['worktree', 'list'], {}))
        fake.violations.push(`unexpected worktree list: ${argv.join(' ')}`)
      const local = new Map(fake.server.localWorktrees)
      if (fake.server.mount && !local.has(fake.server.mount.reference.split('#')[0]!))
        local.set(fake.server.mount.reference.split('#')[0]!, { directory: fake.server.mount.directory, mounted: true })
      return output(JSON.stringify({ operation: 'listed', worktrees: [...local.entries()].map(([reference, entry]) => ({
        reference: `${reference}#t=0`, worktree_id: null, repository: 'repo', timeline: '0',
        directories: entry.mounted ? [{
          directory: entry.directory, error: null, owners: [],
          state: fake.activeCheckouts.has(entry.directory) || fake.releasingCheckouts.has(entry.directory) ? 'mounted' : 'inactive',
        }] : [],
      })), ...fake.managedCheckouts ? { managed_checkouts: fake.managedCheckouts } : {} }))
    }
    if (parsed?.positionals[0] === 'worktree' && operation === 'create') {
      if (!matchesCommand(argv, ['worktree', 'create', parsed.positionals[2]!], {}))
        fake.violations.push(`unexpected worktree create: ${argv.join(' ')}`)
      const fault = fake.commandFault?.operation === 'worktree create' ? fake.commandFault : undefined
      if (fault) return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      const reference = `00000000-0000-4000-8000-${(++fake.nextWorktree).toString(16).padStart(12, '0')}`
      fake.server.localWorktrees.set(reference, { directory: parsed.positionals[2]!, mounted: false })
      return output(JSON.stringify({ operation: 'created', worktree_id: reference, reference }))
    }
    if (parsed?.positionals[0] === 'worktree' && operation === 'attach') {
      const thread = String(parsed.options['--thread'])
      if (!matchesCommand(argv, ['worktree', 'attach', parsed.positionals[2]!], { '--thread': thread }))
        fake.violations.push(`unexpected worktree attach: ${argv.join(' ')}`)
      const fault = fake.commandFault?.operation === 'attach' ? fake.commandFault : undefined
      if (fault && !fault.after)
        return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      const local = String(parsed.positionals[2]).split('#')[0]!
      const checkout = fake.server.localWorktrees.get(local) ??
        (fake.server.mount?.reference.split('#')[0] === local
          ? { directory: fake.server.mount.directory, mounted: true } : undefined)
      const child = [...fake.server.subagents.values()].find((entry) => entry.thread === thread)
      if (!checkout && !child) {
        fake.violations.push(`attached an unknown local worktree: ${argv.join(' ')}`)
        return output(JSON.stringify(cliFixture('error', faultEnvelope({ code: 'worktree_invalid_reference', message: 'unknown worktree' }))), 2)
      }
      const reference = `${local}#t=0`
      // A thread holds one worktree per Git checkout, and Claude's worktrees share the sharer's.
      if (!child && fake.server.mount?.thread === thread &&
          (samePath(fake.server.mount.directory, checkout!.directory) ||
            checkout!.directory.startsWith(`${fake.checkoutRoot}/.claude/worktrees/`)) &&
          fake.server.mount.reference.split('#')[0] !== local)
        return output(JSON.stringify(cliFixture('error', faultEnvelope({
          code: 'failed', reason: 'worktree_conflict', retryable: false,
          message: 'the thread already has a worktree from this Git checkout',
        }))), 2)
      if (child) child.checkout = { directory: checkout?.directory ?? CHECKOUT, reference }
      else {
        fake.server.mount = { thread, directory: checkout!.directory, reference }
        if (!fake.activeCheckouts.has(checkout!.directory)) fake.server.checkout = 'inactive'
      }
      return fault ? output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
        : output(JSON.stringify({ operation: 'attached', thread_id: thread, reference, ...fake.attachmentPatch }))
    }
    if (parsed?.positionals[0] === 'worktree' && operation === 'detach') {
      const thread = String(parsed.options['--thread'])
      const reference = String(parsed.positionals[2])
      if (!matchesCommand(argv, ['worktree', 'detach', reference], { '--thread': thread }))
        fake.violations.push(`unexpected worktree detach: ${argv.join(' ')}`)
      const fault = fake.commandFault?.operation === 'worktree detach' ? fake.commandFault : undefined
      if (fault) return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      if (fake.server.mount?.thread === thread && fake.server.mount.reference.split('#')[0] === reference.split('#')[0]) {
        if (fake.activeCheckouts.has(fake.server.mount.directory))
          fake.violations.push(`detached ${fake.server.mount.directory} while it was still mounted`)
        fake.server.mount = undefined
        fake.server.checkout = 'missing'
      }
      return output(JSON.stringify(cliFixture('detach', { thread_id: thread, reference })))
    }
    if (operation === 'unmount') {
      fake.violations.push(`obsolete unmount command: ${argv.join(' ')}`)
      return output(JSON.stringify(cliFixture('error', faultEnvelope({ code: 'worktree_unsupported', message: 'unmount was removed' }))), 2)
    }
    const source = { '--source': 'claude-code', '--external-id': fake.producer ?? fake.session }
    const positionals = operation === 'create' ? [] : operation === 'attach' ? [CHECKOUT] : [threadLocator(parsed?.positionals[2])]
    if (operation === 'invite') {
      const emails = parsed!.positionals.slice(3)
      if (!matchesCommand(argv, ['thread', 'invite', threadLocator(parsed!.positionals[2]), ...emails], {}) ||
          argv[argv.length - emails.length - 1] !== '--' || !emails.length) {
        fake.violations.push(`forbidden command: ${argv.join(' ')}`)
        throw new Error(`forbidden command ${argv.join(' ')}`)
      }
      const fault = fake.commandFault?.operation === 'invite' ? fake.commandFault : undefined
      if (fault) return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      // A thread not yet on the server is uploaded privately first, so only the invited people see it.
      fake.server.upload ??= { organization: 'org-1', visibility: 'private' }
      fake.server.registered = true
      fake.server.confirmed = true
      fake.server.invited.push(...emails)
      return output(JSON.stringify(cliFixture('invite', {
        thread_id: fake.server.thread, url: urlOf(),
        results: emails.map((email) => fake.inviteFailures[email]
          ? { status: 'failed', email, reason: 'already_member', message: fake.inviteFailures[email] }
          : { status: 'invited', email }),
      })))
    }
    const options = operation === 'attach' ? { '--thread': fake.server.thread }
      : operation === 'share' ? { '--visibility': 'organization' }
      : operation === 'unshare' ? {}
      : operation === 'fork' || operation === 'discard' ? { ...operation === 'discard' ? { '--force': true as any } : {} }
      : operation === 'append' ? { ...source, '--producer-name': 'Claude Code' }
      : source
    // Create carries its upload intent for an automatic session, and omits it for an explicit share.
    const optional = operation === 'append' ? ['--acknowledge']
      : operation === 'create' ? ['--organization', '--visibility'] : []
    if (!['create', 'attach', 'share', 'unshare', 'status', 'append', 'fork', 'discard'].includes(operation ?? '') ||
        !matchesCommand(argv, [operation === 'attach' ? 'worktree' : 'thread', operation, ...positionals], options, optional)) {
      fake.violations.push(`forbidden command: ${argv.join(' ')}`)
      throw new Error(`forbidden command ${argv.join(' ')}`)
    }
    const fault = fake.commandFault?.operation === operation ? fake.commandFault : undefined
    const failed = () => output(JSON.stringify(cliFixture('error', faultEnvelope(fault!))), fault!.exitCode ?? 2)
    if (fault?.hang) {
      const timeoutMs = e.init?.timeoutMs ?? 30_000
      await fake.clock.sleep(timeoutMs)
      return { deny: `$.process.run(${argv[0]}) aborted: still running after ${timeoutMs}ms` } as never
    }
    if (fault && !fault.after) return failed()
    if (operation === 'create') {
      const organization = parsed!.options['--organization']
      const visibility = String(parsed!.options['--visibility'])
      if (organization !== undefined) {
        if (!['private', 'organization'].includes(visibility))
          fake.violations.push(`unexpected upload visibility: ${visibility}`)
        if (fake.server.upload && fake.server.upload.organization !== organization)
          return output(JSON.stringify(cliFixture('error', faultEnvelope({
            code: 'organization_mismatch', reason: 'organization_mismatch',
            message: 'this thread already uploads to a different organization',
          }))), 2)
      }
      const created = !fake.server.thread
      fake.server.thread ??= fake.threadId
      // Re-running create keeps the first accepted intent, like the real CLI's idempotent create.
      if (organization !== undefined)
        fake.server.upload ??= { organization: String(organization), visibility: visibility as 'private' | 'organization' }
      return fault ? failed() : output(JSON.stringify(cliFixture('create', { thread_id: fake.server.thread, created })))
    }
    const thread = fake.server.thread
    if (operation === 'attach') {
      fake.server.mount = {
        thread: thread!, directory: CHECKOUT, reference: '00000000-0000-4000-8000-000000000001#t=0',
      }
      fake.server.checkout = 'attached'
      return fault ? failed() : output(JSON.stringify(cliFixture('attach', {
        reference: fake.server.mount.reference, directory: fake.server.mount.directory,
        ...fake.attachmentPatch,
      })))
    }
    if (operation === 'share') {
      fake.server.shared = true
      fake.server.visibility = 'organization'
      return fault ? failed() : output(JSON.stringify(cliFixture('share', {
        thread_id: thread, url: urlOf(), ...fake.publicationPatch,
      })))
    }
    if (operation === 'unshare') {
      if (!fake.server.registered && !fake.server.shared)
        return output(JSON.stringify(cliFixture('error', faultEnvelope({
          code: 'not_shared', message: 'this thread has no Cloud record to unshare',
        }))), 2)
      if (fault && !fault.after) return failed()
      fake.server.shared = false
      fake.server.registered = true
      fake.server.visibility = 'private'
      return fault ? failed() : output(JSON.stringify({ operation: 'unshared', thread_id: thread, visibility: 'private' }))
    }
    if (operation === 'status') {
      const result = statusReply()
      return output(result.stdout, result.code)
    }
    if (operation === 'fork') {
      // A fork copies the refused local state into a new kept thread; the original still requires the discard.
      const fork = fake.refusedChanges?.fork ?? 'thread_fork_example'
      return fault ? failed() : output(JSON.stringify({
        source_thread_id: thread, thread_id: fork, name: `${thread} (local changes)`,
      }, null, 2))
    }
    if (operation === 'discard') {
      fake.refusedChanges = undefined
      return fault ? failed() : output(JSON.stringify(fake.state()))
    }
    fake.appendCalls++
    if (fake.holdAppend) await fake.holdAppend
    return deliver(((e as any).init?.stdin ?? '').split('\n').filter((line: string) => line.length), output)
  })
  on('process.spawn', async function* ($, e, next) {
    expectLabelled(e.argv, e.env)
    if (e.env?.DELTA_CLI_INTEGRATION === 'claude_code' && fake.deletedDirectories.has(e.cwd ?? fake.cwd))
      throw new Error('ENOENT: process working directory was removed')
    if (e.argv[0] === UPDATE_HELPER) {
      fake.installUpdates.push({ argv: [...e.argv], env: e.env })
      const outcome = fake.helperOutcome
      if (outcome === 'crash') return { value: { code: 3221225477, signal: null } }
      yield { stream: 'stderr', text: progressEvent({ phase: 'preparing', version: '1.1.0' }) }
      if (typeof outcome === 'object') {
        yield { stream: 'stderr', text: `delta: ${outcome.message}\n` }
        yield { stream: 'stdout', text: JSON.stringify({ error: { ...outcome, retryable: false } }) }
        return { value: { code: 2, signal: null } }
      }
      yield { stream: 'stderr', text: progressEvent({ phase: 'installing', version: '1.1.0' }) + JSON.stringify({
        schema_version: 1, type: 'action_required', action: 'approve_installer', message: UPDATE_HELPER_APPROVAL,
      }) + '\n' }
      if (fake.holdHelper && !await Promise.race([fake.holdHelper.then(() => true), new Promise<false>((resolve) => {
        next.signal.addEventListener('abort', () => resolve(false), { once: true })
      })])) {
        fake.helperStopped = true
        return { value: { code: null, signal: 'SIGTERM' } }
      }
      yield { stream: 'stdout', text: JSON.stringify({
        schema_version: 1, status: 'updated', current_version: '1.0.0', latest_version: '1.1.0', channel: 'stable',
        can_install: true, message: 'Delta was updated.',
        ...outcome === 'unsaid' ? {} : { restart_required: outcome === 'restart' },
      }) }
      return { value: { code: 0, signal: null } }
    }
    if ((e.argv[0] === '/selected/delta' || e.argv[0] === WINDOWS_DELTA) && e.argv[1] === 'update') {
      fake.installUpdates.push({ argv: [...e.argv], env: e.env })
      yield { stream: 'stderr', text: progressEvent({ phase: 'checking' }) }
      // An event can arrive in pieces, as any stderr text can.
      const downloading = progressEvent({ phase: 'downloading', version: '1.1.0', percent: 25 })
      yield { stream: 'stderr', text: downloading.slice(0, 20) }
      yield { stream: 'stderr', text: downloading.slice(20) }
      yield { stream: 'stderr', text: progressEvent({ phase: 'downloading', version: '1.1.0', percent: 45 }) }
      const result = await Promise.race([updateOutput(e.argv), new Promise<undefined>((resolve) => {
        next.signal.addEventListener('abort', () => resolve(undefined), { once: true })
      })])
      if (!result) return { value: { code: null, signal: 'SIGTERM' } }
      if (result.stderr) yield { stream: 'stderr', text: result.stderr }
      if (result.stdout) yield { stream: 'stdout', text: result.stdout }
      return { value: { code: result.exitCode, signal: null } }
    }
    if (e.argv[0] === 'tail') {
      // `tail -c +N FILE`: the file from its Nth byte, in pieces, as a transcript read sees it.
      fake.commands.push([...e.argv])
      if (fake.failTranscriptRead) throw new Error('spawn tail ENOENT')
      const text = fake.files.get(e.argv[3]!)
      if (fake.holdTranscriptRead) await fake.holdTranscriptRead
      if (text === undefined) {
        yield { stream: 'stderr', text: `tail: ${e.argv[3]}: No such file or directory` }
        return { value: { code: 1, signal: null } }
      }
      const rest = new TextDecoder().decode(new TextEncoder().encode(text).subarray(Number(e.argv[2]!.slice(1)) - 1))
      for (let index = 0; index < rest.length; index += 7) yield { stream: 'stdout', text: rest.slice(index, index + 7) }
      return { value: { code: 0, signal: null } }
    }
    if (e.argv[2] === 'auth') {
      fake.authCalls.push([...e.argv])
      const reply = fake.authReplies.shift() ?? { status: 'signed_in', account: { account_id: 'user' } }
      try {
        if (e.argv[3] === 'wait' && fake.holdAuth) {
          await Promise.race([fake.holdAuth, new Promise<void>((resolve) => {
            next.signal.addEventListener('abort', () => resolve(), { once: true })
          })])
          if (next.signal.aborted) return { value: { code: null, signal: 'SIGTERM' } }
        }
        yield { stream: 'stdout', text: JSON.stringify(reply) }
        return { value: { code: ['signed_in', 'pending'].includes(reply.status) ? 0 : 1, signal: null } }
      } finally {
        if (e.argv[3] === 'wait') fake.authWaitClosed = true
      }
    }
    const operation = cliArguments(e.argv)?.positionals[1]
    const parsed = cliArguments(e.argv)
    if (operation) fake.cliIntegrations.push({ operation, integration: e.env?.DELTA_CLI_INTEGRATION,
      ...e.env?.DELTA_CLI_COMMAND_FORM ? { commandForm: e.env.DELTA_CLI_COMMAND_FORM } : {} })
    if (operation === 'mount' && parsed?.positionals[0] === 'worktree') {
      fake.commands.push([...e.argv])
      const reference = parsed.positionals[2]!
      const directory = parsed.positionals[3]!
      if (!matchesCommand(e.argv, ['worktree', 'mount', reference, directory], { '--existing-checkout': true }))
        fake.violations.push(`unexpected checkout mount: ${e.argv.join(' ')}`)
      const fault = fake.commandFault?.operation === 'worktree mount' ? fake.commandFault : undefined
      if (fault) {
        yield { stream: 'stdout', text: JSON.stringify(cliFixture('error', faultEnvelope(fault))) + '\n' }
        return { value: { code: fault.exitCode ?? 2, signal: null } }
      }
      const local = fake.server.localWorktrees.get(reference.split('#')[0]!)
      if (local && !samePath(local.directory, directory))
        fake.violations.push(`mounted checkout at a different root: ${e.argv.join(' ')}`)
      if (fake.holdCheckoutMount) {
        await Promise.race([fake.holdCheckoutMount, new Promise<void>((resolve) => {
          next.signal.addEventListener('abort', () => resolve(), { once: true })
        })])
        // Like Delta, ending the command while the mount prepares cancels it before it is ready.
        if (next.signal.aborted) return { value: { code: null, signal: 'SIGTERM' } }
      }
      if (local) local.mounted = true
      const watch = createWatch(e)
      fake.mountStreams.push(watch)
      fake.activeCheckouts.set(directory, watch)
      if (fake.server.mount && samePath(fake.server.mount.directory, directory)) fake.server.checkout = 'attached'
      watch.frame({ operation: 'mounted', reference, directory, ...fake.checkoutMountPatch })
      try { return yield* relayWatch(watch, next.signal) }
      finally {
        if (fake.activeCheckouts.get(directory) === watch) {
          fake.activeCheckouts.delete(directory)
          if (fake.server.mount && samePath(fake.server.mount.directory, directory)) fake.server.checkout = 'inactive'
          // Like Delta, the directory stays synced until the final upload after disconnect ends.
          const release = fake.holdCheckoutRelease
          if (release) {
            fake.releasingCheckouts.add(directory)
            void release.then(() => fake.releasingCheckouts.delete(directory))
          }
        }
      }
    }
    if (operation === 'mount') {
      fake.commands.push([...e.argv])
      const owner = String(parsed?.options['--owner'])
      const joining = parsed?.options['--join'] === true
      fake.mountRequests.push({ owner, folder: true, join: joining })
      if (!matchesCommand(e.argv, ['thread', 'mount', threadLocator(parsed?.positionals[2])],
        { '--owner': ownerOf(owner), ...joining ? { '--join': true } : {} }))
        fake.violations.push(`unexpected mount arguments: ${e.argv.join(' ')}`)
      const hold = await fake.holdRun?.(operation)
      if (hold) await hold
      const fault = fake.commandFault?.operation === operation ? fake.commandFault : undefined
      if (fault) {
        yield { stream: 'stdout', text: JSON.stringify(cliFixture('error', faultEnvelope(fault))) }
        return { value: { code: fault.exitCode ?? 2, signal: null } }
      }
      if (!fake.server.worktrees) {
        yield { stream: 'stdout', text: JSON.stringify(cliFixture('error', { error: { code: 'not_visible', reason: 'thread_gone', message: 'no such thread', retryable: false } })) }
        return { value: { code: 2, signal: null } }
      }
      const mounted = fake.mountReply?.(owner) ?? cliFixture('mount', {
        thread_id: fake.server.thread, owner, directory: `${FOLDERS}/${owner}`,
        worktrees: (fake.server.worktrees ?? [{ reference: 'reference', name: 'delta' }])
          .map((tree, index) => ({ ...tree, directory: `${MOUNTS}/${owner}${index ? `/${tree.name}` : ''}`, state: 'mounted' })),
      })
      const group = {
        directory: mounted.directory,
        mounts: new Map<string, { name: string; directory: string; active: boolean }>(mounted.worktrees.map((tree: any) => [
          tree.reference, { name: tree.name, directory: tree.directory, active: true },
        ])),
      }
      fake.server.groups.set(owner, group)
      const watch = createWatch(e)
      fake.mountStreams.push(watch)
      watch.frame({ ...mounted, ...fake.mountPatch })
      try { return yield* relayWatch(watch, next.signal) }
      finally {
        if (fake.server.groups.get(owner) === group) {
          fake.server.groups.delete(owner)
          fake.unmounts.push({ thread: fake.server.thread!, owner })
        }
      }
    }
    const parent = fake.managedParent
    if (operation === 'status' && parent && cliArguments(e.argv)?.positionals[2] === parent.thread) {
      fake.commands.push([...e.argv])
      if (!matchesCommand(e.argv, ['thread', 'status', parent.thread], { '--source': 'claude-code', '--external-id': fake.session }))
        fake.violations.push(`unexpected parent status: ${e.argv.join(' ')}`)
      yield { stream: 'stdout', text: JSON.stringify({
        ...cliFixture('status'), thread_id: parent.thread, title: parent.title ?? null, visibility: parent.visibility ?? 'private',
        url: parent.registered === false ? null : `https://delta.dev/join/${parent.thread}`, upload: null, producer: null,
        access: { state: parent.registered === false ? 'local_only' : 'granted', is_owner: true },
      }) }
      return { value: { code: 0, signal: null } }
    }
    const statusChild = operation === 'status'
      ? fake.server.subagents.get(String(cliArguments(e.argv)?.options['--external-id'])) : undefined
    if (statusChild) {
      fake.commands.push([...e.argv])
      const agentId = String(cliArguments(e.argv)?.options['--external-id'])
      if (!matchesCommand(e.argv, ['thread', 'status', statusChild.reference], { '--source': 'claude-code', '--external-id': agentId }))
        fake.violations.push(`unexpected child status: ${e.argv.join(' ')}`)
      yield { stream: 'stdout', text: JSON.stringify({
        ...cliFixture('status'), thread_id: statusChild.thread, url: null,
        producer: { source: 'claude-code', external_id: agentId, actor_id: childActor(agentId),
          next_sequence: statusChild.next, turn: statusChild.turn ? { ...statusChild.turn } : null },
      }) }
      return { value: { code: 0, signal: null } }
    }
    if (operation === 'status') {
      fake.commands.push([...e.argv])
      if (!matchesCommand(e.argv, ['thread', operation, threadLocator(cliArguments(e.argv)?.positionals[2])], {
        '--source': 'claude-code', '--external-id': fake.producer ?? fake.session,
      })) fake.violations.push(`forbidden status spawn: ${e.argv.join(' ')}`)
      const read = { closed: false, emittedBytes: 0 }
      fake.statusProcesses.push(read)
      const result = statusReply()
      const ignoreCancellation = fake.ignoreReadCancellation
      const hold = fake.holdStatusFor?.(String(cliArguments(e.argv)?.options['--external-id'])) ?? fake.holdStatus
      try {
        if (hold) {
          if (ignoreCancellation) await hold
          else {
            let wake!: () => void
            const cancelled = new Promise<void>((resolve) => { wake = resolve })
            next.signal.addEventListener('abort', wake, { once: true })
            try { await Promise.race([hold, cancelled]) }
            finally { next.signal.removeEventListener('abort', wake) }
          }
        }
        if (next.signal.aborted) return { value: { code: null, signal: 'SIGTERM' } }
        for (let offset = 0; offset < result.stdout.length; offset += 64 * 1024) {
          const text = result.stdout.slice(offset, offset + 64 * 1024)
          read.emittedBytes += new TextEncoder().encode(text).byteLength
          yield { stream: 'stdout', text }
        }
        return { value: { code: result.code, signal: null } }
      } finally {
        read.closed = true
      }
    }
    const read = fake.server.threads.get(cliArguments(e.argv)?.positionals[2] ?? '')
    if (operation === 'watch' && read && cliArguments(e.argv)?.options['--source'] === undefined) {
      if (!matchesCommand(e.argv, ['thread', 'watch', cliArguments(e.argv)!.positionals[2]], {}))
        fake.violations.push(`unexpected thread read: ${e.argv.join(' ')}`)
      const watch = createWatch(e)
      watch.frame(cliFixture('ready', { thread_id: read.thread, producer: null }))
      for (const item of read.items) watch.frame(cliFixture('item', { item }))
      watch.frame(cliFixture('live'))
      watch.frame(read.runningBy === undefined ? cliFixture('turn', { state: 'idle', turn_id: null, user: null })
        : cliFixture('turn', { state: 'running', turn_id: 'their-turn', user: { user_id: 'user-other', name: read.runningBy } }))
      watch.frame(cliFixture('worktrees', { worktrees: read.worktrees }))
      return yield* relayWatch(watch, next.signal)
    }
    if (operation === 'watch') adoptExisting(cliArguments(e.argv)?.positionals[2], cliArguments(e.argv)?.options['--external-id'])
    const watched = [...fake.server.subagents.entries()]
      .find(([, child]) => child.reference === cliArguments(e.argv)?.positionals[2])
    if (operation === 'watch' && watched) {
      const [agentId, child] = watched
      if (!matchesCommand(e.argv, ['thread', 'watch', child.reference], { '--source': 'claude-code', '--external-id': agentId }))
        fake.violations.push(`unexpected child watch: ${e.argv.join(' ')}`)
      const watch = createWatch(e)
      fake.childWatches.set(agentId, watch)
      watch.frame(cliFixture('ready', { thread_id: child.thread, producer: {
        source: 'claude-code', external_id: agentId, next_sequence: child.next, turn: child.turn ? { ...child.turn } : null,
      } }))
      watch.frame(cliFixture('live'))
      return yield* relayWatch(watch, next.signal)
    }
    const watch = createWatch(e)
    fake.watches.push(watch)
    if (!matchesCommand(e.argv, ['thread', 'watch', threadLocator(cliArguments(e.argv)?.positionals[2])], {
      '--source': 'claude-code', '--external-id': fake.producer ?? fake.session, '--participate': 'Claude Code',
    })) fake.violations.push(`forbidden spawn: ${e.argv.join(' ')}`)
    if (fake.onWatch) fake.onWatch(watch, fake.watches.length - 1)
    else watch.observe()
    return yield* relayWatch(watch, next.signal)
  })

  /**
   * A recorded subagent's commands: creating its child thread, appending to it, and attaching or
   * detaching its own checkout. Anything else about a subagent is a violation.
   */
  function subagentCommand(
    parsed: ReturnType<typeof cliArguments>, argv: string[], operation: string | undefined, stdin: string,
    output: (stdout: string, exitCode?: number, stderr?: string) => { value: ProcessRunResult },
  ) {
    if (!parsed) return
    const children = [...fake.server.subagents.values()]
    const byReference = (reference: unknown) => children.find((child) => child.reference === reference)
    // A session in a managed checkout records in its own subthread of the checkout's thread, which
    // the fake keeps as the session's thread, so joining and recording run as for any joined thread.
    if (operation === 'create' && fake.managedParent && parsed.options['--parent'] === fake.managedParent.thread) {
      if (!matchesCommand(argv, ['thread', 'create'], {
        '--source': 'claude-code', '--external-id': fake.session, '--parent': fake.managedParent.thread,
        '--name': parsed.options['--name'], '--shared-worktrees': true,
      }) || typeof parsed.options['--name'] !== 'string') fake.violations.push(`unexpected subthread create: ${argv.join(' ')}`)
      const fault = fake.commandFault?.operation === 'create' ? fake.commandFault : undefined
      if (fault) return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      const created = fake.subthreadParent === undefined
      fake.subthreadParent = fake.managedParent.thread
      fake.server.thread ??= fake.threadId
      return output(JSON.stringify(cliFixture('childCreate', { thread_id: fake.server.thread, created, reference: fake.threadId })))
    }
    if (operation === 'create' && parsed.options['--parent'] !== undefined) {
      const agentId = String(parsed.options['--external-id'])
      const parent = String(parsed.options['--parent'])
      if (!matchesCommand(argv, ['thread', 'create'], {
        '--source': 'claude-code', '--external-id': agentId, '--parent': parent, '--name': parsed.options['--name'],
      }, ['--shared-worktrees']) || typeof parsed.options['--name'] !== 'string') fake.violations.push(`unexpected child create: ${argv.join(' ')}`)
      if (![fake.server.thread, fake.shareId, urlOf()].includes(parent) && !byReference(parent)) {
        fake.violations.push(`a child created under an unknown parent: ${parent}`)
        return output(JSON.stringify(cliFixture('error', faultEnvelope({ code: 'invalid_reference', message: 'unknown parent' }))), 2)
      }
      const fault = fake.commandFault?.operation === 'create' ? fake.commandFault : undefined
      if (fault) return output(JSON.stringify(cliFixture('error', faultEnvelope(fault))), fault.exitCode ?? 2)
      const existing = fake.server.subagents.get(agentId)
      const child = existing ?? {
        thread: `child-${agentId}`, reference: `${fake.server.thread}#s=${agentId}`, parent,
        name: String(parsed.options['--name']), next: 1, records: new Map(),
        sharedWorktrees: parsed.options['--shared-worktrees'] === true,
      }
      fake.server.subagents.set(agentId, child)
      return output(JSON.stringify(cliFixture('childCreate', { thread_id: child.thread, created: !existing, reference: child.reference })))
    }
    if (operation === 'append') {
      const adopted = adoptExisting(parsed.positionals[2], parsed.options['--external-id'])
      if (adopted) children.push(adopted)
    }
    if (operation === 'append' && byReference(parsed.positionals[2])) {
      const child = byReference(parsed.positionals[2])!
      const agentId = [...fake.server.subagents.entries()].find(([, entry]) => entry === child)![0]
      if (parsed.options['--external-id'] !== agentId || parsed.options['--source'] !== 'claude-code')
        fake.violations.push(`a child appended as another producer: ${argv.join(' ')}`)
      if (fake.childAppendOffline) return output('', 1, 'offline')
      const acks: string[] = []
      for (const line of stdin.split('\n').filter((line) => line.length)) {
        const envelope: Envelope = JSON.parse(line)
        const existing = child.records.get(envelope.sequence)
        if (!existing && envelope.sequence !== child.next) {
          fake.violations.push(`child sequence gap: expected ${child.next}, got ${envelope.sequence}`)
          return output(acks.join('\n'), 2, 'sequence gap')
        }
        const fenced = fake.fenceChildTurns.has(envelope.turnSequence ?? -1) && !existing
        const accepted = existing ?? { line: canonical(envelope), envelope, disposition: fenced ? 'fenced' : 'recorded', version: `child-${++fake.server.version}` }
        child.records.set(envelope.sequence, accepted)
        child.next = Math.max(child.next, envelope.sequence + 1)
        acks.push(JSON.stringify(cliFixture(existing ? 'duplicate' : accepted.disposition, {
          thread_id: child.thread, sequence: envelope.sequence, next_sequence: child.next, duplicate: !!existing,
          version: accepted.version, disposition: existing ? 'duplicate' : accepted.disposition,
          turn_sequence: envelope.turnSequence ?? null,
        })))
      }
      return output(acks.join('\n'))
    }
    if (operation === 'attach' && byReference(parsed.options['--thread'])) {
      const child = byReference(parsed.options['--thread'])!
      child.checkout = { directory: parsed.positionals[2]!, reference: `checkout-of-${child.thread}#t=0` }
      return output(JSON.stringify(cliFixture('attach', { reference: child.checkout.reference, directory: child.checkout.directory })))
    }
  }

  /**
   * A subagent Claude runs for a thread that already exists records on that thread as a producer of
   * its own, from its first watch or append.
   */
  function adoptExisting(reference: string | undefined, agentId: unknown): FakeChild | undefined {
    const existing = fake.server.threads.get(reference ?? '')
    if (!existing || typeof agentId !== 'string' || fake.server.subagents.has(agentId)) return
    if ([...fake.server.subagents.values()].some((child) => child.reference === reference)) return
    const child: FakeChild = {
      thread: existing.thread, reference: reference!, parent: 'existing', name: existing.name,
      next: 1, records: new Map(), sharedWorktrees: false,
    }
    fake.server.subagents.set(agentId, child)
    return child
  }

  function worktreesFrame() {
    return cliFixture('worktrees', { worktrees: fake.server.worktrees!.map(({ reference, name }) => ({ reference, name })) })
  }

  function announceWorktrees() { fake.live()?.frame(worktreesFrame()) }

  function urlOf() {
    const fixture = cliFixture('share')
    return fixture.url.replace(fixture.share_id, fake.shareId)
  }

  /** The session owns its mounts; a Desktop hand-off mounts under an owner of its own. */
  /** A hand-off's owner, a thread run's (the session's, suffixed per thread), or the session itself. */
  function ownerOf(owner: string) {
    return owner.startsWith('desktop-') || owner.startsWith(`${fake.session}-`) ? owner : fake.session
  }

  function threadLocator(value: string | undefined) {
    return [fake.server.thread, fake.shareId, urlOf()].includes(value!) || fake.server.threads.has(value!) ? value : fake.server.thread
  }

  function statusReply() {
    const fault = fake.commandFault?.operation === 'status' ? fake.commandFault : undefined
    if (fault)
      return { code: fault.exitCode ?? 2, stdout: JSON.stringify(cliFixture('error', faultEnvelope(fault))) }
    if (!fake.server.thread)
      return { code: 2, stdout: JSON.stringify(cliFixture('error',
        { error: { code: 'app_unavailable', reason: 'app_unavailable', message: 'cannot verify access', retryable: true } })) }
    return { code: 0, stdout: JSON.stringify({ operation: 'status', ...fake.state(), ...fake.statusPatch }) }
  }

  function createWatch(e: { argv: readonly string[] }) {
    const queue: ({ kind: 'text'; stream: 'stdout' | 'stderr'; text: string } | { kind: 'exit'; result: { code: number | null; signal: string | null } })[] = []
    let wake: (() => void) | undefined
    const watch = {
      argv: [...e.argv],
      ready: false,
      closed: false,
      write(text: string, stream: 'stdout' | 'stderr' = 'stdout') { queue.push({ kind: 'text', stream, text }); wake?.() },
      frame(value: unknown) { watch.write(JSON.stringify(value) + '\n') },
      exit(code: number | null = 1) { queue.push({ kind: 'exit', result: { code, signal: null } }); wake?.() },
      observe(): boolean {
        const thread = fake.server.thread
        if (!thread) return false
        watch.ready = true
        watch.frame(cliFixture('ready', { thread_id: thread, producer: fake.state().producer, ...fake.readyPatch }))
        for (const item of fake.server.items.values()) watch.frame(cliFixture('item', { item }))
        for (const comment of fake.server.comments.values()) watch.frame(cliFixture('comment', { comment }))
        const hold = fake.holdLive
        const live = () => {
          watch.frame(cliFixture('live'))
          if (fake.server.worktrees) watch.frame(worktreesFrame())
          const children = () => watch.frame({ type: 'children', children: fake.server.children })
          if (fake.holdChildren) void fake.holdChildren.then(children)
          else children()
        }
        if (hold) void hold.then(live)
        else live()
        return true
      },
      async take(signal: AbortSignal) {
        while (!queue.length) {
          if (signal.aborted) return { kind: 'exit' as const, result: { code: null, signal: 'SIGTERM' } }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          wake = undefined
        }
        return queue.shift()!
      },
    }
    return watch
  }

  function deliver(
    lines: string[],
    output: (stdout: string, exitCode?: number, stderr?: string) => { value: ProcessRunResult },
  ) {
    const fault = fake.refusedChanges
      ? { accept: 0, exitCode: 2, stdout: () => JSON.stringify(cliFixture('error', faultEnvelope({
        code: 'reload_required', message: "the server rejected this thread's local changes", retryable: false }))) }
      : fake.appendOffline ? { accept: 0, exitCode: 1, stderr: 'offline' } : fake.appendFaults.shift()
    const thread = fake.server.thread
    if (!thread) return output(JSON.stringify(cliFixture('error', { error: { code: 'not_shared', reason: 'not_shared', message: 'not shared', retryable: false } })), 2)
    const acks: Record<string, any>[] = []
    let failure: string | undefined
    for (const [index, line] of lines.entries()) {
      if (fault?.accept !== undefined && index >= fault.accept) break
      let envelope: Envelope
      try { envelope = JSON.parse(line) } catch { failure = 'malformed JSONL'; break }
      const existing = fake.server.records.get(envelope.sequence)
      let ack: Record<string, any>
      if (existing) {
        if (existing.line !== canonical(envelope)) {
          fake.violations.push(`sequence ${envelope.sequence} reused with different content`)
          failure = 'sequence conflict'
          break
        }
        ack = acknowledgment(envelope, existing, true)
      } else if (envelope.sequence !== fake.server.next) {
        fake.violations.push(`sequence gap: expected ${fake.server.next}, got ${envelope.sequence}`)
        failure = 'sequence gap'
        break
      } else {
        const accepted: Accepted = { line: canonical(envelope), envelope, disposition: fault?.disposition ?? 'recorded', version: `server-${++fake.server.version}` }
        fake.server.records.set(envelope.sequence, accepted)
        fake.server.next = envelope.sequence + 1
        ack = acknowledgment(envelope, accepted, false)
      }
      acks.push(ack)
    }
    for (const frame of fault?.frames ?? []) fake.live()?.frame(frame)
    if (fault?.throwAfterAccept) throw new Error('connection lost after durable acceptance')
    // Acknowledgments carry the cumulative frontier, which may have advanced on replay.
    const stdout = acks.map((ack) => {
      const cumulative = { ...ack, next_sequence: fake.server.next }
      return JSON.stringify(fault?.ack ? fault.ack(cumulative) : cumulative)
    }).join('\n')
    const exitCode = fault?.exitCode ?? (failure ? 2 : 0)
    return output(fault?.stdout ? fault.stdout(stdout) : stdout, exitCode, fault?.stderr ?? failure ?? '')
  }

  function acknowledgment(envelope: Envelope, accepted: Accepted, duplicate: boolean) {
    return cliFixture(duplicate ? 'duplicate' : accepted.disposition, {
      thread_id: fake.server.thread, sequence: envelope.sequence,
      next_sequence: fake.server.next, duplicate, version: accepted.version,
      disposition: duplicate ? 'duplicate' : accepted.disposition, turn_sequence: envelope.turnSequence ?? null,
    })
  }

  return fake
}

/** Relay a watch's queued output until it exits, marking it closed however the stream ends. */
async function* relayWatch(watch: Watch, signal: AbortSignal) {
  try {
    while (true) {
      const item = await watch.take(signal)
      if (item.kind === 'exit') return { value: item.result }
      yield { stream: item.stream, text: item.text }
    }
  } finally {
    watch.closed = true
  }
}

/** Only the fixture's CLI vocabulary; option placement is not part of its contract. */
function cliArguments(argv: readonly string[]) {
  if (argv[0] !== '/selected/delta') return undefined
  const positionals: string[] = []
  const options: Record<string, string | boolean> = {}
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]!
    // As clap reads it, everything after `--` is a positional, even text that starts with dashes.
    if (argument === '--') { positionals.push(...argv.slice(index + 1)); break }
    if (!argument.startsWith('--')) { positionals.push(argument); continue }
    if (Object.hasOwn(options, argument)) return undefined
    if (argument === '--json' || argument === '--force' || argument === '--join' || argument === '--existing-checkout' || argument === '--shared-worktrees') { options[argument] = true; continue }
    if (!['--source', '--external-id', '--thread', '--visibility', '--owner', '--owner-pid', '--organization', '--acknowledge', '--participate', '--producer-name', '--parent', '--name', '--tool-call-id', '--started-at', '--ended-at'].includes(argument)) return undefined
    const value = argv[++index]
    if (value === undefined || value.startsWith('--')) return undefined
    options[argument] = value
  }
  return { positionals, options }
}

function matchesCommand(
  argv: readonly string[], positionals: readonly (string | undefined)[],
  options: Record<string, string | boolean | undefined>, optional: readonly string[] = [],
): boolean {
  const parsed = cliArguments(argv)
  if (!parsed) return false
  if (parsed.positionals.length !== positionals.length) return false
  if (!parsed.positionals.every((value, index) => value === positionals[index])) return false
  if (parsed.options['--json'] !== true) return false
  const allowed = new Set([...Object.keys(options), ...optional, '--json'])
  if (!Object.keys(parsed.options).every((name) => allowed.has(name))) return false
  return Object.entries(options).every(([name, value]) => parsed.options[name] === value)
}

function canonical(envelope: Envelope): string {
  return JSON.stringify(envelope)
}

/**
 * A recording failure envelope in the CLI's published shape: a stable `code`, the specific `reason`
 * behind it, and whether the same request may succeed later. Retryability defaults to the published
 * class of a pinned code; a test sets it explicitly for a code whose cause varies.
 */
function faultEnvelope(fault: { code?: string; reason?: string; message: string; retryable?: boolean }): { error: Record<string, unknown> } {
  const code = fault.code ?? 'app_unavailable'
  const retryable = fault.retryable ?? (cliErrorCodes as Record<string, { retryable?: boolean }>)[code]?.retryable
  return { error: { code, reason: fault.reason ?? code, message: fault.message, ...retryable !== undefined ? { retryable } : {} } }
}
