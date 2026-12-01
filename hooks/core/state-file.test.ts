import { expect, test } from 'claude-code/testing'
import { memoryHost } from '../testing/memory-files'
import { loadStateFile, saveStateFile } from './state-file'

test('a save replaces the file whole, and a load reads the last one', async () => {
  const { host, files } = memoryHost()
  expect(await loadStateFile(host, '/s/one/binding')).toEqual({ kind: 'empty' })
  for (const next of [1, 2, 3]) await saveStateFile(host, '/s/one/binding', { next })
  expect([...files]).toEqual([['/s/one/binding', '{"next":3}\n']])
  expect(await loadStateFile(host, '/s/one/binding')).toEqual({ kind: 'value', value: { next: 3 } })
})

test('a save that fails leaves the one before it', async () => {
  const { host, fail } = memoryHost()
  await saveStateFile(host, '/s/two/binding', { next: 1 })
  fail.write = true
  await expect(saveStateFile(host, '/s/two/binding', { next: 2 })).rejects.toThrow('disk full')
  fail.write = false
  fail.rename = true
  await expect(saveStateFile(host, '/s/two/binding', { next: 2 })).rejects.toThrow('rename refused')
  expect(await loadStateFile(host, '/s/two/binding')).toEqual({ kind: 'value', value: { next: 1 } })
})

test('a file that is not JSON is damaged, and the next save replaces it', async () => {
  const { host, files } = memoryHost()
  files.set('/s/three/binding', 'cut sh')
  expect(await loadStateFile(host, '/s/three/binding')).toEqual({ kind: 'damaged' })
  await saveStateFile(host, '/s/three/binding', { next: 1 })
  expect(await loadStateFile(host, '/s/three/binding')).toEqual({ kind: 'value', value: { next: 1 } })
})

test('a file that is there and cannot be read is an error, not an absent state', async () => {
  const { host, fail } = memoryHost()
  await saveStateFile(host, '/s/four/binding', { next: 1 })
  fail.read = true
  await expect(loadStateFile(host, '/s/four/binding')).rejects.toThrow('permission denied')
})
