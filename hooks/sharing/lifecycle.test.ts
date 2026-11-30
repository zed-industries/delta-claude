import { expect, test } from 'claude-code/testing'
import {
  activeBackgroundAgents, hasInteractiveSurface, joinPreflight, missingJoinCommands, promptGate, separateGitDirectory,
  releasesMounts, sessionDirectories, worktreeChanges,
} from './lifecycle'
import { cliFixture } from '../testing/cli-fixtures'
import type { MountedThread, ThreadMount, ThreadState } from '../cli/thread-commands'

test("only a checkout with a Git directory of its own, as Delta's are, could be one Delta made", () => {
  for (const text of [
    'gitdir: /repo/.delta/clones/abc/repo.git\n', String.raw`gitdir: C:\repo\.delta\clones\abc\repo.git`,
    'gitdir: /Users/a/Library/Application Support/Delta/worktrees/abc/repo.git',
  ]) expect(separateGitDirectory(text)).toBeDefined()
  for (const text of [
    'gitdir: /repo/.git/worktrees/feature\n', 'gitdir: ../.git/modules/vendor', String.raw`gitdir: C:\repo\.git\worktrees\x`,
    '', 'not a git file',
  ]) expect(separateGitDirectory(text)).toBeUndefined()
})

test('only exit reasons release session mounts', () => {
  for (const reason of ['prompt_input_exit', 'logout', 'other']) expect(releasesMounts(reason)).toBe(true)
  for (const reason of ['clear', 'resume']) expect(releasesMounts(reason)).toBe(false)
})

test('terminal and desktop are interactive, while headless hosts are not', () => {
  expect(hasInteractiveSurface(['terminal'])).toBe(true)
  expect(hasInteractiveSurface(['desktop'])).toBe(true)
  expect(hasInteractiveSurface([])).toBe(false)
  expect(hasInteractiveSurface(['sdk', 'print'])).toBe(false)
})

test('join checks every required built-in, not commands with matching plugin names', () => {
  for (const missing of ['clear', 'cd']) {
    const commands = ['clear', 'cd'].map((name) => ({ name, source: name === missing ? 'plugin' : 'builtin' }))
    expect(missingJoinCommands(['clear', 'cd'], commands)).toEqual([missing])
  }
  expect(missingJoinCommands(['cd'], [{ name: 'cd', source: 'builtin' }])).toEqual([])
})

test('only completed, failed, or killed background agents permit joining', () => {
  for (const status of ['completed', 'failed', 'killed']) expect(activeBackgroundAgents([{ status }])).toBe(false)
  for (const status of ['running', 'pending']) expect(activeBackgroundAgents([{ status }])).toBe(true)
  expect(activeBackgroundAgents([])).toBe(false)
})

test('join preflight refuses empty worktrees and unauthenticated access before clearing', () => {
  const status = cliFixture('status') as ThreadState
  expect(joinPreflight(status)).toBe('empty')
  expect(joinPreflight({ ...status, access: { state: 'local_only', is_owner: null } })).toBe('access')
})

test('pending share and join operations hold prompts until the operation ends', () => {
  expect(promptGate({ joining: true })).toBe('joining')
  expect(promptGate({ sharing: true })).toBe('sharing')
  expect(promptGate({})).toBeUndefined()
})

test('a joined session works in its first checkout and adds the rest, and in Desktop stays where it started', () => {
  const mounted = (...names: string[]) => ({ ...cliFixture('mount'), directory: '/folder',
    worktrees: names.map((name) => ({ reference: name, name, directory: `/checkout/${name}`, state: 'mounted' })) }) as MountedThread
  expect(sessionDirectories(mounted('delta', 'zed', 'web')))
    .toEqual(directories('/checkout/delta', '/checkout/zed', '/checkout/web'))
  expect(sessionDirectories(mounted())).toEqual(directories('/folder'))
  expect(sessionDirectories(mounted('delta', 'zed'), '/folder')).toEqual(directories('/folder'))
  expect(sessionDirectories(mounted('delta', 'zed'), '/checkout/zed')).toEqual(directories('/checkout/zed', '/checkout/delta'))
  // A Desktop session whose own worktree is gone falls back to the thread folder.
  expect(sessionDirectories(mounted('zed'), '/checkout/delta')).toEqual(directories('/folder'))
})

test('worktree changes add new checkouts in place and move only when the first worktree changes', () => {
  const tree = (name: string) => ({ reference: name, name, directory: `/checkout/${name}`, state: 'mounted' }) as ThreadMount
  const [delta, zed, web] = [tree('delta'), tree('zed'), tree('web')]
  for (const [previous, directory, next, desktopRoot, added, removed, update] of [
    [[delta], '/checkout/delta', [delta, zed], undefined, ['zed'], [], directories('/checkout/delta', '/checkout/zed')],
    [[delta, zed], '/checkout/delta', [delta, zed, web], undefined, ['web'], [], directories('/checkout/delta', '/checkout/web')],
    [[delta, zed, web], '/checkout/delta', [delta, web], undefined, [], ['zed'], undefined],
    // The session leaves a removed first worktree and adds every remaining other again.
    [[delta, zed, web], '/checkout/delta', [zed, web], undefined, [], ['delta'], directories('/checkout/zed', '/checkout/web')],
    [[delta], '/checkout/delta', [], undefined, [], ['delta'], directories('/folder')],
    // A session that joined in the thread folder moves to its first checkout at the next change.
    [[delta], '/folder', [delta, zed], undefined, ['zed'], [], directories('/checkout/delta', '/checkout/zed')],
    // Desktop stays in the thread folder, and in a checkout only adds the new worktree.
    [[delta], '/folder', [delta, zed], '/folder', ['zed'], [], undefined],
    [[delta], '/checkout/delta', [delta, zed], '/checkout/delta', ['zed'], [], directories('/checkout/delta', '/checkout/zed')],
  ] as const) {
    const result = worktreeChanges(previous, directory,
      { ...cliFixture('mount'), directory: '/folder', worktrees: [...next] } as MountedThread, desktopRoot)
    expect(result.added.map((tree) => tree.name)).toEqual([...added])
    expect(result.removed.map((tree) => tree.name)).toEqual([...removed])
    expect(result.update).toEqual(update)
  }
  const mount = { ...delta, directory: String.raw`\\?\C:\checkout\delta` }
  expect(worktreeChanges([mount], 'C:/checkout/delta',
    { ...cliFixture('mount'), directory: 'C:/folder', worktrees: [mount] } as MountedThread))
    .toEqual({ added: [], removed: [] })
  expect(worktreeChanges([delta], delta.directory,
    { ...cliFixture('mount'), directory: '/folder', worktrees: [delta, zed, web] } as MountedThread,
    undefined, (tree) => tree.reference === zed.reference))
    .toEqual({ added: [zed, web], removed: [], update: directories(delta.directory, web.directory) })
})

function directories(workingDirectory: string, ...additionalDirectories: string[]) {
  return { workingDirectory, additionalDirectories }
}
