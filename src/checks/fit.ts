// Turns a machine, a loom and what this person gives into the join check's rows and a Discover card.
// Only `fit` rows can block; the rest are for the owner to see. Pure: no IPC, no Firebase, no clock.
import type { CatalogueModel } from '../catalogue/catalogue'
import type { CheckId, JoinRequestDoc, Layout, Loom, MachineSnapshot, NetworkMode } from '../data/types'
import { computeName, diskNeedGB, fullCopyFits } from './give'
import { gte, tenths } from './memory'
import { gbText } from './text'

export type FitStatus = 'pass' | 'fail' | 'unknown' | 'measured' | 'untested'
export type FitGroup = 'fit' | 'hardware' | 'speed'
export interface FitInput {
  network: NetworkMode
  layout: Layout
  model: Pick<CatalogueModel, 'memoryGB' | 'sizeGB'>
  machine: Omit<MachineSnapshot, 'appVersion'>   // speed may be null
  modelOnDiskGB: number                           // modelOnDiskGB() in disk.ts: this model already on disk, in the catalogue's GB
  sameNetwork: boolean | null                     // lan: null while scanning; ignored for internet
  speedError?: boolean                            // true when the speed test failed: speed rows read "Couldn't test"
  scanError?: boolean                             // lan: true when the LAN scan failed: Same network reads "Couldn't test"
  giveGB: number                                  // split internet: the disk also holds the layer cache for this much
}
export interface FitRow {
  id: CheckId; group: FitGroup
  label: string
  value: string; detail: string | null; need: string | null
  status: FitStatus; gap: string | null
}
export interface FitEvaluation {
  rows: FitRow[]
  checks: JoinRequestDoc['checks']
  allPass: boolean; failed: FitRow[]; unknown: FitRow[]
}

export type CardKind = 'member' | 'requested' | 'no-fit' | 'no-disk' | 'full' | 'free' | 'little-free' | 'fits'
export type CardAction = 'open' | 'view' | 'why' | 'join'
export type CardView = { kind: CardKind; text: string; action: CardAction | null }

/** Under this a person can't give anything: Discover says so, and Join stays for the join check to explain. */
const LITTLE_FREE_GB = 1

const cores = (n: number) => `${n} ${n === 1 ? 'core' : 'cores'}`
const gb = (x: number) => `${gbText(x)} GB`
const mbps = (x: number) => `${gbText(x)} Mbps`
const ms = (x: number) => `${gbText(x)} ms`

// `pass` is null while the row can't be decided yet; `gap` is kept only when the row fails.
type FitDraft = Pick<FitRow, 'id' | 'label' | 'value' | 'detail'> & { need: string; pass: boolean | null; gap: string }

function fit({ pass, gap, ...row }: FitDraft): FitRow {
  const status: FitStatus = pass === null ? 'unknown' : pass ? 'pass' : 'fail'
  return { ...row, group: 'fit', status, gap: status === 'fail' ? gap : null }
}

/** A row the owner reads: it asks for nothing, so it has no need and can't fail. */
function shown(group: 'hardware' | 'speed', id: CheckId, label: string, value: string, detail: string | null, status: 'measured' | 'untested'): FitRow {
  return { id, group, label, value, detail, need: null, status, gap: null }
}

export function evaluateFit(input: FitInput): FitEvaluation {
  const { model, machine: m, modelOnDiskGB } = input
  const internet = input.network === 'internet'
  const vram = m.vramGB !== null && m.vramGB > 0 ? m.vramGB : null
  const hardware = (id: CheckId, label: string, value: string, detail: string | null) => shown('hardware', id, label, value, detail, 'measured')
  const rows: FitRow[] = []

  if (!internet) {
    rows.push(fit({
      id: 'same-network', label: 'Same network',
      value: input.sameNetwork !== null ? (m.networkName ?? 'This network') : input.scanError ? 'Couldn’t test' : 'Looking…',
      detail: null, need: 'Loom’s network', pass: input.sameNetwork,
      gap: 'No machine from this loom is online on this network.',
    }))
  }
  rows.push(hardware('cpu', 'CPU', cores(m.cpuCores), m.cpuModel))
  rows.push(hardware('gpu', 'GPU', vram === null ? 'None' : `${gb(vram)} VRAM`, vram === null ? null : m.gpuModel))
  rows.push(hardware('ram', 'RAM', gb(m.ramGB), m.unifiedMemory ? 'Unified memory' : null))
  if (input.layout === 'copies') {
    const usable = m.usableModelMemoryGB
    const need = gb(model.memoryGB)
    rows.push(fit({
      id: 'whole-model', label: 'Holds whole model',
      value: gb(usable), detail: `What the ${computeName(m)} can use. A copy takes ${need}.`,
      need, pass: gte(usable, model.memoryGB), gap: `${gb(model.memoryGB - usable)} short`,
    }))
  }
  rows.push(hardware('os', 'Operating system', m.osVersion, null))
  const onDisk = m.freeDiskGB + modelOnDiskGB
  const diskNeed = diskNeedGB({ network: input.network, layout: input.layout, sizeGB: model.sizeGB }, input.giveGB)
  const holdsCache = internet && input.layout === 'split'
  rows.push(fit({
    id: 'disk', label: 'Disk',
    value: `${gb(m.freeDiskGB)} free`, detail: `Needs ${gb(diskNeed)}${holdsCache ? ': the model and its layer cache' : ''}`,
    need: gb(diskNeed), pass: gte(onDisk, diskNeed), gap: `${gb(diskNeed - onDisk)} short`,
  }))
  if (internet) {
    const s = m.speed
    const untested = input.speedError ? 'Couldn’t test' : 'Not tested'
    const status = s ? 'measured' : 'untested'
    rows.push(shown('speed', 'down', 'Download', s ? mbps(s.downMbps) : untested, null, status))
    rows.push(shown('speed', 'up', 'Upload', s ? mbps(s.upMbps) : untested, null, status))
    rows.push(shown('speed', 'latency', 'Latency', s ? ms(s.latencyMs) : untested, null, status))
  }

  // Only fit rows decide: hardware reads `measured` and speed `untested`, neither of which is a pass.
  const fitRows = rows.filter((r) => r.group === 'fit')
  const checks: FitEvaluation['checks'] = {}
  for (const r of fitRows) checks[r.id] = { value: r.value, minimum: r.need ?? '', pass: r.status === 'pass' }
  return {
    rows, checks,
    allPass: fitRows.every((r) => r.status === 'pass'),
    failed: fitRows.filter((r) => r.status === 'fail'),
    unknown: fitRows.filter((r) => r.status === 'unknown'),
  }
}

type LoomFit = Pick<Loom, 'layout' | 'memberCount' | 'cap' | 'givenTotalTenths'>

const givenGB = (loom: LoomFit) => (loom.givenTotalTenths ?? 0) / 10

/** A split loom with a free seat that doesn't cover its model yet. Copies have no total to reach. */
export function needsMemory(loom: LoomFit, model: Pick<CatalogueModel, 'memoryGB'>): boolean {
  return loom.layout === 'split' && loom.memberCount < loom.cap && !gte(givenGB(loom), model.memoryGB)
}

export function cardFor(a: {
  loom: LoomFit; model: Pick<CatalogueModel, 'memoryGB'>
  role: 'owner' | 'member' | null; request: Pick<JoinRequestDoc, 'status'> | null
  limitGB: number | null; freeNowGB: number | null; evaluation: FitEvaluation | null
}): CardView {
  const { loom, model, limitGB, freeNowGB, evaluation } = a
  if (a.role) return { kind: 'member', text: a.role === 'owner' ? 'You own this' : 'You’re a member', action: 'open' }
  if (a.request?.status === 'pending') return { kind: 'requested', text: 'Request sent', action: 'view' }
  const copies = loom.layout === 'copies'
  // What the machine can do comes first, but a full loom is known from the loom alone, with nothing probed yet.
  const probed = limitGB !== null && freeNowGB !== null && evaluation !== null
  if (probed && copies && !fullCopyFits(limitGB, model.memoryGB)) return { kind: 'no-fit', text: 'A full copy won’t fit', action: 'why' }
  if (probed && evaluation.failed.some((r) => r.id === 'disk')) return { kind: 'no-disk', text: 'Not enough disk', action: 'why' }
  if (loom.memberCount >= loom.cap) {
    const short = copies ? 0 : tenths(model.memoryGB - givenGB(loom))
    return { kind: 'full', text: short > 0 ? `Full, ${gbText(short)} GB short` : 'Full', action: null }
  }
  // The steel pill: nothing has passed yet, so `fits` would claim too much.
  if (!probed) return { kind: 'little-free', text: 'Checking this machine', action: 'join' }
  if (copies) return { kind: 'fits', text: 'A full copy fits', action: 'join' }
  return gte(freeNowGB, LITTLE_FREE_GB)
    ? { kind: 'free', text: `You have ${gbText(freeNowGB)} GB free`, action: 'join' }
    : { kind: 'little-free', text: 'Less than 1 GB free', action: 'join' }
}
