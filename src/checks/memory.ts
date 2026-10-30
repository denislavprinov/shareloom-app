import type { MachineSnapshot, Minimums } from '../data/types'

export const APPLE_FACTOR = 0.75
export const RAM_FACTOR = 0.6

// Round to 0.001 first, then floor to 0.1: a bare floor turns 0.6 * 36 (21.599999999999998) into 21.5.
const floorTenth = (x: number) => Math.floor(Math.round(x * 1000) / 100) / 10

// Plan 2's Rust probe must give the same numbers.
export function usableModelMemoryGB(m: Pick<MachineSnapshot, 'unifiedMemory' | 'ramGB' | 'vramGB'>): number {
  if (m.unifiedMemory) return floorTenth(APPLE_FACTOR * m.ramGB)
  if (m.vramGB !== null && m.vramGB > 0) return floorTenth(m.vramGB)
  return floorTenth(RAM_FACTOR * m.ramGB)
}

// The same expression as `ramFloorGB` in firestore.rules (which divides by 600.0).
export function internetRamFloorGB(memoryGB: number): number {
  return Math.ceil(Math.round(memoryGB * 1000) / 600)
}

export function memoryFloor(gpu: Minimums['gpu'], memoryGB: number): { field: 'vramGB' | 'ramGB'; gb: number } {
  return gpu === 'vram'
    ? { field: 'vramGB', gb: Math.ceil(memoryGB) }
    : { field: 'ramGB', gb: internetRamFloorGB(memoryGB) }
}

// Mirrors `holdsModel` in firestore.rules, so the form and the rules never disagree.
export function meetsMemoryFloor(min: Pick<Minimums, 'gpu' | 'vramGB' | 'ramGB'>, memoryGB: number): boolean {
  return min.gpu === 'vram'
    ? min.vramGB !== null && min.vramGB >= memoryGB
    : min.ramGB >= internetRamFloorGB(memoryGB)
}
