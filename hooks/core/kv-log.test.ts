import { expect, test } from 'claude-code/testing'
import { memoryHost } from '../testing/memory-files'
import { type Entry, KvLog, SEGMENT_CHARS, wholeEntries } from './kv-log'

test('a segment counts up to its first line that is not whole', () => {
  const text = 'r1\ta\nr2\t\n'
  expect(wholeEntries(text)).toEqual({ entries: [['r1', 'a'], ['r2', '']], text })
  // A write stopped part-way through the last line.
  expect(wholeEntries(`${text}r3\tb`)).toEqual({ entries: [['r1', 'a'], ['r2', '']], text })
  // Whatever follows a line that is not a row is not trusted either.
  expect(wholeEntries('r1\ta\nr2\nr3\tc\n')).toEqual({ entries: [['r1', 'a']], text: 'r1\ta\n' })
  expect(wholeEntries('')).toEqual({ entries: [], text: '' })
})

test('each add replaces the last segment whole, and a load reads it', async () => {
  const { host, files, written } = memoryHost()
  const log = await KvLog.open(host, '/s/one/rows')
  expect(log.entries).toEqual([])
  await log.add([['r1', 'a']])
  await log.add([['r2', ''], ['r3', 'b']])
  expect(written).toEqual(['r1\ta\n', 'r1\ta\nr2\t\nr3\tb\n'])
  expect([...files]).toEqual([['/s/one/rows-0', 'r1\ta\nr2\t\nr3\tb\n']])
  expect((await KvLog.open(host, '/s/one/rows')).entries).toEqual(log.entries)
})

test('a failed write leaves the log as it was, and the next add goes through', async () => {
  const { host, files, fail } = memoryHost()
  const log = await KvLog.open(host, '/s/three/rows')
  await log.add([['r1', 'a']])
  fail.write = true
  await expect(log.add([['r2', 'b']])).rejects.toThrow('disk full')
  fail.write = false
  await log.add([['r3', 'c']])
  expect(files.get('/s/three/rows-0')).toBe('r1\ta\nr3\tc\n')
})

test('an id that would break a line is refused', async () => {
  const { host, files } = memoryHost()
  const log = await KvLog.open(host, '/s/five/rows')
  await expect(log.add([['r1', 'a\nb']])).rejects.toThrow('cannot hold')
  await expect(log.add([['r\t1', 'a']])).rejects.toThrow('cannot hold')
  expect(files.size).toBe(0)
})

test('a full segment is left as it is, and the next line starts another', async () => {
  const { host, files } = memoryHost()
  const value = 'v'.repeat(SEGMENT_CHARS / 4)
  const log = await KvLog.open(host, '/s/eight/rows')
  // Each line is a little over a quarter of a segment, so three fit and the fourth starts the next.
  for (const key of ['r1', 'r2', 'r3', 'r4', 'r5']) await log.add([[key, value]])
  const first = files.get('/s/eight/rows-0')!
  expect(first.split('\n').map((line) => line.split('\t')[0])).toEqual(['r1', 'r2', 'r3', ''])
  expect(files.get('/s/eight/rows-1')!.split('\n').map((line) => line.split('\t')[0])).toEqual(['r4', 'r5', ''])
  expect(Math.max(...[...files.values()].map((text) => text.length))).toBeLessThanOrEqual(SEGMENT_CHARS)

  const loaded = await KvLog.open(host, '/s/eight/rows')
  expect(loaded.entries.map(([key]) => key)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5'])
  await loaded.add([['r6', 'a']])
  expect(files.get('/s/eight/rows-0')).toBe(first)
  expect(files.get('/s/eight/rows-1')!.endsWith('r6\ta\n')).toBe(true)
})

test('lines added at once that fill more than a segment are split between segments', async () => {
  const { host, files } = memoryHost()
  const entries: Entry[] = Array.from({ length: 9 }, (_, index) => [`r${index}`, 'v'.repeat(SEGMENT_CHARS / 4)])
  const log = await KvLog.open(host, '/s/nine/rows')
  await log.add(entries)
  expect([...files.keys()].sort()).toEqual(['/s/nine/rows-0', '/s/nine/rows-1', '/s/nine/rows-2'])
  expect((await KvLog.open(host, '/s/nine/rows')).entries).toEqual(entries)
})

test('a segment that is there and cannot be read is an error, not an empty log', async () => {
  const { host, fail } = memoryHost()
  const log = await KvLog.open(host, '/s/four/rows')
  await log.add([['r1', 'a']])
  fail.read = true
  await expect(KvLog.open(host, '/s/four/rows')).rejects.toThrow('permission denied')
})
