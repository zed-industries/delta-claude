/**
 * Which Claude process records each session. Claude Code lets two processes run one session, and two
 * writers of one binding would reuse its sequences, so a process claims a session in the plugin store
 * before it uses that session's binding, and a process that finds a live claim ahead of its own
 * records nothing.
 *
 * A claim only protects once the other processes can see it. A process that can't write its claim,
 * or can't tell whose claims are ahead of it, records nothing either until it can: Claude works
 * meanwhile, and what was said is added to the thread afterwards.
 */
import type { Host } from './host'
import { isJsonObject } from './json'
import { errorText } from './text'

/** A Claude process: its ID, and when it started, which tells it from a later process given the same ID. */
export type Owner = { pid: number; started: string }

const CLAIM_PREFIX = 'owner:'
/** A store write refused because another process holds the store's lock, as Windows does under contention. */
const STORE_BUSY = /Lock file is already being held/
const STORE_BUSY_DELAYS_MS = [20, 50, 100, 200, 400]

/** A claim on a session, as the store holds it. */
type Claim = Owner & {
  /** Held only while its process removes or moves the session's saved state, which it does not run. */
  upkeep?: true
}

/**
 * What claiming a session came to: this process records it, the live process that does, or
 * `unverified` while no other process could see this one's claim or it could not see theirs.
 */
type Verdict = 'held' | 'unverified' | Owner

/** This process, once it could be read. Absent when the host can't tell, and then no claim is verified. */
let identity: Promise<Owner | undefined> | undefined
/** What claiming each session came to here. A held claim stays held while this process lives. */
const verdicts = new Map<string, Verdict>()
const claiming = new Map<string, Promise<boolean>>()

function claimPrefix(session: string): string { return `${CLAIM_PREFIX}${session}:` }

/** `owner`'s claim on `session`. A key names its process, so a claim written again keeps its place. */
export function claimKey(session: string, owner: Owner): string {
  return `${claimPrefix(session)}${owner.pid}:${owner.started.replace(/[^0-9A-Za-z]+/g, '-')}`
}

function sameOwner(left: Owner, right: Owner): boolean {
  return left.pid === right.pid && left.started === right.started
}

/** The processes among `lines`, each `<pid> <start time>` as `ps` and PowerShell print them here. */
export function parseOwners(lines: string): Owner[] {
  return lines.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S(?:.*\S)?)\s*$/.exec(line)
    return match ? [{ pid: Number(match[1]), started: match[2]! }] : []
  })
}

function storedClaim(value: unknown): Claim | undefined {
  if (!isJsonObject(value) || typeof value.pid !== 'number' || typeof value.started !== 'string') return
  return { pid: value.pid, started: value.started, ...value.upkeep === true ? { upkeep: true } : {} }
}

async function isWindows(host: Host): Promise<boolean> {
  return await host.env.os() === 'Windows_NT'
}

/**
 * A command the plugin runs has the Claude process as its parent, so the command reads its parent.
 * `ps` prints a start time in the caller's locale and time zone, so both are fixed: two processes
 * that differ in either would otherwise read one process's start differently.
 */
async function readIdentity(host: Host): Promise<Owner | undefined> {
  try {
    const { stdout } = await isWindows(host)
      ? await host.process.run(['powershell', '-NoProfile', '-NonInteractive', '-Command',
        '$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId; ' +
        '"$parent $((Get-Process -Id $parent).StartTime.ToFileTimeUtc())"'])
      : await host.process.run(['sh', '-c', 'LC_ALL=C TZ=UTC ps -o pid=,lstart= -p "$PPID"'])
    const [owner] = parseOwners(stdout)
    if (!owner) throw new Error(`unexpected output ${JSON.stringify(stdout.slice(0, 200))}`)
    return owner
  } catch (error) {
    await logClaimFailure(host, 'identify this Claude process, so it records no session', error)
  }
}

async function processIdentity(host: Host): Promise<Owner | undefined> {
  identity ??= readIdentity(host)
  const owner = await identity
  // A failure is not kept: the command that reads the process may only have failed once.
  if (!owner) identity = undefined
  return owner
}

/**
 * The `owners` whose process is still running, found with one command however many there are. This
 * process is asked about too: a listing without it is broken, and must not pass for every other
 * process having gone.
 */
async function liveOwners(host: Host, owners: readonly Owner[]): Promise<Owner[]> {
  if (!owners.length) return []
  const self = await processIdentity(host)
  const pids = [...new Set([...owners, ...self ? [self] : []].map((owner) => owner.pid))]
  // Either command exits nonzero when some process is gone, and still prints the ones that run.
  const { stdout } = await isWindows(host)
    ? await host.process.run(['powershell', '-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ` +
      'ForEach-Object { "$($_.Id) $($_.StartTime.ToFileTimeUtc())" }'])
    : await host.process.run(['sh', '-c', 'LC_ALL=C TZ=UTC ps -o pid=,lstart= -p "$1"', 'sh', pids.join(',')])
  const running = parseOwners(stdout)
  if (self && !running.some((process) => sameOwner(process, self)))
    throw new Error(`the process listing left out this process: ${JSON.stringify(stdout.slice(0, 200))}`)
  return owners.filter((owner) => running.some((process) => sameOwner(process, owner)))
}

async function setClaim(host: Host, storeKey: string, owner: Claim) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await host.store.set(storeKey, owner)
    } catch (error) {
      const delay = STORE_BUSY_DELAYS_MS[attempt]
      if (delay === undefined || !STORE_BUSY.test(errorText(error))) throw error
      await host.clock.sleep(delay)
    }
  }
}

/**
 * Claim `session` for this process. The store applies every process's writes one at a time and lists
 * keys in the order they were first written, so among processes that claim at once, each sees every
 * claim written before its own, and the first one written wins: its process finds no live claim
 * ahead of it, and every other process does.
 */
async function claim(host: Host, session: string): Promise<Verdict> {
  const self = await processIdentity(host)
  if (!self) return 'unverified'
  const own = claimKey(session, self)

  let written = true
  try {
    await setClaim(host, own, self)
  } catch (error) {
    // A store too full to take the claim still shows whether another process holds one.
    written = false
    await logClaimFailure(host, `write its claim on session ${session}`, error)
  }

  try {
    const claims = (await host.store.keys()).filter((storeKey) => storeKey.startsWith(claimPrefix(session)))
    const ahead: { storeKey: string; claim?: Claim }[] = []
    for (const storeKey of written ? claims.slice(0, claims.indexOf(own)) : claims) {
      if (storeKey === own) continue
      ahead.push({ storeKey, claim: storedClaim(await host.store.get(storeKey)) })
    }

    const live = await liveOwners(host, ahead.flatMap((entry) => entry.claim ?? []))
    let first: Claim | undefined

    for (const { storeKey, claim } of ahead) {
      if (claim && live.some((process) => sameOwner(process, claim))) {
        first ??= claim
      } else {
        // Its process is gone, or no version of the plugin could have written it. One left behind
        // holds nobody off: it is not counted, and the next look removes it.
        await deleteClaim(host, storeKey, session)
      }
    }

    if (!first) return written ? 'held' : 'unverified'
    // Upkeep ends in a moment, so the session is asked for again rather than given up.
    if (first.upkeep) return 'unverified'

    // A losing claim left behind is behind the winner's, and goes when this process does.
    if (written) await deleteClaim(host, own, session)
    return { pid: first.pid, started: first.started }
  } catch (error) {
    await logClaimFailure(host, `check who records session ${session}`, error)
    return 'unverified'
  }
}

async function deleteClaim(host: Host, storeKey: string, session: string) {
  try {
    await host.store.delete(storeKey)
  } catch (error) {
    await logClaimFailure(host, `remove a claim on session ${session} that no longer counts`, error)
  }
}

async function logClaimFailure(host: Host, step: string, error: unknown) {
  try {
    await host.ui.log(`Delta could not ${step}: ${errorText(error)}`, { to: 'debug' })
  } catch {
    // The debug log is best effort.
  }
}

/**
 * Whether this process may use `session`'s binding, claiming the session the first time it is asked.
 * A session found claimed elsewhere stays so until {@link retryClaim}.
 */
export async function holdsClaim(host: Host, session: string): Promise<boolean> {
  const verdict = verdicts.get(session)
  if (verdict) return verdict === 'held'
  let running = claiming.get(session)
  if (!running) {
    running = claim(host, session).then((verdict) => {
      verdicts.set(session, verdict)
      return verdict === 'held'
    }).finally(() => { claiming.delete(session) })
    claiming.set(session, running)
  }
  return running
}

/** Whether this process has claimed `session`. Unlike {@link holdsClaim}, asking claims nothing. */
export function claimHeld(session: string): boolean {
  return verdicts.get(session) === 'held'
}

/** Whether any process's claim on `session` is among `storeKeys`. */
export function claimedAmong(storeKeys: readonly string[], session: string): boolean {
  return storeKeys.some((storeKey) => storeKey.startsWith(claimPrefix(session)))
}

/** The other live Claude process `session` was found recorded by, if it was. */
export function recorderElsewhere(session: string): Owner | undefined {
  const verdict = verdicts.get(session)
  return typeof verdict === 'object' ? verdict : undefined
}

/** Whether this process asked for `session` and could not confirm that it alone records it. */
export function claimUnverified(session: string): boolean {
  return verdicts.get(session) === 'unverified'
}

/** Whether this process asked for `session` and does not record it, for either reason. */
export function claimRefused(session: string): boolean {
  const verdict = verdicts.get(session)
  return verdict !== undefined && verdict !== 'held'
}

/** Where a session `recorder` records is open, as the band's hint and the end of a refusal say it. */
export function recorderPlace(recorder: Owner): string {
  return `open in another Claude process (PID ${recorder.pid})`
}

/** What a person reads where a session `recorder` records would have been recorded or shared here. */
export function recordedElsewhereNotice(recorder: Owner): string {
  return `Not syncing: this session is ${recorderPlace(recorder)}`
}

/** What a person reads where a session whose claim is unverified would have been recorded or shared. */
export const CLAIM_UNVERIFIED_NOTICE =
  "Not syncing yet: Delta couldn't confirm that no other Claude process records this session. It checks again on its own."

/** Ask again for a session this process does not record: its other process may have ended since. */
export function retryClaim(session: string) {
  if (claimRefused(session)) verdicts.delete(session)
}

/** Give up `session` when it ends here, so another process can record it. */
export async function releaseClaim(host: Host, session: string) {
  const verdict = verdicts.get(session)
  verdicts.delete(session)
  // An unverified claim may have been written.
  if (verdict !== 'held' && verdict !== 'unverified') return
  const self = await processIdentity(host)
  if (self) await host.store.delete(claimKey(session, self))
}

function upkeepKey(session: string, owner: Owner): string {
  return `${claimKey(session, owner)}:upkeep`
}

/**
 * Claim `session`, which this process does not run, while it removes or moves the session's saved
 * state. `taken` when another process has claimed it, and `unwritten` when the store did not take the
 * claim, so that no process that opens the session meanwhile would know to wait.
 */
export async function claimForUpkeep(host: Host, session: string): Promise<'held' | 'taken' | 'unwritten'> {
  const self = await processIdentity(host)
  if (!self) return 'unwritten'
  const own = upkeepKey(session, self)

  try {
    await setClaim(host, own, { ...self, upkeep: true } satisfies Claim)
  } catch (error) {
    await logClaimFailure(host, `write its claim on the saved state of session ${session}`, error)
    return claimedAmong(await host.store.keys(), session) ? 'taken' : 'unwritten'
  }

  try {
    // Unlike a recording's claim, one written after this one counts too: its process may have the session open.
    const others: Claim[] = []

    for (const storeKey of await host.store.keys()) {
      if (!storeKey.startsWith(claimPrefix(session)) || storeKey === own) continue

      const other = storedClaim(await host.store.get(storeKey))
      if (other) others.push(other)
    }

    const live = await liveOwners(host, others)
    if (!live.length) return 'held'
  } catch (error) {
    await logClaimFailure(host, `check who uses session ${session}`, error)
  }

  await releaseUpkeepClaim(host, session)
  return 'taken'
}

export async function releaseUpkeepClaim(host: Host, session: string) {
  const self = await processIdentity(host)
  if (!self) return

  try {
    await host.store.delete(upkeepKey(session, self))
  } catch (error) {
    // It is removed once this process is gone.
    await logClaimFailure(host, `remove its claim on the saved state of session ${session}`, error)
  }
}

/** Remove every session's claims whose process is gone, which a process that crashed leaves behind. */
export async function pruneClaims(host: Host, storeKeys: readonly string[]) {
  const claims: { storeKey: string; owner?: Owner }[] = []
  for (const storeKey of storeKeys) {
    if (storeKey.startsWith(CLAIM_PREFIX)) claims.push({ storeKey, owner: storedClaim(await host.store.get(storeKey)) })
  }
  const live = await liveOwners(host, claims.flatMap((entry) => entry.owner ?? []))
  for (const { storeKey, owner } of claims) {
    if (!owner || !live.some((process) => sameOwner(process, owner))) await host.store.delete(storeKey)
  }
}
