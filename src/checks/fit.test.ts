import { Timestamp } from 'firebase/firestore'
import { describe, expect, it } from 'vitest'
import type { CheckId } from '../data/types'
import { cardFor, evaluateFit, needsMemory } from './fit'
import type { FitEvaluation, FitInput } from './fit'

type Machine = FitInput['machine']

const at = Timestamp.fromMillis(0)
const apple36: Machine = {
  machineId: 'm-apple', name: 'Mira’s MacBook Pro', os: 'macos', osVersion: 'macOS 15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12, gpuModel: 'Apple M3 Pro', vramGB: 27, unifiedMemory: true,
  ramGB: 36, usableModelMemoryGB: 27, freeDiskGB: 412, networkId: 'net-home', networkName: null,
  speed: { downMbps: 480, upMbps: 42, latencyMs: 18, at },
}
const cpu16: Machine = {
  machineId: 'm-cpu', name: 'Box', os: 'linux', osVersion: 'Ubuntu 24.04',
  cpuModel: 'Intel Core i7-8700', cpuCores: 8, gpuModel: null, vramGB: null, unifiedMemory: false,
  ramGB: 16, usableModelMemoryGB: 9.6, freeDiskGB: 200, networkId: 'net-home', networkName: null,
  speed: null,
}
const small = { memoryGB: 22.2, sizeGB: 19 }
const big = { memoryGB: 38, sizeGB: 34.8 }

const base: FitInput = {
  network: 'internet', layout: 'split', model: small, machine: apple36, modelOnDiskGB: 0, sameNetwork: null, giveGB: 1,
}
const splitInternet = (over: Partial<FitInput> = {}) => evaluateFit({ ...base, ...over })
const copies = (over: Partial<FitInput> = {}) => evaluateFit({ ...base, layout: 'copies', model: big, ...over })
const lan = (over: Partial<FitInput> = {}) => evaluateFit({ ...base, network: 'lan', sameNetwork: true, ...over })

const row = (e: FitEvaluation, id: CheckId) => {
  const r = e.rows.find((x) => x.id === id)
  if (!r) throw new Error(`no ${id} row`)
  return r
}
const ids = (e: FitEvaluation) => e.rows.map((r) => r.id)
const fitIds = (e: FitEvaluation) => e.rows.filter((r) => r.group === 'fit').map((r) => r.id)

describe('evaluateFit', () => {
  it('keeps today’s row order, for the reveal', () => {
    expect(ids(lan())).toEqual(['same-network', 'cpu', 'gpu', 'ram', 'os', 'disk'])
    expect(ids(copies())).toEqual(['cpu', 'gpu', 'ram', 'whole-model', 'os', 'disk', 'down', 'up', 'latency'])
    expect(ids(splitInternet())).toEqual(['cpu', 'gpu', 'ram', 'os', 'disk', 'down', 'up', 'latency'])
  })

  it('fit rows are same-network, whole-model on copies, disk, and only they carry checks', () => {
    expect(fitIds(lan())).toEqual(['same-network', 'disk'])
    expect(fitIds(copies())).toEqual(['whole-model', 'disk'])
    expect(fitIds(splitInternet())).toEqual(['disk'])
    expect(Object.keys(lan().checks)).toEqual(['same-network', 'disk'])
    expect(Object.keys(copies().checks)).toEqual(['whole-model', 'disk'])
    expect(Object.keys(splitInternet().checks)).toEqual(['disk'])
  })

  it('hardware rows read measured and never fail', () => {
    const tiny: Machine = { ...cpu16, cpuCores: 1, ramGB: 1, usableModelMemoryGB: 0.6 }
    const e = splitInternet({ machine: tiny })
    for (const id of ['cpu', 'gpu', 'ram', 'os'] as const) {
      expect(row(e, id)).toMatchObject({ group: 'hardware', status: 'measured', need: null, gap: null })
    }
    expect(row(e, 'cpu')).toMatchObject({ label: 'CPU', value: '1 core', detail: 'Intel Core i7-8700' })
    expect(row(e, 'gpu')).toMatchObject({ label: 'GPU', value: 'None', detail: null })
    expect(row(e, 'ram')).toMatchObject({ label: 'RAM', value: '1 GB', detail: null })
    expect(row(e, 'os')).toMatchObject({ label: 'Operating system', value: 'Ubuntu 24.04', detail: null })
    expect(e.failed).toEqual([])
  })

  it('names the GPU, its VRAM and unified memory', () => {
    const e = splitInternet()
    expect(row(e, 'cpu').value).toBe('12 cores')
    expect(row(e, 'gpu')).toMatchObject({ value: '27 GB VRAM', detail: 'Apple M3 Pro' })
    expect(row(e, 'ram')).toMatchObject({ value: '36 GB', detail: 'Unified memory' })
  })

  it('a GPU with 0 GB of VRAM reads as none', () => {
    expect(row(splitInternet({ machine: { ...apple36, vramGB: 0 } }), 'gpu')).toMatchObject({ value: 'None', detail: null })
  })

  it('speed rows read Measured, or untested with "Couldn’t test" when speedError, never fail', () => {
    const measured = splitInternet()
    expect(row(measured, 'down')).toMatchObject({ group: 'speed', label: 'Download', value: '480 Mbps', status: 'measured', need: null, gap: null })
    expect(row(measured, 'up')).toMatchObject({ group: 'speed', label: 'Upload', value: '42 Mbps', status: 'measured', need: null, gap: null })
    expect(row(measured, 'latency')).toMatchObject({ group: 'speed', label: 'Latency', value: '18 ms', status: 'measured', need: null, gap: null })

    const failed = splitInternet({ machine: cpu16, speedError: true })
    for (const id of ['down', 'up', 'latency'] as const) {
      expect(row(failed, id)).toMatchObject({ value: 'Couldn’t test', status: 'untested', gap: null })
    }

    const slow: Machine = { ...apple36, speed: { downMbps: 0.1, upMbps: 0.1, latencyMs: 9000, at } }
    expect(splitInternet({ machine: slow }).failed).toEqual([])
    expect(row(splitInternet({ machine: slow }), 'latency')).toMatchObject({ value: '9000 ms', status: 'measured' })
  })

  it('speed rows read "Not tested" while no test has run and no error came back', () => {
    const e = splitInternet({ machine: cpu16 })
    for (const id of ['down', 'up', 'latency'] as const) {
      expect(row(e, id)).toMatchObject({ value: 'Not tested', status: 'untested', gap: null })
    }
  })

  it('disk detail reads "Needs 38 GB: the model and its layer cache" at give 19 on split internet', () => {
    expect(row(splitInternet({ giveGB: 19 }), 'disk')).toMatchObject({
      group: 'fit', label: 'Disk', value: '412 GB free',
      detail: 'Needs 38 GB: the model and its layer cache', need: '38 GB', status: 'pass', gap: null,
    })
  })

  it('the disk follows the give, and the cache stops at the file', () => {
    expect(row(splitInternet({ giveGB: 1 }), 'disk')).toMatchObject({ detail: 'Needs 20 GB: the model and its layer cache', need: '20 GB' })
    expect(row(splitInternet({ giveGB: 30 }), 'disk')).toMatchObject({ detail: 'Needs 38 GB: the model and its layer cache', need: '38 GB' })
  })

  it('a lan disk holds the layer cache too', () => {
    expect(row(lan({ giveGB: 19 }), 'disk')).toMatchObject({ detail: 'Needs 38 GB: the model and its layer cache', need: '38 GB' })
  })

  it('a copies disk needs the file alone, whatever the give', () => {
    expect(row(copies({ giveGB: 19 }), 'disk')).toMatchObject({ detail: 'Needs 34.8 GB', need: '34.8 GB' })
  })

  it('a short disk fails with its gap', () => {
    const e = splitInternet({ machine: { ...apple36, freeDiskGB: 8 } })
    expect(row(e, 'disk')).toMatchObject({ value: '8 GB free', status: 'fail', gap: '12 GB short' })
    expect(e.failed.map((r) => r.id)).toEqual(['disk'])
    expect(e.allPass).toBe(false)
  })

  it('counts the model already here toward the disk', () => {
    const e = lan({ machine: { ...apple36, freeDiskGB: 1.1 }, modelOnDiskGB: 19 })
    expect(row(e, 'disk')).toMatchObject({ value: '1.1 GB free', detail: 'Needs 20 GB: the model and its layer cache', status: 'pass', gap: null })
  })

  it('checks.minimum holds the need string', () => {
    expect(splitInternet({ giveGB: 19 }).checks.disk).toEqual({ value: '412 GB free', minimum: '38 GB', pass: true })
    expect(copies().checks['whole-model']).toEqual({ value: '27 GB', minimum: '38 GB', pass: false })
    expect(lan().checks['same-network']).toEqual({ value: 'This network', minimum: 'Loom’s network', pass: true })
  })

  it('whole-model on 27 vs 38: "11 GB short", detail "What the GPU can use. A copy takes 38 GB."', () => {
    const e = copies()
    expect(row(e, 'whole-model')).toMatchObject({
      group: 'fit', label: 'Holds whole model', value: '27 GB',
      detail: 'What the GPU can use. A copy takes 38 GB.', need: '38 GB', status: 'fail', gap: '11 GB short',
    })
    expect(e.failed.map((r) => r.id)).toEqual(['whole-model'])
  })

  it('with no GPU, detail "What the CPU can use. A copy takes 38 GB."', () => {
    expect(row(copies({ machine: cpu16 }), 'whole-model').detail).toBe('What the CPU can use. A copy takes 38 GB.')
  })

  it('whole-model passes at the model’s memory, in tenths, with no gap', () => {
    const e = copies({ model: { memoryGB: 27, sizeGB: 20 } })
    expect(row(e, 'whole-model')).toMatchObject({ status: 'pass', gap: null })
  })

  it('same-network reads the scan: looking, couldn’t test, passed, failed', () => {
    expect(row(lan({ sameNetwork: null }), 'same-network')).toMatchObject({
      group: 'fit', label: 'Same network', value: 'Looking…', detail: null, need: 'Loom’s network', status: 'unknown', gap: null,
    })
    expect(row(lan({ sameNetwork: null, scanError: true }), 'same-network')).toMatchObject({ value: 'Couldn’t test', status: 'unknown', gap: null })
    expect(row(lan({ sameNetwork: true }), 'same-network')).toMatchObject({ value: 'This network', status: 'pass', gap: null })
    expect(row(lan({ sameNetwork: true, machine: { ...apple36, networkName: 'Home-5G' } }), 'same-network').value).toBe('Home-5G')
    expect(row(lan({ sameNetwork: false }), 'same-network')).toMatchObject({
      status: 'fail', gap: 'No machine from this loom is online on this network.',
    })
  })

  it('allPass true with hardware measured and speed untested', () => {
    const e = splitInternet({ machine: cpu16, speedError: true })
    expect(e.allPass).toBe(true)
    expect(e.failed).toEqual([])
    expect(e.unknown).toEqual([])
  })

  it('allPass, failed and unknown read only fit rows', () => {
    const looking = lan({ sameNetwork: null })
    expect(looking.allPass).toBe(false)
    expect(looking.unknown.map((r) => r.id)).toEqual(['same-network'])
    expect(looking.failed).toEqual([])
    const untested = splitInternet({ machine: cpu16 })
    expect(untested.unknown).toEqual([])
  })

  it('a row not yet passed carries pass: false in checks', () => {
    expect(lan({ sameNetwork: null }).checks['same-network']?.pass).toBe(false)
  })
})

describe('needsMemory', () => {
  const short = { layout: 'split', memberCount: 2, cap: 5, givenTotalTenths: 140 } as const

  it('needsMemory false on copies, false at cap, false when given reaches model', () => {
    expect(needsMemory({ ...short, layout: 'copies' }, small)).toBe(false)
    expect(needsMemory({ ...short, memberCount: 5 }, small)).toBe(false)
    expect(needsMemory({ ...short, givenTotalTenths: 222 }, small)).toBe(false)
    expect(needsMemory({ ...short, givenTotalTenths: 360 }, small)).toBe(false)
  })

  it('true on a split loom with a free seat that is short', () => {
    expect(needsMemory(short, small)).toBe(true)
    expect(needsMemory({ ...short, givenTotalTenths: 221 }, small)).toBe(true)
  })

  it('a missing total reads as 0', () => {
    expect(needsMemory({ layout: 'split', memberCount: 1, cap: 5 }, small)).toBe(true)
  })
})

describe('cardFor', () => {
  const splitLoom = { layout: 'split', memberCount: 2, cap: 5, givenTotalTenths: 140 } as const
  const copiesLoom = { layout: 'copies', memberCount: 2, cap: 5 } as const
  const fullShort = { ...splitLoom, memberCount: 5, givenTotalTenths: 201 }
  const fullEnough = { ...splitLoom, memberCount: 5, givenTotalTenths: 222 }
  const passes = splitInternet()
  const noDisk = splitInternet({ machine: { ...apple36, freeDiskGB: 8 } })
  type CardInput = Parameters<typeof cardFor>[0]
  const open: CardInput = { loom: splitLoom, model: small, role: null, request: null, limitGB: 27, freeNowGB: 3.7, evaluation: passes }
  const card = (over: Partial<CardInput>) => cardFor({ ...open, ...over })
  const pending = { status: 'pending' } as const
  const checking = { kind: 'little-free', text: 'Checking this machine', action: 'join' }

  it.each<[string, Partial<CardInput>, ReturnType<typeof cardFor>]>([
    ['member', { role: 'member' }, { kind: 'member', text: 'You’re a member', action: 'open' }],
    ['owner', { role: 'owner' }, { kind: 'member', text: 'You own this', action: 'open' }],
    ['request sent', { request: pending }, { kind: 'requested', text: 'Request sent', action: 'view' }],
    ['won’t fit', { loom: copiesLoom, model: big }, { kind: 'no-fit', text: 'A full copy won’t fit', action: 'why' }],
    ['not enough disk', { evaluation: noDisk }, { kind: 'no-disk', text: 'Not enough disk', action: 'why' }],
    ['full and short', { loom: fullShort }, { kind: 'full', text: 'Full, 2.1 GB short', action: null }],
    ['full with enough', { loom: fullEnough }, { kind: 'full', text: 'Full', action: null }],
    ['full copies', { loom: { ...copiesLoom, memberCount: 5 }, model: { memoryGB: 10.6 } }, { kind: 'full', text: 'Full', action: null }],
    ['free', {}, { kind: 'free', text: 'You have 3.7 GB free', action: 'join' }],
    ['little free', { freeNowGB: 0.9 }, { kind: 'little-free', text: 'Less than 1 GB free', action: 'join' }],
    ['a full copy fits', { loom: copiesLoom, model: { memoryGB: 10.6 } }, { kind: 'fits', text: 'A full copy fits', action: 'join' }],
  ])('%s', (_name, over, want) => {
    expect(card(over)).toEqual(want)
  })

  it('priority member > requested > no-fit > no-disk > full > fits', () => {
    const fullCopies = { ...copiesLoom, memberCount: 5 }
    const all = { loom: fullCopies, model: big, evaluation: noDisk }
    expect(card({ ...all, role: 'member', request: pending }).kind).toBe('member')
    expect(card({ ...all, request: pending }).kind).toBe('requested')
    expect(card(all).kind).toBe('no-fit')
    expect(card({ ...all, model: { memoryGB: 10.6 } }).kind).toBe('no-disk')
    expect(card({ ...all, model: { memoryGB: 10.6 }, evaluation: passes }).kind).toBe('full')
    expect(card({ loom: { ...copiesLoom }, model: { memoryGB: 10.6 } }).kind).toBe('fits')
  })

  it('only the disk row reads as no disk', () => {
    expect(card({ evaluation: lan({ sameNetwork: false }) }).kind).toBe('free')
  })

  it('only a pending request is a sent one', () => {
    expect(card({ request: { status: 'declined' } }).kind).toBe('free')
    expect(card({ request: { status: 'withdrawn' } }).kind).toBe('free')
    expect(card({ request: { status: 'approved' } }).kind).toBe('free')
  })

  it.each<[string, Partial<CardInput>]>([
    ['limitGB', { limitGB: null }],
    ['freeNowGB', { freeNowGB: null }],
    ['evaluation', { evaluation: null }],
  ])('%s null reads "Checking this machine" with Join, past member, requested and full', (_name, unknown) => {
    expect(card(unknown)).toEqual(checking)
    expect(card({ ...unknown, loom: copiesLoom, model: big })).toEqual(checking)
    expect(card({ ...unknown, evaluation: unknown.evaluation === null ? null : noDisk })).toEqual(checking)
    expect(card({ ...unknown, role: 'owner' }).kind).toBe('member')
    expect(card({ ...unknown, request: pending }).kind).toBe('requested')
    expect(card({ ...unknown, loom: fullShort })).toEqual({ kind: 'full', text: 'Full, 2.1 GB short', action: null })
  })

  it('a full copy is judged by the limit, in tenths', () => {
    const copy = { loom: copiesLoom }
    expect(card({ ...copy, limitGB: 27, model: { memoryGB: 27.4 } }).kind).toBe('no-fit')
    expect(card({ ...copy, limitGB: 7.3, model: { memoryGB: 7.3 } }).kind).toBe('fits')
  })

  it('a split loom never reads as a full copy that won’t fit', () => {
    expect(card({ model: big, limitGB: 27 }).kind).toBe('free')
  })

  it('a copy that fits ignores what’s free now', () => {
    expect(card({ loom: copiesLoom, model: { memoryGB: 10.6 }, freeNowGB: 0 }).kind).toBe('fits')
  })

  it('free starts at exactly 1 GB and the pill below it keeps Join', () => {
    expect(card({ freeNowGB: 1 })).toEqual({ kind: 'free', text: 'You have 1 GB free', action: 'join' })
    expect(card({ freeNowGB: 0 })).toEqual({ kind: 'little-free', text: 'Less than 1 GB free', action: 'join' })
  })

  it('a full split loom with no total reads the whole model short', () => {
    expect(card({ loom: { layout: 'split', memberCount: 5, cap: 5 } }).text).toBe('Full, 22.2 GB short')
  })

  it('a loom given past its model is full, not short', () => {
    expect(card({ loom: { ...fullEnough, givenTotalTenths: 360 } }).text).toBe('Full')
  })
})
