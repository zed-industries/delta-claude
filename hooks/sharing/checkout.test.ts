import { expect, test } from 'claude-code/testing'
import { desktopGrantChanges } from './checkout'

test('Desktop records new flag grants, not pre-existing or configured directories', () => {
  const settings = (additionalDirectories: unknown[]) => [
    { source: 'project', settings: { permissions: { additionalDirectories: ['/configured'] } } },
    { source: 'flag', settings: { permissions: { additionalDirectories } } },
  ] as const
  const baseline = desktopGrantChanges(settings(['/already-granted']))
  expect(baseline).toEqual({ granted: ['/already-granted'], added: [] })

  const changed = desktopGrantChanges(settings(['/already-granted', '/new', 'relative', 42]), baseline.granted)
  expect(changed).toEqual({ granted: ['/already-granted', '/new'], added: ['/new'] })
  expect(desktopGrantChanges(settings(changed.granted), changed.granted).added).toEqual([])
  expect(desktopGrantChanges(settings(['/already-granted']), changed.granted).added).toEqual([])
})
