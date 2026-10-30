import { expect, it } from 'vitest'
import { internetRamFloorGB, meetsMemoryFloor, memoryFloor, usableModelMemoryGB } from './memory'

it.each([
  [{ unifiedMemory: true, ramGB: 36, vramGB: 27 }, 27],
  [{ unifiedMemory: true, ramGB: 16, vramGB: 12 }, 12],
  [{ unifiedMemory: false, ramGB: 32, vramGB: 12 }, 12],
  [{ unifiedMemory: false, ramGB: 32, vramGB: null }, 19.2],
  [{ unifiedMemory: false, ramGB: 16, vramGB: 0 }, 9.6],
  [{ unifiedMemory: false, ramGB: 7, vramGB: null }, 4.2],
  [{ unifiedMemory: false, ramGB: 36, vramGB: null }, 21.6],   // 0.6 * 36 = 21.599999999999998 in floats
  [{ unifiedMemory: false, ramGB: 18, vramGB: null }, 10.8],   // 0.6 * 18 = 10.799999999999999
  [{ unifiedMemory: false, ramGB: 15.999, vramGB: null }, 9.5], // 9.5994: still floors, not rounds
])('usableModelMemoryGB(%j) = %d', (m, gb) => expect(usableModelMemoryGB(m)).toBe(gb))
it.each([[12, 20], [9, 15], [7, 12], [7.5, 13], [6, 10], [30, 50]])(
  'internetRamFloorGB(%d) = %d', (mem, floor) => expect(internetRamFloorGB(mem)).toBe(floor))
it('VRAM minimum counts in full, RAM minimum at 0.6', () => {
  expect(meetsMemoryFloor({ gpu: 'vram', vramGB: 9, ramGB: 8 }, 9)).toBe(true)
  expect(meetsMemoryFloor({ gpu: 'vram', vramGB: 8, ramGB: 64 }, 9)).toBe(false)
  expect(meetsMemoryFloor({ gpu: 'any', vramGB: null, ramGB: 15 }, 9)).toBe(true)
  expect(meetsMemoryFloor({ gpu: 'none', vramGB: null, ramGB: 14 }, 9)).toBe(false)
  expect(meetsMemoryFloor({ gpu: 'none', vramGB: null, ramGB: 45 }, 27)).toBe(true)
  expect(meetsMemoryFloor({ gpu: 'none', vramGB: null, ramGB: 44 }, 27)).toBe(false)
  // agrees with the rules' ramFloorGB for a two-decimal model size: ceil(9010 / 600) = 16
  expect(meetsMemoryFloor({ gpu: 'any', vramGB: null, ramGB: 16 }, 9.01)).toBe(true)
  expect(meetsMemoryFloor({ gpu: 'any', vramGB: null, ramGB: 15 }, 9.01)).toBe(false)   // 0.1-precision rounding would say true
  expect(meetsMemoryFloor({ gpu: 'any', vramGB: null, ramGB: 15.5 }, 9.01)).toBe(false) // the rules compare with the integer floor
})
it('memoryFloor names the field to raise', () => {
  expect(memoryFloor('vram', 7.5)).toEqual({ field: 'vramGB', gb: 8 })
  expect(memoryFloor('any', 7.5)).toEqual({ field: 'ramGB', gb: 13 })
})
