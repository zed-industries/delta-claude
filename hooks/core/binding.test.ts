import { expect, test } from 'claude-code/testing'
import { pendingCount, restoreBinding, withAcknowledged } from './binding'

test('the records waiting in the outbox are those after the last acknowledged one', () => {
  expect(pendingCount({ next: 1, acknowledged: 0 })).toBe(0)
  expect(pendingCount({ next: 8, acknowledged: 7 })).toBe(0)
  expect(pendingCount({ next: 8, acknowledged: 4 })).toBe(3)
})

test("an earlier version's list of pending records becomes the last acknowledged sequence", () => {
  // What an earlier version saved has `pending` where this one has `acknowledged`.
  const earlier = (binding: object) => binding as { next: number; acknowledged: number }
  const entry = (sequence: number) => ({ sequence, files: [`/outbox/s/${sequence}-0.json`], digest: 'x' })
  expect(withAcknowledged(earlier({ session: 's', next: 8, pending: [entry(5), entry(6), entry(7)] })))
    .toEqual({ session: 's', next: 8, acknowledged: 4 })
  expect(withAcknowledged(earlier({ next: 1, pending: [] }))).toEqual({ next: 1, acknowledged: 0 })
  const current = { next: 8, acknowledged: 4 }
  expect(withAcknowledged(current)).toBe(current)
})

test('a saved binding whose acknowledged sequence cannot be right is refused', () => {
  expect(restoreBinding({ next: 3, acknowledged: 2 })).toEqual({ next: 3, acknowledged: 2 })
  for (const acknowledged of [-1, 3, 1.5, NaN])
    expect(() => restoreBinding({ next: 3, acknowledged })).toThrow('Invalid saved acknowledged sequence')
})
