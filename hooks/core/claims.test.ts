import { expect, test } from 'claude-code/testing'
import { claimKey, parseOwners } from './claims'

test('processes are read from ps and PowerShell output, whatever its padding and line endings', () => {
  expect(parseOwners('  812 Fri Nov 27 13:04:09 2026    \n54648 Fri Nov 27 13:11:01 2026\n')).toEqual([
    { pid: 812, started: 'Fri Nov 27 13:04:09 2026' }, { pid: 54648, started: 'Fri Nov 27 13:11:01 2026' },
  ])
  expect(parseOwners('6536 134402599206129786\r\n\r\n')).toEqual([{ pid: 6536, started: '134402599206129786' }])
  expect(parseOwners('')).toEqual([])
  expect(parseOwners('ps: illegal option\n')).toEqual([])
})

test('a claim key names its session and process, so a process given an earlier one\'s ID has a key of its own', () => {
  const key = claimKey('session-1', { pid: 812, started: 'Fri Nov 27 13:04:09 2026' })
  expect(key).toBe('owner:session-1:812:Fri-Nov-27-13-04-09-2026')
  expect(claimKey('session-1', { pid: 812, started: 'Fri Nov 27 13:04:10 2026' })).not.toBe(key)
})
