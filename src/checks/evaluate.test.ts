import { Timestamp } from 'firebase/firestore'
import { describe, expect, it } from 'vitest'
import type { CheckId, Minimums } from '../data/types'
import { cardState, evaluateChecks, gbText, GROUP_TITLES, orList, osName, qualifies } from './evaluate'
import type { CheckInput, Evaluation } from './evaluate'
import { usableModelMemoryGB } from './memory'

type Machine = CheckInput['machine']

const at = Timestamp.fromMillis(0)
const apple36: Machine = {
  machineId: 'm-apple', name: 'Mira’s MacBook Pro', os: 'macos', osVersion: 'macOS 15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12, gpuModel: 'Apple M3 Pro GPU', vramGB: 27, unifiedMemory: true,
  ramGB: 36, usableModelMemoryGB: 27, freeDiskGB: 412, networkId: 'net-home', networkName: 'Home-5G',
  speed: { downMbps: 480, upMbps: 42, latencyMs: 18, at },
}
const nvidia: Machine = {
  machineId: 'm-nvidia', name: 'Tower', os: 'windows', osVersion: 'Windows 11',
  cpuModel: 'AMD Ryzen 9 7950X', cpuCores: 16, gpuModel: 'NVIDIA GeForce RTX 4090', vramGB: 24, unifiedMemory: false,
  ramGB: 64, usableModelMemoryGB: 24, freeDiskGB: 900, networkId: 'net-home', networkName: null,
  speed: { downMbps: 300, upMbps: 50, latencyMs: 25, at },
}
const cpu16: Machine = {
  machineId: 'm-cpu', name: 'Box', os: 'linux', osVersion: 'Ubuntu 24.04',
  cpuModel: 'Intel Core i7-8700', cpuCores: 8, gpuModel: null, vramGB: null, unifiedMemory: false,
  ramGB: 16, usableModelMemoryGB: 9.6, freeDiskGB: 200, networkId: 'net-home', networkName: null,
  speed: { downMbps: 200, upMbps: 30, latencyMs: 40, at },
}
const internetMin: Minimums = {
  cpuCores: 8, gpu: 'vram', vramGB: 16, ramGB: 32, os: ['macos', 'windows', 'linux'],
  downMbps: 100, upMbps: 20, latencyMs: 100,
}
const lanMin: Minimums = { ...internetMin, downMbps: null, upMbps: null, latencyMs: null }
const model = { memoryGB: 27, sizeGB: 20 }

const internet = (machine: Machine, over: Partial<CheckInput> = {}) =>
  evaluateChecks({ network: 'internet', layout: 'copies', minimums: internetMin, model, machine, modelOnDiskGB: 0, sameNetwork: null, ...over })
const lan = (machine: Machine, sameNetwork: boolean | null, over: Partial<CheckInput> = {}) =>
  evaluateChecks({ network: 'lan', layout: 'split', minimums: lanMin, model, machine, modelOnDiskGB: 0, sameNetwork, ...over })
const split = (machine: Machine, over: Partial<CheckInput> = {}) =>
  evaluateChecks({ network: 'internet', layout: 'split', minimums: internetMin, model, machine, modelOnDiskGB: 0, sameNetwork: null, ...over })
const mins = (patch: Partial<Minimums>) => ({ ...internetMin, ...patch })
const ids = (e: Evaluation) => e.rows.map((r) => r.id)
const row = (e: Evaluation, id: CheckId) => {
  const r = e.rows.find((x) => x.id === id)
  if (!r) throw new Error(`no ${id} row`)
  return r
}
const speed = (s: Partial<NonNullable<Machine['speed']>>) => ({ ...apple36, speed: { ...apple36.speed!, ...s } })

describe('rows', () => {
  it('orders internet rows', () => expect(ids(internet(apple36))).toEqual(['cpu', 'gpu', 'ram', 'whole-model', 'os', 'disk', 'down', 'up', 'latency']))
  it('orders lan rows and has no speed rows', () => expect(ids(lan(apple36, true))).toEqual(['same-network', 'cpu', 'gpu', 'ram', 'os', 'disk']))
  it('orders split internet rows: no whole-model, no same-network', () =>
    expect(ids(split(nvidia))).toEqual(['cpu', 'gpu', 'ram', 'os', 'disk', 'down', 'up', 'latency']))
  it('omits a speed row whose minimum is null', () => {
    expect(ids(internet(apple36, { minimums: mins({ latencyMs: null }) }))).toEqual(['cpu', 'gpu', 'ram', 'whole-model', 'os', 'disk', 'down', 'up'])
    expect(ids(internet(apple36, { minimums: mins({ downMbps: null }) }))).not.toContain('down')
  })
  it('puts each row in its group and requirement group', () => {
    const groups = (e: Evaluation) => Object.fromEntries(e.rows.map((r) => [r.id, [r.group, r.reqGroup]]))
    expect(groups(internet(apple36))).toEqual({
      cpu: ['hardware', 'cpu'], gpu: ['hardware', 'gpu'], ram: ['hardware', 'ram'], 'whole-model': ['hardware', 'ram'],
      os: ['hardware', 'os'], disk: ['hardware', null], down: ['speed', 'net'], up: ['speed', 'net'], latency: ['speed', 'net'],
    })
    expect(groups(lan(apple36, true))['same-network']).toEqual(['network', null])
    expect(GROUP_TITLES).toEqual({ network: 'Network', hardware: 'Hardware', speed: 'Internet speed' })
  })
})

describe('cpu', () => {
  it('passes at equal cores', () => {
    expect(row(internet(cpu16), 'cpu')).toMatchObject({
      label: 'CPU', short: 'CPU', value: '8 cores', detail: 'Intel Core i7-8700', minimum: '8 cores', status: 'pass', gap: null,
    })
  })
  it('fails one short: "1 core short"', () => {
    expect(row(internet({ ...cpu16, cpuCores: 7 }), 'cpu')).toMatchObject({ value: '7 cores', status: 'fail', gap: '1 core short' })
    expect(row(internet({ ...cpu16, cpuCores: 1 }, { minimums: mins({ cpuCores: 1 }) }), 'cpu')).toMatchObject({ value: '1 core', minimum: '1 core' })
  })
})

describe('gpu', () => {
  it('none passes without a GPU, value "None"', () => {
    expect(row(internet(cpu16, { minimums: mins({ gpu: 'none', vramGB: null }) }), 'gpu')).toMatchObject({
      label: 'GPU', short: 'GPU', value: 'None', detail: null, minimum: 'Not required', status: 'pass', gap: null,
    })
  })
  it('any fails without a GPU: "No GPU found"', () => {
    expect(row(internet(cpu16, { minimums: mins({ gpu: 'any', vramGB: null }) }), 'gpu')).toMatchObject({
      value: 'None', minimum: 'Any GPU', status: 'fail', gap: 'No GPU found',
    })
  })
  it('any passes with NVIDIA', () => {
    expect(row(internet(nvidia, { minimums: mins({ gpu: 'any', vramGB: null }) }), 'gpu')).toMatchObject({
      value: '24 GB VRAM', detail: 'NVIDIA GeForce RTX 4090', status: 'pass',
    })
  })
  it('any passes with Apple unified memory', () => {
    expect(row(internet(apple36, { minimums: mins({ gpu: 'any', vramGB: null }) }), 'gpu')).toMatchObject({ value: '27 GB VRAM', status: 'pass' })
  })
  it('vram passes at exactly the minimum (24 vs 24)', () => {
    expect(row(internet(nvidia, { minimums: mins({ vramGB: 24 }) }), 'gpu')).toMatchObject({ minimum: '24 GB VRAM', status: 'pass', gap: null })
  })
  it('vram fails 12 vs 16: "4 GB short"', () => {
    expect(row(internet({ ...nvidia, vramGB: 12 }), 'gpu')).toMatchObject({ value: '12 GB VRAM', minimum: '16 GB VRAM', status: 'fail', gap: '4 GB short' })
  })
  it('vram counts Apple GPU memory: 27 >= 24 passes', () => {
    expect(row(internet(apple36, { minimums: mins({ vramGB: 24 }) }), 'gpu').status).toBe('pass')
  })
  it('vram without a GPU: "No GPU found"', () => {
    expect(row(internet(cpu16), 'gpu')).toMatchObject({ value: 'None', status: 'fail', gap: 'No GPU found' })
  })
})

describe('ram', () => {
  it('passes 32 vs 32', () => {
    expect(row(internet({ ...nvidia, ramGB: 32 }), 'ram')).toMatchObject({
      label: 'RAM', short: 'RAM', value: '32 GB', detail: null, minimum: '32 GB', status: 'pass', gap: null,
    })
    expect(row(internet(apple36), 'ram')).toMatchObject({ value: '36 GB', detail: 'Unified memory' })
  })
  it('fails 16 vs 32: "16 GB short"', () => {
    expect(row(internet(cpu16), 'ram')).toMatchObject({ value: '16 GB', status: 'fail', gap: '16 GB short' })
  })
})

describe('os', () => {
  it('fails linux vs [macos, windows] with minimum "macOS or Windows"', () => {
    expect(row(internet(cpu16, { minimums: mins({ os: ['macos', 'windows'] }) }), 'os')).toMatchObject({
      label: 'Operating system', short: 'OS', value: 'Ubuntu 24.04', minimum: 'macOS or Windows', status: 'fail', gap: 'Not supported',
    })
    expect(row(internet(cpu16), 'os')).toMatchObject({ minimum: 'macOS, Windows or Linux', status: 'pass', gap: null })
  })
})

describe('whole model', () => {
  it('passes at exactly memoryGB (usable 27 vs 27)', () => {
    expect(row(internet(apple36), 'whole-model')).toMatchObject({
      label: 'Holds whole model', short: 'whole model', value: '27 GB', detail: '75% of memory', minimum: '27 GB', status: 'pass', gap: null,
    })
  })
  it('fails usable 26.2 vs 27: "0.8 GB short"', () => {
    expect(row(internet({ ...nvidia, vramGB: 26.2, usableModelMemoryGB: 26.2 }), 'whole-model')).toMatchObject({
      value: '26.2 GB', detail: 'GPU memory', status: 'fail', gap: '0.8 GB short',
    })
  })
  it('cpu-only 20 GB RAM holds a 12 GB model (usable 12)', () => {
    const usable = usableModelMemoryGB({ unifiedMemory: false, ramGB: 20, vramGB: null })
    expect(usable).toBe(12)
    const e = internet({ ...cpu16, ramGB: 20, usableModelMemoryGB: usable }, { model: { memoryGB: 12, sizeGB: 7 } })
    expect(row(e, 'whole-model')).toMatchObject({ value: '12 GB', detail: '60% of RAM', minimum: '12 GB', status: 'pass' })
  })
  it('is absent on lan looms', () => expect(ids(lan(cpu16, true))).not.toContain('whole-model'))
})

describe('disk', () => {
  it('passes at free == size', () => {
    expect(row(internet({ ...apple36, freeDiskGB: 20 }), 'disk')).toMatchObject({
      label: 'Disk', short: 'disk', value: '20 GB free', detail: null, minimum: '20 GB', status: 'pass', gap: null,
    })
  })
  it('counts the copy already on disk (10 free + 45 here vs 50)', () => {
    const e = internet({ ...apple36, freeDiskGB: 10 }, { model: { memoryGB: 27, sizeGB: 50 }, modelOnDiskGB: 45 })
    expect(row(e, 'disk')).toMatchObject({ value: '10 GB free', detail: '45 GB already here', minimum: '50 GB', status: 'pass' })
  })
  it('leaves out a copy that rounds to 0 GB (a 30 MB .part file)', () => {
    const e = internet({ ...apple36, freeDiskGB: 100 }, { modelOnDiskGB: 0.03 })
    expect(row(e, 'disk').detail).toBeNull()
  })
  it('fails 10 free vs 50: "40 GB short"', () => {
    const e = internet({ ...apple36, freeDiskGB: 10 }, { model: { memoryGB: 27, sizeGB: 50 } })
    expect(row(e, 'disk')).toMatchObject({ status: 'fail', gap: '40 GB short' })
  })
  it('split disk needs sizeGB + min(sizeGB, usable)', () => {
    expect(row(split(cpu16), 'disk')).toMatchObject({ minimum: '29.6 GB', status: 'pass' })      // 20 + min(20, 9.6)
    expect(row(split(apple36), 'disk')).toMatchObject({ minimum: '40 GB', status: 'pass' })       // 20 + min(20, 27)
    expect(row(split({ ...apple36, freeDiskGB: 35 }), 'disk')).toMatchObject({ status: 'fail', gap: '5 GB short' })
    expect(row(internet({ ...apple36, freeDiskGB: 35 }), 'disk').status).toBe('pass')             // copies keep sizeGB
  })
  const gpt = { memoryGB: 13.6, sizeGB: 12.1 }
  it('a model already here needs no room for itself', () => {
    expect(row(internet({ ...apple36, freeDiskGB: 0.1 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk')).toMatchObject({
      value: '0.1 GB free', detail: '12.1 GB already here', minimum: '12.1 GB', status: 'pass', gap: null,
    })
  })
  it('a split with the model here still needs room for the cache', () => {
    expect(row(split({ ...apple36, freeDiskGB: 12.1 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk').status).toBe('pass')
    expect(row(split({ ...apple36, freeDiskGB: 11 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk')).toMatchObject({ status: 'fail', gap: '1.1 GB short' })
  })
})

describe('speed', () => {
  it('passes at equal Mbps', () => {
    const e = internet(speed({ downMbps: 100, upMbps: 20 }))
    expect(row(e, 'down')).toMatchObject({ label: 'Download', short: 'download', value: '100 Mbps', minimum: '100 Mbps', status: 'pass', gap: null })
    expect(row(e, 'up')).toMatchObject({ label: 'Upload', short: 'upload', value: '20 Mbps', minimum: '20 Mbps', status: 'pass' })
    expect(row(internet(speed({ downMbps: 80 })), 'down')).toMatchObject({ status: 'fail', gap: '20 Mbps short' })
  })
  it('latency passes at the max and fails 1 ms over: "1 ms over"', () => {
    expect(row(internet(speed({ latencyMs: 100 })), 'latency')).toMatchObject({
      label: 'Latency', short: 'latency', value: '100 ms', minimum: '100 ms or less', status: 'pass', gap: null,
    })
    expect(row(internet(speed({ latencyMs: 101 })), 'latency')).toMatchObject({ value: '101 ms', status: 'fail', gap: '1 ms over' })
  })
  it('missing speed test gives unknown rows and allPass false', () => {
    const e = internet({ ...apple36, speed: null })
    for (const id of ['down', 'up', 'latency'] as const) {
      expect(row(e, id)).toMatchObject({ value: 'Not tested', status: 'unknown', gap: null })
    }
    expect(e.unknown.map((r) => r.id)).toEqual(['down', 'up', 'latency'])
    expect(e.failed).toEqual([])
    expect(e.allPass).toBe(false)
  })
  it('speedError reads "Couldn’t test"', () => {
    const e = internet({ ...apple36, speed: null }, { speedError: true })
    expect(row(e, 'down')).toMatchObject({ value: 'Couldn’t test', status: 'unknown' })
    expect(row(e, 'latency').value).toBe('Couldn’t test')
  })
})

describe('same network', () => {
  it('null is unknown "Looking…"', () => {
    expect(row(lan(apple36, null), 'same-network')).toMatchObject({
      label: 'Same network', short: 'network', value: 'Looking…', minimum: 'Loom’s network', status: 'unknown', gap: null,
    })
  })
  it('scanError reads "Couldn’t test"', () => {
    expect(row(lan(apple36, null, { scanError: true }), 'same-network')).toMatchObject({ value: 'Couldn’t test', status: 'unknown' })
  })
  it('false fails with the spec copy', () => {
    expect(row(lan(apple36, false), 'same-network')).toMatchObject({
      status: 'fail', gap: 'No machine from this loom is online on this network.',
    })
  })
  it('true passes', () => {
    expect(row(lan(apple36, true), 'same-network')).toMatchObject({ value: 'Home-5G', status: 'pass', gap: null })
    expect(row(lan(nvidia, true), 'same-network').value).toBe('This network')
  })
})

describe('checks map', () => {
  it('has exactly the row ids with value, minimum and pass', () => {
    for (const e of [internet(cpu16), internet({ ...apple36, speed: null }), lan(apple36, null)]) {
      expect(Object.keys(e.checks)).toEqual(ids(e))
      for (const r of e.rows) expect(e.checks[r.id]).toEqual({ value: r.value, minimum: r.minimum, pass: r.status === 'pass' })
    }
    expect(internet(cpu16).checks.cpu).toEqual({ value: '8 cores', minimum: '8 cores', pass: true })
  })
  it('allPass only when every row passes', () => {
    expect(internet(apple36).allPass).toBe(true)
    expect(lan(apple36, true).allPass).toBe(true)
    expect(internet(cpu16).allPass).toBe(false)
    expect(lan(apple36, null).allPass).toBe(false)
    expect(lan(apple36, false).allPass).toBe(false)
  })
})

describe('cardState', () => {
  const card = (over: Partial<Parameters<typeof cardState>[0]> = {}) =>
    cardState({ evaluation: internet(apple36), role: null, request: null, memberCount: 2, cap: 8, ...over })

  it('owner → member "You own this"', () => {
    expect(card({ role: 'owner', evaluation: internet(cpu16) })).toEqual({ kind: 'member', text: 'You own this', shortGroups: [] })
  })
  it('member → "You’re a member"', () => {
    expect(card({ role: 'member', memberCount: 8 })).toEqual({ kind: 'member', text: 'You’re a member', shortGroups: [] })
  })
  it('pending request → "Requested"', () => {
    expect(card({ request: { status: 'pending' } })).toEqual({ kind: 'requested', text: 'Requested', shortGroups: [] })
  })
  it('declined request evaluates normally', () => {
    expect(card({ request: { status: 'declined' } }).kind).toBe('qualify')
    expect(card({ request: { status: 'declined' }, evaluation: internet(cpu16) }).kind).toBe('below')
  })
  it('fails list shorts in row order: "Below minimum: CPU, download"', () => {
    const e = internet({ ...speed({ downMbps: 50 }), cpuCores: 4 })
    expect(card({ evaluation: e })).toEqual({ kind: 'below', text: 'Below minimum: CPU, download', shortGroups: ['cpu', 'net'] })
  })
  it('below wins over full', () => {
    expect(card({ evaluation: internet(cpu16), memberCount: 8 }).kind).toBe('below')
  })
  it('full when all pass and memberCount == cap', () => {
    expect(card({ memberCount: 8 })).toEqual({ kind: 'full', text: 'Full', shortGroups: [] })
  })
  it('unknown speed → "Speed not tested"', () => {
    expect(card({ evaluation: internet({ ...apple36, speed: null }) })).toEqual({ kind: 'unknown', text: 'Speed not tested', shortGroups: [] })
  })
  it('null evaluation → "Checking this machine"', () => {
    expect(card({ evaluation: null })).toEqual({ kind: 'unknown', text: 'Checking this machine', shortGroups: [] })
  })
  it('qualify otherwise', () => {
    expect(card()).toEqual({ kind: 'qualify', text: 'You qualify', shortGroups: [] })
  })
})

it('whole-model failure marks the RAM group short', () => {
  const e = internet({ ...nvidia, vramGB: 20, usableModelMemoryGB: 20 })
  expect(row(e, 'ram').status).toBe('pass')
  const s = cardState({ evaluation: e, role: null, request: null, memberCount: 2, cap: 8 })
  expect(s.text).toBe('Below minimum: whole model')
  expect(s.shortGroups).toContain('ram')
})

it('shortGroups lists each group once, in row order', () => {
  const e = internet({ ...cpu16, speed: { downMbps: 1, upMbps: 1, latencyMs: 400, at } })
  expect(cardState({ evaluation: e, role: null, request: null, memberCount: 2, cap: 8 }).shortGroups).toEqual(['gpu', 'ram', 'net'])
})

it('qualifies needs an evaluation with no failed and no unknown rows', () => {
  expect(qualifies(internet(apple36))).toBe(true)
  expect(qualifies(null)).toBe(false)
  expect(qualifies(internet(cpu16))).toBe(false)
  expect(qualifies(internet({ ...apple36, speed: null }))).toBe(false)
})

it('a machine below the model memory qualifies for split, not for copies', () => {
  expect(qualifies(internet(nvidia))).toBe(false)   // usable 24 < 27: whole-model fails
  expect(qualifies(split(nvidia))).toBe(true)
})

it('gbText, osName and orList', () => {
  expect(gbText(27)).toBe('27'); expect(gbText(19.2)).toBe('19.2'); expect(gbText(0.30000000000000004)).toBe('0.3')
  expect(orList(['macOS', 'Windows'])).toBe('macOS or Windows'); expect(orList(['macOS', 'Windows', 'Linux'])).toBe('macOS, Windows or Linux')
  expect(orList(['macOS'])).toBe('macOS'); expect(orList([])).toBe('')
  expect([osName('macos'), osName('windows'), osName('linux')]).toEqual(['macOS', 'Windows', 'Linux'])
})
