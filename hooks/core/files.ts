/**
 * Replacing and removing files, on every supported version of Claude Code.
 *
 * Claude Code 2.1.333 added `$.fs.rename` and `$.fs.remove`. On an earlier version a call of either
 * throws, and the same work goes through a command instead. Both ways leave the same files, so
 * processes of both kinds can share a folder. Once the minimum version is 2.1.333, the commands go.
 */
import type { Host } from './host'

/** Whether the engine has `$.fs.rename` and `$.fs.remove`, which came together; unknown until one is called. */
let engineHasCalls: boolean | undefined

/** Run a call of `$.fs.rename` or `$.fs.remove`, and report whether the engine has it. */
async function engineRan(call: () => Promise<void>): Promise<boolean> {
  if (engineHasCalls === false) return false
  try {
    await call()
  } catch (error) {
    if (!isMissingCall(error)) throw error
    engineHasCalls = false
    return false
  }
  engineHasCalls = true
  return true
}

function isMissingCall(error: unknown): boolean {
  return error instanceof TypeError && error.message.includes('is not a function')
}

/**
 * Make `text` the whole content of the file at `path`, in one step: a reader, or a process killed
 * meanwhile, finds what the file held before or `text`, never part of each.
 *
 * Only one process may replace a file at a time: the text is written beside the file as
 * `<path>.tmp` first, which two would share.
 */
export async function replaceFile(host: Host, path: string, text: string): Promise<void> {
  const written = `${path}.tmp`
  await host.fs.write(written, text)
  if (await engineRan(() => host.fs.rename(written, path))) return

  await run(host, 'file move', await onWindows(host)
    // `Move` refuses a file that is there, and `Replace` one that is not. Windows PowerShell hands a
    // JSON array over as one value, so the paths are taken from it by index.
    ? powershell('$paths = ConvertFrom-Json ([Console]::In.ReadToEnd()); $from = $paths[0]; $to = $paths[1]; ' +
        'if ([IO.File]::Exists($to)) { [IO.File]::Replace($from, $to, [NullString]::Value) } else { [IO.File]::Move($from, $to) }',
        [written, path])
    : { argv: ['mv', '-f', '--', written, path] })
}

/** Remove the files at `paths`. One that is not there is not an error. */
export async function removeFiles(host: Host, paths: readonly string[]): Promise<void> {
  for (const [index, path] of paths.entries()) {
    if (await engineRan(() => removeIfPresent(host, path))) continue

    const rest = paths.slice(index)
    // Keep command lines bounded, including Windows' smaller process argument limit.
    for (let offset = 0; offset < rest.length; offset += 64) {
      const files = rest.slice(offset, offset + 64)
      await run(host, 'file removal', await onWindows(host)
        ? powershell('$paths = ConvertFrom-Json ([Console]::In.ReadToEnd()); foreach ($path in $paths) { [IO.File]::Delete($path) }', files)
        : { argv: ['rm', '-f', '--', ...files] })
    }
    return
  }
}

/**
 * Remove the folders at `paths` and everything in them. One that is not there is not an error, and
 * a link in one is removed, not followed.
 */
export async function removeFolders(host: Host, paths: readonly string[]): Promise<void> {
  const present: string[] = []
  for (const path of paths) {
    if (await host.fs.exists(path)) present.push(path)
  }

  for (const [index, path] of present.entries()) {
    if (await engineRan(() => removeTree(host, path))) continue

    const rest = present.slice(index)
    await run(host, 'folder removal', await onWindows(host)
      ? powershell('$paths = ConvertFrom-Json ([Console]::In.ReadToEnd()); ' +
          'foreach ($path in $paths) { if ([IO.Directory]::Exists($path)) { [IO.Directory]::Delete($path, $true) } }', rest)
      : { argv: ['rm', '-rf', '--', ...rest] })
    return
  }
}

async function removeIfPresent(host: Host, path: string) {
  try {
    await host.fs.remove(path)
  } catch (error) {
    if (isMissingCall(error) || await host.fs.exists(path)) throw error
  }
}

/** `$.fs.remove` takes one file or one empty folder, so a folder's contents go first. */
async function removeTree(host: Host, folder: string) {
  for (const entry of await host.fs.list(folder)) {
    const path = `${folder}/${entry.name}`
    if (entry.kind === 'dir') {
      await removeTree(host, path)
    } else {
      await host.fs.remove(path)
    }
  }
  await host.fs.remove(folder)
}

type Command = { argv: string[]; stdin?: string }

/** A PowerShell script that reads `input` as JSON from its standard input, so no path is ever part of a command line. */
function powershell(script: string, input: unknown): Command {
  return {
    argv: ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `[Console]::InputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = "Stop"; ${script}`],
    stdin: JSON.stringify(input),
  }
}

/** The platform, asked of the engine once: before Claude Code 2.1.333 every save needs it. */
let windows: Promise<boolean> | undefined

function onWindows(host: Host): Promise<boolean> {
  windows ??= host.env.os().then((os) => os === 'Windows_NT')
  return windows
}

async function run(host: Host, step: string, command: Command) {
  const result = await host.process.run(command.argv, { stdin: command.stdin, timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `${step} exited ${result.exitCode}`)
}
