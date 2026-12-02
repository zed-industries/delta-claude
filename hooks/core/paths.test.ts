import { expect, test } from 'claude-code/testing'
import { isAbsolutePath, isWithin, lexicalPath, samePath } from './paths'

test('absolute paths require a Unix root, Windows drive root, or UNC share', () => {
  for (const path of ['/', '/work/my repo', 'C:/work/repo', String.raw`C:\repo`, String.raw`\\server\share`,
    String.raw`\\?\C:\repo`, String.raw`\\?\UNC\server\share\repo`])
    expect(isAbsolutePath(path)).toBe(true)
  for (const path of [null, 42, '', 'repo', 'C:repo', String.raw`\repo`, String.raw`\\server`, '/repo\0suffix'])
    expect(isAbsolutePath(path)).toBe(false)
})

test('a path is within a directory it equals or lies under, never one its name merely starts with', () => {
  expect(isWithin('/repo', '/repo')).toBe(true)
  expect(isWithin('/repo/.delta/worktrees/a/repo', '/repo')).toBe(true)
  expect(isWithin('/repo/.delta', '/repo/')).toBe(true)
  expect(isWithin('/repository', '/repo')).toBe(false)
  expect(isWithin('/repo', '/repo/sub')).toBe(false)
  // Windows paths compare by separators only.
  expect(isWithin('C:\\work\\repo\\.delta\\worktrees\\a', 'C:/work/repo')).toBe(true)
})

test("Windows paths compare without the \\\\?\\ prefix Delta's canonical paths carry and Claude drops", () => {
  expect(samePath(String.raw`\\?\C:\Users\a\thread-mounts\x`, String.raw`C:\Users\a\thread-mounts\x`)).toBe(true)
  expect(samePath(String.raw`\\?\UNC\server\share\x`, String.raw`\\server\share\x`)).toBe(true)
  expect(isWithin(String.raw`C:\Users\a\x\src`, String.raw`\\?\C:\Users\a\x`)).toBe(true)
  expect(samePath(String.raw`\\?\C:\a`, String.raw`C:\b`)).toBe(false)
})

test('a lexical path resolves . and .. segments within its root, keeping the root as written', () => {
  expect(lexicalPath('/work/backend/../frontend')).toBe('/work/frontend')
  expect(lexicalPath('/work/./backend//src/')).toBe('/work/backend/src')
  expect(lexicalPath('/work/..')).toBe('/')
  expect(lexicalPath('/..')).toBe('/')
  expect(lexicalPath(String.raw`C:\work\backend/../frontend`)).toBe(String.raw`C:\work\frontend`)
  expect(lexicalPath('C:/work/../..')).toBe('C:/')
  expect(lexicalPath(String.raw`\\server\share\work\..\..`)).toBe('\\\\server\\share\\')
  expect(lexicalPath(String.raw`\\?\C:\work\..\repo`)).toBe(String.raw`\\?\C:\repo`)
  expect(lexicalPath(String.raw`\\?\UNC\server\share\a\..`)).toBe('\\\\?\\UNC\\server\\share\\')
})
