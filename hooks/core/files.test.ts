import { expect, test } from 'claude-code/testing'
import { memoryHost } from '../testing/memory-files'
import { removeFiles, removeFolders, replaceFile } from './files'

const seeded = (root: string, options?: Parameters<typeof memoryHost>[0]) => {
  const memory = memoryHost(options)
  for (const name of ['kept', 'a/1', 'a/deep/2', 'b/3', 'c/4']) memory.files.set(`${root}/${name}`, 'x')
  return memory
}

test('a file is replaced through a file beside it, which does not stay', async () => {
  const { host, files, commands } = memoryHost()
  await replaceFile(host, '/d/binding', 'one')
  await replaceFile(host, '/d/binding', 'two')
  expect([...files]).toEqual([['/d/binding', 'two']])
  expect(commands).toEqual([])
})

test('files and folders are removed with the engine, and one that is gone is not an error', async () => {
  const { host, files, commands } = seeded('/d')
  await removeFiles(host, ['/d/a/1', '/d/gone', '/d/b/3'])
  await removeFolders(host, ['/d/a', '/d/gone', '/d/c'])
  expect([...files.keys()]).toEqual(['/d/kept'])
  expect(commands).toEqual([])
})

// Before Claude Code 2.1.333; delete with the commands. The platform is asked once for the process,
// so Windows has a test file of its own.
test('an engine without rename and remove does the same through commands', async () => {
  const { host, files, commands } = seeded('/d', { engine: 'old' })
  await replaceFile(host, '/d/binding', 'one')
  await replaceFile(host, '/d/binding', 'two')
  expect(files.get('/d/binding')).toBe('two')
  expect(files.has('/d/binding.tmp')).toBe(false)

  await removeFiles(host, ['/d/a/1', '/d/gone', '/d/b/3'])
  await removeFolders(host, ['/d/a', '/d/gone', '/d/c'])
  expect([...files.keys()]).toEqual(['/d/kept', '/d/binding'])
  expect(commands.map(({ argv }) => argv)).toEqual([
    ['mv', '-f', '--', '/d/binding.tmp', '/d/binding'], ['mv', '-f', '--', '/d/binding.tmp', '/d/binding'],
    ['rm', '-f', '--', '/d/a/1', '/d/gone', '/d/b/3'], ['rm', '-rf', '--', '/d/a', '/d/c'],
  ])
})
