import { expect, it } from 'vitest'
import { usageDay } from './usage'

it('usageDay is the UTC date', () => expect(usageDay(new Date('2026-10-30T23:30:00-05:00'))).toBe('2026-10-31'))

// The vectors of `utc_day` in src-tauri/src/runtime/mod.rs: the app and the core must name the same day.
it.each([
  [0, '1970-01-01'],
  [1_793_318_400, '2026-10-30'],
  [1_793_318_399, '2026-10-29'],
])('usageDay agrees with the Rust utc_day for %i s', (secs, day) => {
  expect(usageDay(new Date(secs * 1000))).toBe(day)
})
