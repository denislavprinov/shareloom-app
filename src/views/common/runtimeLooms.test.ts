import { describe, expect, it } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import { minimumUsableGB } from '../../checks/memory'
import type { Head, Loom, Minimums, ModelConfig, Presence } from '../../data/types'
import { apple36, cpu16, internetPublic, lanPublic, members, models, nvidia, privateLoom, splitPublic } from './fixtures'
import { buildRuntimeLooms, defaultConfig, memoryBounds } from './runtimeLooms'

const config: ModelConfig = {
  memoryGB: 20, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12)),
}

const presence = (over: Partial<Presence> = {}): Presence => ({
  uid: 'u-sofia', state: 'serving', load: 0.2, givenMemoryGB: 24, layers: null, nodeAddr: 'addr-sofia', lastSeen: 1, ...over,
})

const closed: Loom = { ...privateLoom, status: 'closed' }

describe('memoryBounds', () => {
  it('memoryBounds internet: min memoryGB, max usable', () => {
    expect(memoryBounds(internetPublic, internetPublic.minimums, { memoryGB: 27 }, 27)).toEqual({ min: 27, max: 27, ok: true })
  })

  it('memoryBounds lan: min from minimums', () => {
    expect(memoryBounds(lanPublic, lanPublic.minimums, models[1], 27)).toEqual({ min: 9.6, max: 27, ok: true })
    // Never below 1 GB, however small the minimums.
    expect(memoryBounds(lanPublic, { ...lanPublic.minimums, ramGB: 1 }, models[1], 27)).toEqual({ min: 1, max: 27, ok: true })
  })

  it('memoryBounds: a machine with exactly the lan minimums is ok', () => {
    expect(memoryBounds(lanPublic, lanPublic.minimums, models[1], cpu16.usableModelMemoryGB)).toEqual({ min: 9.6, max: 9.6, ok: true })
  })

  it('memoryBounds split internet: min from minimums', () => expect(memoryBounds(splitPublic, splitPublic.minimums, models[0], 27)).toMatchObject({ min: minimumUsableGB(splitPublic.minimums) }))

  it('memoryBounds not ok when the machine is below', () => {
    expect(memoryBounds(internetPublic, internetPublic.minimums, { memoryGB: 27 }, 9.6)).toEqual({ min: 27, max: 9.6, ok: false })
  })
})

describe('defaultConfig', () => {
  it('defaultConfig is min, 80%, always, not paused', () => {
    expect(defaultConfig(lanPublic, lanPublic.minimums, models[1], apple36.usableModelMemoryGB))
      .toEqual({ memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false })
    // A machine below the need offers all it has.
    expect(defaultConfig(internetPublic, internetPublic.minimums, { memoryGB: 27 }, 9.6))
      .toEqual({ memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false })
  })

  it('defaultConfig on a split internet loom gives the whole model when this machine holds it with the margin', () => {
    const low: Minimums = { ...splitPublic.minimums, gpu: 'none', vramGB: null, ramGB: 16 }   // floor 9.6
    expect(defaultConfig(splitPublic, low, { memoryGB: 13.6 }, 24).memoryGB).toBe(13.6)
    expect(defaultConfig(splitPublic, low, { memoryGB: 22.2 }, 27).memoryGB).toBe(22.2)   // the M3 Pro
    expect(defaultConfig(splitPublic, low, { memoryGB: 22.2 }, 24).memoryGB).toBe(9.6)    // the M2 Pro: inside the margin, so the click
    expect(defaultConfig(splitPublic, low, { memoryGB: 22.2 }, 12).memoryGB).toBe(9.6)    // can't hold it: the floor
    expect(defaultConfig(splitPublic, low, { memoryGB: 7.3 }, 24).memoryGB).toBe(9.6)     // the floor already covers
    expect(defaultConfig(splitPublic, low, { memoryGB: 22.2 }, 8).memoryGB).toBe(8)       // below the floor: all it has
    expect(defaultConfig(lanPublic, low, { memoryGB: 13.6 }, 24).memoryGB).toBe(9.6)      // lan unchanged
  })
})

describe('buildRuntimeLooms', () => {
  const base = { machineId: apple36.machineId, members: {}, presence: {}, head: {} }

  it('excludes closed looms and looms without a config', () => {
    const looms = buildRuntimeLooms({
      ...base,
      mine: [
        { loom: internetPublic, config },
        { loom: lanPublic, config: { ...config, paused: true } },
        { loom: closed, config },
        { loom: { ...internetPublic, id: 'LM-7K3Q-92XD' }, config: null },
      ],
    })
    expect(looms.map((l) => [l.loomId, l.network, l.modelId, l.config])).toEqual([
      [internetPublic.id, 'internet', 'qwen3-8b-q4km', config],
      [lanPublic.id, 'lan', 'qwen3-32b-q8', { ...config, paused: true }],
    ])
  })

  it('peers exclude this machine and mark offline members', () => {
    const [sofia] = members
    const online = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence(), [apple36.machineId]: presence({ uid: 'u-mira' }) } },
    })
    expect(online[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true, ready: true },
    ])

    const offline = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config }], members: { [internetPublic.id]: members } })
    expect(offline[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: null, givenMemoryGB: null, online: false, ready: false },
    ])

    // Online but still fetching the model, or paused: not ready to take layers.
    const downloading = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ state: 'downloading' }) } },
    })
    expect(downloading[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true, ready: false },
    ])
    const paused = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ state: 'paused' }) } },
    })
    expect(paused[0].peers[0]).toMatchObject({ online: true, ready: false })

    // No members snapshot yet: no peers.
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config }] })[0].peers).toEqual([])
  })

  it('head for lan and split internet looms; null for copies', () => {
    const head = (machineId: string): Head => ({ machineId, uid: 'u-x', since: 1 })
    const looms = buildRuntimeLooms({
      ...base,
      mine: [
        { loom: lanPublic, config },
        { loom: internetPublic, config },
        { loom: splitPublic, config },
        { loom: { ...lanPublic, id: 'LM-7K3Q-92XD' }, config },
      ],
      head: {
        [lanPublic.id]: head(nvidia.machineId), [internetPublic.id]: head(nvidia.machineId),
        [splitPublic.id]: head(nvidia.machineId), 'LM-7K3Q-92XD': null,
      },
    })
    expect(looms.map((l) => l.head)).toEqual([{ machineId: nvidia.machineId }, null, { machineId: nvidia.machineId }, null])
    expect(looms.map((l) => l.layout)).toEqual(['split', 'copies', 'split', 'split'])
  })
})
