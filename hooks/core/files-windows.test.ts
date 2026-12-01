import { expect, test } from 'claude-code/testing'
import { memoryHost } from '../testing/memory-files'
import { removeFiles, removeFolders, replaceFile } from './files'

// Before Claude Code 2.1.333; delete with the commands.
test('on Windows an engine without rename and remove runs PowerShell, with paths as data', async () => {
  const odd = 'C:/d/"$(echo nope)"'
  const { host, files, commands } = memoryHost({ engine: 'old', windows: true })
  for (const path of ['C:/d/kept', 'C:/d/a/1', 'C:/d/b/3', `${odd}/4`]) files.set(path, 'x')
  await replaceFile(host, 'C:/d/binding', 'one')
  await replaceFile(host, 'C:/d/binding', 'two')
  expect(files.get('C:/d/binding')).toBe('two')

  await removeFiles(host, ['C:/d/b/3', 'C:/d/gone'])
  await removeFolders(host, ['C:/d/a', 'C:/d/gone', odd])
  expect([...files.keys()]).toEqual(['C:/d/kept', 'C:/d/binding'])
  expect(commands.every(({ argv }) => argv[0] === 'powershell.exe' && !argv.join(' ').includes('C:/d'))).toBe(true)
  expect(commands.map(({ stdin }) => JSON.parse(stdin!))).toEqual([
    ['C:/d/binding.tmp', 'C:/d/binding'], ['C:/d/binding.tmp', 'C:/d/binding'], ['C:/d/b/3', 'C:/d/gone'], ['C:/d/a', odd],
  ])
})
