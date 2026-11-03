// A loom's memory state and what the loom screens draw from it: rings, the comb, the share bars, the Gives column
// and this machine's memory. Pure. Sums run in whole tenths of a GB, as the rules and the core's `memory_short_tenths` do.
import type { CatalogueModel } from '../../catalogue/catalogue'
import { computeName } from '../../checks/give'
import type { Layout, Member, Presence } from '../../data/types'
import { gbText } from './format'

const inTenths = (gb: number) => Math.round(gb * 10)
const sumTenths = (gbs: (number | null)[]) => gbs.reduce<number>((sum, gb) => sum + inTenths(gb ?? 0), 0)

/** Online, and not downloading or paused: the machines the core can place layers on. */
export function isReady(p: Presence | undefined): boolean {
  return p !== undefined && p.state !== 'downloading' && p.state !== 'paused'
}

export type LoomMemoryStateName = 'copies' | 'enough' | 'short' | 'short-full' | 'waiting-online'

export interface LoomMemoryState {
  given: number; ready: number; need: number; shortBy: number; readyShortBy: number; seatsFull: boolean
  state: LoomMemoryStateName; label: string | null
}

/**
 * `given` counts members online or not, `ready` only those whose presence is ready; a null amount counts 0. A copies
 * loom pools nothing, so it's never short. While given falls short the label names that gap, not the larger one online:
 * it's what nobody has offered yet.
 */
export function loomMemoryState(a: {
  layout: Layout; needGB: number; memberCount: number; cap: number; givers: { givenGB: number | null; ready: boolean }[]
}): LoomMemoryState {
  const copies = a.layout === 'copies'
  const need = inTenths(a.needGB)
  const given = sumTenths(a.givers.map((g) => g.givenGB))
  const ready = sumTenths(a.givers.filter((g) => g.ready).map((g) => g.givenGB))
  const shortBy = copies ? 0 : Math.max(0, need - given)
  const readyShortBy = copies ? 0 : Math.max(0, need - ready)
  const seatsFull = a.memberCount >= a.cap
  const state = (): LoomMemoryStateName => {
    if (copies) return 'copies'
    if (shortBy > 0) return seatsFull ? 'short-full' : 'short'
    return readyShortBy > 0 ? 'waiting-online' : 'enough'
  }
  const waitingFor = shortBy > 0 ? shortBy : readyShortBy
  return {
    given: given / 10, ready: ready / 10, need: need / 10, shortBy: shortBy / 10, readyShortBy: readyShortBy / 10, seatsFull,
    state: state(), label: waitingFor > 0 ? `Waiting for ${gbText(waitingFor / 10)} GB` : null,
  }
}

/** A share in whole percent, 0 when there's nothing to share: a literal 0/0 reaches `Ring` as `NaN%`. */
export function ringPct(value: number, max: number): number {
  return max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0
}

/** Copies share requests, so they keep the share rings. A short split has nothing placed that counts, whatever runtime says. */
export function heroSide(a: { layout: Layout; placed: boolean; short: boolean }): 'comb' | 'memory-rings' | 'share-rings' {
  if (a.layout === 'copies') return 'share-rings'
  return a.placed && !a.short ? 'comb' : 'memory-rings'
}

/** A range's share of the model file, by size. Ranges are inclusive. */
export function layerShareGB(layers: [number, number], model: Pick<CatalogueModel, 'sizeGB' | 'layers'>): number {
  return inTenths(((layers[1] - layers[0] + 1) * model.sizeGB) / model.layers) / 10
}

/** One bar per layer, as high as its holder's share against the largest; `first` is what `Comb` renders as `.b`. A layer nobody holds is the shortest bar. */
export function combBars(
  layerCount: number, holders: { machineId: string; layers: [number, number] }[], myMachineId: string,
): { height: number; on: boolean; first: boolean }[] {
  const span = (layers: [number, number]) => layers[1] - layers[0] + 1
  const max = Math.max(0, ...holders.map((h) => span(h.layers)))
  return Array.from({ length: layerCount }, (_, i) => {
    const holder = holders.find((h) => i >= h.layers[0] && i <= h.layers[1])
    return {
      height: Math.round(28 + (holder ? (72 * span(holder.layers)) / max : 0)),
      on: holder?.machineId === myMachineId,
      first: holder !== undefined && i > 0 && i === holder.layers[0],
    }
  })
}

/** Largest first. Past `max` members the rest fold into Others, and You always keeps a bar of its own. */
export function shareBars(
  members: { key: string; label: string; served: number; you: boolean }[], max = 12,
): { key: string; label: string; pct: number; on: boolean }[] {
  const total = members.reduce((sum, m) => sum + m.served, 0)
  const sorted = [...members].sort((a, b) => b.served - a.served)
  const you = sorted.find((m) => m.you)
  const top = sorted.slice(0, max)
  const kept = sorted.length > max && you !== undefined && !top.includes(you) ? [...top.slice(0, max - 1), you] : top
  const bars = kept.map((m) => ({ key: m.key, label: m.label, pct: ringPct(m.served, total), on: m.you }))
  if (sorted.length <= max) return bars
  const others = sorted.filter((m) => !kept.includes(m)).reduce((sum, m) => sum + m.served, 0)
  return [...bars, { key: 'others', label: 'Others', pct: ringPct(others, total), on: false }]
}

/** A member's Gives column; null for a member from before amounts. */
export function givesText(m: Pick<Member, 'givenMemoryGB' | 'computePct' | 'machine'>): { gb: string; compute: string } | null {
  if (m.givenMemoryGB === undefined || m.computePct === undefined) return null
  return { gb: `${gbText(m.givenMemoryGB)} GB`, compute: `${m.computePct}% of the ${computeName(m.machine)}` }
}

/**
 * `used` sums everything not paused: the core doesn't run past the limit, so counting only what runs would never show
 * Over. `waiting` is `runtime.error === WAITS_FOR_ROOM`. A paused loom lists only as paused, even before the core's
 * status catches up, so the lists always agree with `used`.
 */
export function machineMemory(
  mine: { name: string; gb: number | null; running: boolean; paused: boolean; waiting: boolean }[], limitGB: number,
): { used: number; left: number; overBy: number; running: string[]; paused: string[]; waiting: string[] } {
  const live = mine.filter((m) => !m.paused)
  const used = sumTenths(live.map((m) => m.gb))
  const limit = inTenths(limitGB)
  return {
    used: used / 10, left: Math.max(0, limit - used) / 10, overBy: Math.max(0, used - limit) / 10,
    running: live.filter((m) => m.running).map((m) => m.name),
    paused: mine.filter((m) => m.paused).map((m) => m.name),
    waiting: live.filter((m) => m.waiting).map((m) => m.name),
  }
}
