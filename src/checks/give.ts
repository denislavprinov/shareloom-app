// What a person gives a loom: the slider's stops, the suggestion, the notes beside it and the disk it needs.
// Pure: no IPC, no Firebase, no clock.
import type { Layout, NetworkMode } from '../data/types'
import { gte, tenths } from './memory'
import { gbText } from './text'

export type GiveWhy = 'gap' | 'fair' | 'free' | 'top' | 'floor'

/** Nobody gives less than this: the rules deny `gb < 1`. */
const FLOOR_GB = 1

// Round to 0.001 first: float noise must not push an amount across a tenth or a half (`22.2 / 3`, `0.6 * 36`).
const floorTenth = (x: number) => Math.floor(Math.round(x * 1000) / 100) / 10
const floorHalf = (x: number) => Math.floor(Math.round(x * 1000) / 500) / 2
const ceilHalf = (x: number) => Math.ceil(Math.round(x * 1000) / 500) / 2

/** The slider: 1, 1.5, … up to the last half, then the exact top when it isn't on a half. Under 1 GB there is nothing to pick. */
export function memoryBounds(a: { limitGB: number; memoryGB: number }): { min: 1; max: number; stops: number[]; ok: boolean } {
  const max = floorTenth(Math.min(a.limitGB, a.memoryGB))
  if (max < FLOOR_GB) return { min: FLOOR_GB, max, stops: [], ok: false }
  const stops: number[] = []
  for (let half = FLOOR_GB * 2; half / 2 <= max; half++) stops.push(half / 2)
  if (stops[stops.length - 1] !== max) stops.push(max)
  return { min: FLOOR_GB, max, stops, ok: true }
}

/** What's left of the limit, in tenths; never below 0. */
export function freeGB(limitGB: number, usedGB: number): number {
  return Math.max(0, tenths(limitGB - usedGB))
}

/** What this machine has given to looms that are running. */
export function usedGB(mine: { paused: boolean; closed: boolean; gb: number | null }[]): number {
  return tenths(mine.reduce((sum, m) => (m.paused || m.closed || m.gb === null ? sum : sum + m.gb), 0))
}

/** `clamp(max(gap, fair), floor, room)`. The floor wins over room, so a machine with no free memory still sees 1 GB. */
export function suggestGive(a: { memoryGB: number; peersGB: number; machines: number; freeGB: number; topGB: number }): { gb: number; why: GiveWhy } {
  const gap = tenths(a.memoryGB - a.peersGB)
  const fair = a.memoryGB / a.machines
  const gapC = ceilHalf(gap)
  const fairC = ceilHalf(fair)
  const want = Math.max(gapC, fairC)
  const free = floorHalf(a.freeGB)
  const room = Math.min(free, a.topGB)
  const gb = Math.max(FLOOR_GB, Math.min(want, room))
  // Naming whichever bound capped the result would call (22.2, 0, 3, 27, 22.2) 'top': rounding up to a half doesn't count.
  const why = (): GiveWhy => {
    if (Math.min(want, room) < FLOOR_GB) return 'floor'
    if (want > free && free < a.topGB) return 'free'
    if (Math.max(gap, fair) > a.topGB) return 'top'
    return gapC >= fairC ? 'gap' : 'fair'
  }
  return { gb, why: why() }
}

/** An equal share of the model across the cap. With no floor, cap 15 on 7.3 GB would give 0.5, which the rules deny. */
export function fairShareGB(memoryGB: number, cap: number, topGB: number): number {
  return Math.max(FLOOR_GB, Math.min(ceilHalf(memoryGB / cap), topGB))
}

export function sharePercent(giveGB: number, memoryGB: number): number {
  return Math.round((giveGB / memoryGB) * 100)
}

/** The join check's note: what the loom still lacks with this person in, and the seats left after them. */
export function seatsNote(a: { cap: number; memberCount: number; memoryGB: number; peersGB: number; giveGB: number }): string {
  // Raw floats give 2.2e-16 at 7.3 - 6.1 - 1.2, which would print "needs 0 GB more".
  const left = Math.max(0, tenths(a.memoryGB - a.peersGB - a.giveGB))
  if (left === 0) return 'With you the loom has all it needs.'
  const seats = a.cap - a.memberCount - 1
  if (seats <= 0) return `You take the last seat. The loom still needs ${gbText(left)} GB to start.`
  const after = seats === 1 ? 'One seat left after you.' : `${seats} seats left after you.`
  return `${after} The loom needs ${gbText(left)} GB more to start, and it can fill up and still be short.`
}

/** Create's note: the owner is the only member so far, so the seats left are the cap less one. */
export function capacityNote(a: { layout: Layout; giveGB: number; memoryGB: number; cap: number }): string {
  if (a.layout === 'copies') return `Every member holds a full copy, ${gbText(a.memoryGB)} GB. A machine that can’t hold it can’t join.`
  const left = tenths(a.memoryGB - a.giveGB)
  if (left <= 0) return 'You cover the whole model. It runs on this machine until members join.'
  const seats = a.cap - 1
  return `It starts when members bring ${gbText(left)} GB more. ${seats} ${seats === 1 ? 'seat' : 'seats'} left.`
}

export function fullCopyFits(limitGB: number, memoryGB: number): boolean {
  return gte(limitGB, memoryGB)
}

/** Split internet also holds the pre-seeded layer cache, at most the file again; lan and copies hold the file. */
export function diskNeedGB(a: { network: NetworkMode; layout: Layout; sizeGB: number }, giveGB: number): number {
  const splitInternet = a.network === 'internet' && a.layout === 'split'
  return splitInternet ? tenths(a.sizeGB + Math.min(a.sizeGB, giveGB)) : a.sizeGB
}

/** The most a split internet member can give before the cache runs out of disk. */
export function maxGiveForDisk(a: { freeDiskGB: number; onDiskGB: number; sizeGB: number }): number {
  return Math.max(0, tenths(a.freeDiskGB + a.onDiskGB - a.sizeGB))
}

export function computeName(m: { gpuModel: string | null }): 'GPU' | 'CPU' {
  return m.gpuModel === null ? 'CPU' : 'GPU'
}

/** Past this a machine with no GPU still runs but feels slow: 60% of RAM, for the warning. */
export function feelsSlowAboveGB(ramGB: number): number {
  return tenths(0.6 * ramGB)
}
