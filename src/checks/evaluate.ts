// Turns a machine, a loom's minimums and its model into the join check's rows and a Discover card state.
// Pure: no IPC, no Firebase, no clock.
import type { CatalogueModel } from '../catalogue/catalogue'
import type { CheckId, JoinRequestDoc, Layout, MachineSnapshot, Minimums, NetworkMode, OsFamily } from '../data/types'
import { gte, tenths } from './memory'

export type CheckStatus = 'pass' | 'fail' | 'unknown'
export type CheckGroup = 'network' | 'hardware' | 'speed'
export type ReqGroup = 'cpu' | 'gpu' | 'ram' | 'os' | 'net'
export interface CheckInput {
  network: NetworkMode
  layout: Layout                                  // split internet: no whole-model row, the disk also holds the pre-seeded cache
  minimums: Minimums
  model: Pick<CatalogueModel, 'memoryGB' | 'sizeGB'>
  machine: Omit<MachineSnapshot, 'appVersion'>   // speed may be null
  modelOnDiskGB: number                           // modelOnDiskGB() in disk.ts: this model already on disk, in the catalogue's GB
  sameNetwork: boolean | null                     // lan: null while scanning; ignored for internet
  speedError?: boolean                            // true when the speed test failed: speed rows read "Couldn't test"
  scanError?: boolean                             // lan: true when the LAN scan failed: Same network reads "Couldn't test"
}
export interface CheckRow {
  id: CheckId; group: CheckGroup; reqGroup: ReqGroup | null
  label: string; short: string
  value: string; detail: string | null; minimum: string
  status: CheckStatus; gap: string | null
}
export interface Evaluation {
  rows: CheckRow[]
  checks: Partial<Record<CheckId, { value: string; minimum: string; pass: boolean }>>
  allPass: boolean; failed: CheckRow[]; unknown: CheckRow[]
}

export const GROUP_TITLES: Record<CheckGroup, string> = { network: 'Network', hardware: 'Hardware', speed: 'Internet speed' }

const OS_NAMES: Record<OsFamily, string> = { macos: 'macOS', windows: 'Windows', linux: 'Linux' }
/** Whole when whole, else one decimal: 27 → '27', 19.2 → '19.2', 0.30000000000000004 → '0.3'. */
export function gbText(x: number): string {
  const t = tenths(x)
  return Number.isInteger(t) ? String(t) : t.toFixed(1)
}
export function osName(f: OsFamily): string {
  return OS_NAMES[f]
}
/** ['macOS'] → 'macOS'; ['macOS', 'Windows'] → 'macOS or Windows'; three → 'macOS, Windows or Linux'. */
export function orList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`
}

const OS_ORDER: OsFamily[] = ['macos', 'windows', 'linux']
const cores = (n: number) => `${n} ${n === 1 ? 'core' : 'cores'}`
const gb = (x: number) => `${gbText(x)} GB`
const mbps = (x: number) => `${gbText(x)} Mbps`
const ms = (x: number) => `${gbText(x)} ms`

// `pass` is null while the row can't be decided yet; `gap` is kept only when the row fails.
type Draft = Omit<CheckRow, 'status' | 'gap'> & { pass: boolean | null; gap: string }

function finish({ pass, gap, ...row }: Draft): CheckRow {
  const status: CheckStatus = pass === null ? 'unknown' : pass ? 'pass' : 'fail'
  return { ...row, status, gap: status === 'fail' ? gap : null }
}

export function evaluateChecks(input: CheckInput): Evaluation {
  const { minimums: min, model, machine: m, modelOnDiskGB } = input
  const internet = input.network === 'internet'
  const splitInternet = internet && input.layout === 'split'
  const vram = m.vramGB !== null && m.vramGB > 0 ? m.vramGB : null
  const drafts: Draft[] = []

  if (!internet) {
    drafts.push({
      id: 'same-network', group: 'network', reqGroup: null, label: 'Same network', short: 'network',
      value: input.sameNetwork !== null ? (m.networkName ?? 'This network') : input.scanError ? 'Couldn’t test' : 'Looking…',
      detail: null,
      minimum: 'Loom’s network', pass: input.sameNetwork,
      gap: 'No machine from this loom is online on this network.',
    })
  }
  drafts.push({
    id: 'cpu', group: 'hardware', reqGroup: 'cpu', label: 'CPU', short: 'CPU',
    value: cores(m.cpuCores), detail: m.cpuModel, minimum: cores(min.cpuCores),
    pass: m.cpuCores >= min.cpuCores, gap: `${cores(min.cpuCores - m.cpuCores)} short`,
  })
  const needVram = min.vramGB ?? 0
  drafts.push({
    id: 'gpu', group: 'hardware', reqGroup: 'gpu', label: 'GPU', short: 'GPU',
    value: vram === null ? 'None' : `${gb(vram)} VRAM`, detail: vram === null ? null : m.gpuModel,
    minimum: min.gpu === 'none' ? 'Not required' : min.gpu === 'any' ? 'Any GPU' : `${gb(needVram)} VRAM`,
    pass: min.gpu === 'none' || (vram !== null && (min.gpu === 'any' || gte(vram, needVram))),
    gap: vram === null ? 'No GPU found' : `${gb(needVram - vram)} short`,
  })
  drafts.push({
    id: 'ram', group: 'hardware', reqGroup: 'ram', label: 'RAM', short: 'RAM',
    value: gb(m.ramGB), detail: m.unifiedMemory ? 'Unified memory' : null, minimum: gb(min.ramGB),
    pass: gte(m.ramGB, min.ramGB), gap: `${gb(min.ramGB - m.ramGB)} short`,
  })
  if (internet && !splitInternet) {
    const usable = m.usableModelMemoryGB
    drafts.push({
      id: 'whole-model', group: 'hardware', reqGroup: 'ram', label: 'Holds whole model', short: 'whole model',
      value: gb(usable), detail: m.unifiedMemory ? '75% of memory' : vram !== null ? 'GPU memory' : '60% of RAM',
      minimum: gb(model.memoryGB), pass: gte(usable, model.memoryGB), gap: `${gb(model.memoryGB - usable)} short`,
    })
  }
  drafts.push({
    id: 'os', group: 'hardware', reqGroup: 'os', label: 'Operating system', short: 'OS',
    value: m.osVersion, detail: null, minimum: orList(OS_ORDER.filter((f) => min.os.includes(f)).map(osName)),
    pass: min.os.includes(m.os), gap: 'Not supported',
  })
  const onDisk = m.freeDiskGB + modelOnDiskGB
  const diskNeedGB = splitInternet ? model.sizeGB + Math.min(model.sizeGB, m.usableModelMemoryGB) : model.sizeGB
  drafts.push({
    id: 'disk', group: 'hardware', reqGroup: null, label: 'Disk', short: 'disk',
    value: `${gb(m.freeDiskGB)} free`, detail: tenths(modelOnDiskGB) > 0 ? `${gb(modelOnDiskGB)} already here` : null,
    minimum: gb(diskNeedGB), pass: gte(onDisk, diskNeedGB), gap: `${gb(diskNeedGB - onDisk)} short`,
  })
  if (internet) {
    const s = m.speed
    const untested = input.speedError ? 'Couldn’t test' : 'Not tested'
    const rate = (id: 'down' | 'up', label: string, have: number | undefined, need: number): Draft => ({
      id, group: 'speed', reqGroup: 'net', label, short: label.toLowerCase(),
      value: have === undefined ? untested : mbps(have), detail: null, minimum: mbps(need),
      pass: have === undefined ? null : gte(have, need), gap: `${mbps(need - (have ?? 0))} short`,
    })
    if (min.downMbps !== null) drafts.push(rate('down', 'Download', s?.downMbps, min.downMbps))
    if (min.upMbps !== null) drafts.push(rate('up', 'Upload', s?.upMbps, min.upMbps))
    if (min.latencyMs !== null) {
      drafts.push({
        id: 'latency', group: 'speed', reqGroup: 'net', label: 'Latency', short: 'latency',
        value: s ? ms(s.latencyMs) : untested, detail: null, minimum: `${ms(min.latencyMs)} or less`,
        pass: s ? gte(min.latencyMs, s.latencyMs) : null, gap: `${ms((s?.latencyMs ?? 0) - min.latencyMs)} over`,
      })
    }
  }

  const rows = drafts.map(finish)
  const checks: Evaluation['checks'] = {}
  for (const r of rows) checks[r.id] = { value: r.value, minimum: r.minimum, pass: r.status === 'pass' }
  return {
    rows, checks,
    allPass: rows.every((r) => r.status === 'pass'),
    failed: rows.filter((r) => r.status === 'fail'),
    unknown: rows.filter((r) => r.status === 'unknown'),
  }
}

export type CardKind = 'member' | 'requested' | 'below' | 'full' | 'unknown' | 'qualify'
export interface CardState { kind: CardKind; text: string; shortGroups: ReqGroup[] }

const card = (kind: CardKind, text: string): CardState => ({ kind, text, shortGroups: [] })

export function cardState(a: {
  evaluation: Evaluation | null; role: 'owner' | 'member' | null
  request: Pick<JoinRequestDoc, 'status'> | null; memberCount: number; cap: number
}): CardState {
  if (a.role) return card('member', a.role === 'owner' ? 'You own this' : 'You’re a member')
  if (a.request?.status === 'pending') return card('requested', 'Requested')
  const failed = a.evaluation?.failed ?? []
  if (failed.length > 0) {
    const shortGroups: ReqGroup[] = []
    for (const r of failed) if (r.reqGroup !== null && !shortGroups.includes(r.reqGroup)) shortGroups.push(r.reqGroup)
    return { kind: 'below', text: `Below minimum: ${failed.map((r) => r.short).join(', ')}`, shortGroups }
  }
  if (a.memberCount >= a.cap) return card('full', 'Full')
  if (a.evaluation === null) return card('unknown', 'Checking this machine')
  if (a.evaluation.unknown.length > 0) return card('unknown', 'Speed not tested')
  return card('qualify', 'You qualify')
}

/** Non-null with no failed and no unknown rows; membership and Full don't matter, as in the mockup. */
export function qualifies(e: Evaluation | null): boolean {
  return e !== null && e.failed.length === 0 && e.unknown.length === 0
}
