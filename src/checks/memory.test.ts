import { expect, it } from 'vitest'
import { gte, tenths, usableModelMemoryGB } from './memory'

it.each([
  [{ unifiedMemory: true, ramGB: 36, vramGB: 27 }, 27],
  [{ unifiedMemory: true, ramGB: 16, vramGB: 12 }, 12],
  [{ unifiedMemory: false, ramGB: 32, vramGB: 12 }, 12],
  [{ unifiedMemory: false, ramGB: 32, vramGB: null }, 25.6],
  [{ unifiedMemory: false, ramGB: 16, vramGB: 0 }, 12.8],
  [{ unifiedMemory: false, ramGB: 7, vramGB: null }, 5.6],
  [{ unifiedMemory: false, ramGB: 36, vramGB: null }, 28.8],
  [{ unifiedMemory: false, ramGB: 18, vramGB: null }, 14.4],
  [{ unifiedMemory: false, ramGB: 15.999, vramGB: null }, 12.7], // 12.7992: still floors, not rounds
  [{ unifiedMemory: true, ramGB: 16, vramGB: null }, 12.8],      // no device total: 80% of the RAM
  [{ unifiedMemory: true, ramGB: 16, vramGB: 16 }, 12.8],        // 80% of the RAM under the device total
])('usableModelMemoryGB(%j) = %d', (m, gb) => expect(usableModelMemoryGB(m)).toBe(gb))
it('tenths and gte compare at 0.1 GB: gte(12 / 0.6 * 0.6, 12) is true', () => {
  expect(tenths(0.6 * 3)).toBe(1.8)
  expect(tenths(0.1 + 0.2)).toBe(0.3)
  expect(gte(12 / 0.6 * 0.6, 12)).toBe(true)
  expect(gte(12 / 0.6, 20)).toBe(true)
  expect(gte(20, 12 / 0.6)).toBe(true)
  expect(gte(11.9, 12)).toBe(false)
})
