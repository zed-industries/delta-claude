import { expect, test } from 'claude-code/testing'
import type { Host } from '../core/host'
import { memoryHost as memoryFiles } from '../testing/memory-files'
import { adoptLedger, SavedLedger } from './ledger'

test('a save adds only what was set and forgotten, and opening reads what stands', async () => {
  const { host, files, written } = memoryHost()
  const ledger = await SavedLedger.open(host, 'one', 'thread/1')
  expect(ledger.ids()).toEqual([])
  ledger.set('a', 'shown-a')
  ledger.set('b', 'omitted')
  await ledger.save()
  // Nothing changed since, so nothing is written.
  ledger.set('a', 'shown-a')
  ledger.forget('never-set')
  await ledger.save()
  expect(written).toEqual(['a\tshown-a\nb\tomitted\n'])

  // An item corrected, one added and one forgotten.
  ledger.set('a', 'shown-again')
  ledger.set('c', 'shown-c')
  ledger.forget('b')
  await ledger.save()
  expect(written[1]).toBe('a\tshown-a\nb\tomitted\na\tshown-again\nc\tshown-c\nb\t\n')
  expect([...files.keys()].sort()).toEqual(['/config/delta-plugin/sessions/one/ledger-thread%002f1-0'])

  const opened = await SavedLedger.open(host, 'one', 'thread/1')
  expect(opened.ids().map((id) => [id, opened.shown(id)])).toEqual([['a', 'shown-again'], ['c', 'shown-c']])
  // Another thread's ledger is another log, however alike their names.
  expect((await SavedLedger.open(host, 'one', 'thread_1')).ids()).toEqual([])
  expect((await SavedLedger.open(host, 'one', 'thread%002f1')).ids()).toEqual([])
})

test('a save that fails is made again with the next', async () => {
  const { host, fail } = memoryHost()
  const ledger = await SavedLedger.open(host, 'two', 't')
  ledger.set('a', 'shown-a')
  fail.write = true
  await expect(ledger.save()).rejects.toThrow('disk full')
  fail.write = false
  ledger.set('b', 'shown-b')
  await ledger.save()
  expect((await SavedLedger.open(host, 'two', 't')).ids()).toEqual(['a', 'b'])
})

test("the ledger an earlier version left in the store is what a session starts from, and its first save moves it", async () => {
  const { host, store, files } = memoryHost()
  const stored = { thread: 't', items: { a: 'shown-a', 'bad\tid': 'x', c: 7 } }
  store.set('appended:three', stored)
  // An id the log cannot hold, or a value that is not what Claude was shown, was never an item's.
  expect((await SavedLedger.open(host, 'three', 't')).ids()).toEqual(['a'])
  expect((await SavedLedger.open(host, 'three', 'another')).ids()).toEqual([])
  expect(files.size).toBe(0)

  expect(await adoptLedger(host, 'three', stored)).toBe(true)
  store.delete('appended:three')
  expect((await SavedLedger.open(host, 'three', 't')).shown('a')).toBe('shown-a')

  // What the session saved since is newer than the store's.
  const ledger = await SavedLedger.open(host, 'three', 't')
  ledger.set('a', 'shown-again')
  await ledger.save()
  store.set('appended:three', stored)
  expect(await adoptLedger(host, 'three', stored)).toBe(true)
  expect((await SavedLedger.open(host, 'three', 't')).shown('a')).toBe('shown-again')
  // Nothing of a value that is not a ledger is kept, so its key can go.
  expect(await adoptLedger(host, 'three', 'not a ledger')).toBe(true)
})

/** The calls a ledger makes, over files and a store held in memory. */
function memoryHost() {
  const memory = memoryFiles()
  const store = new Map<string, unknown>()
  const host = {
    ...memory.host,
    env: { claudeConfigDir: async () => '/config', home: async () => undefined, userProfile: async () => undefined },
    store: { get: async (key: string) => store.get(key) },
  }
  return { ...memory, host: host as unknown as Host, store }
}
