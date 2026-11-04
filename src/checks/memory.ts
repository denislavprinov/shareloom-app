import type { MachineSnapshot } from '../data/types'

export const APPLE_FACTOR = 0.8
export const RAM_FACTOR = 0.8

// Round to 0.001 first, then floor to 0.1: a bare floor turns 0.6 * 36 (21.599999999999998) into 21.5.
const floorTenth = (x: number) => Math.floor(Math.round(x * 1000) / 100) / 10

// The machine's limit. The Rust probe's `memory_limit_gb` gives the same numbers, except after a failed device list.
export function usableModelMemoryGB(m: Pick<MachineSnapshot, 'unifiedMemory' | 'ramGB' | 'vramGB'>): number {
  if (m.unifiedMemory) return floorTenth(Math.min(APPLE_FACTOR * m.ramGB, m.vramGB ?? Infinity))
  if (m.vramGB !== null && m.vramGB > 0) return floorTenth(m.vramGB)
  return floorTenth(RAM_FACTOR * m.ramGB)
}

/** Round to 0.1 GB: `0.6 * 3` is 1.7999999999999998, which prints and compares as 1.8. */
export function tenths(x: number): number {
  return Math.round(x * 10) / 10
}

/** `a >= b` in whole tenths of a GB, never raw floats. */
export function gte(a: number, b: number): boolean {
  return Math.round(a * 10) >= Math.round(b * 10)
}
