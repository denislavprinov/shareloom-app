import { describe, expect, it } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import type { Head, Loom, ModelConfig, Presence } from '../../data/types'
import { apple36, cpu16, internetPublic, lanPublic, members, models, nvidia, privateLoom } from './fixtures'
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
    expect(memoryBounds('internet', internetPublic.minimums, { memoryGB: 27 }, 27)).toEqual({ min: 27, max: 27, ok: true })
  })

  it('memoryBounds lan: min from minimums', () => {
    expect(memoryBounds('lan', lanPublic.minimums, models[1], 27)).toEqual({ min: 9.6, max: 27, ok: true })
    // Never below 1 GB, however small the minimums.
    expect(memoryBounds('lan', { ...lanPublic.minimums, ramGB: 1 }, models[1], 27)).toEqual({ min: 1, max: 27, ok: true })
  })

  it('memoryBounds: a machine with exactly the lan minimums is ok', () => {
    expect(memoryBounds('lan', lanPublic.minimums, models[1], cpu16.usableModelMemoryGB)).toEqual({ min: 9.6, max: 9.6, ok: true })
  })

  it('memoryBounds not ok when the machine is below', () => {
    expect(memoryBounds('internet', internetPublic.minimums, { memoryGB: 27 }, 9.6)).toEqual({ min: 27, max: 9.6, ok: false })
  })
})

describe('defaultConfig', () => {
  it('defaultConfig is min, 80%, always, not paused', () => {
    expect(defaultConfig('lan', lanPublic.minimums, models[1], apple36.usableModelMemoryGB))
      .toEqual({ memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false })
    // A machine below the need offers all it has.
    expect(defaultConfig('internet', internetPublic.minimums, { memoryGB: 27 }, 9.6))
      .toEqual({ memoryGB: 9.6, gpuCapPct: 80, runWhen: 'always', paused: false })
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
      [internetPublic.id, 'internet', 'placeholder-small', config],
      [lanPublic.id, 'lan', 'placeholder-large', { ...config, paused: true }],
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
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true },
    ])

    const offline = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config }], members: { [internetPublic.id]: members } })
    expect(offline[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: null, givenMemoryGB: null, online: false },
    ])

    // No members snapshot yet: no peers.
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config }] })[0].peers).toEqual([])
  })

  it('lan head from /head; internet head null', () => {
    const head = (machineId: string): Head => ({ machineId, uid: 'u-x', since: 1 })
    const looms = buildRuntimeLooms({
      ...base,
      mine: [{ loom: lanPublic, config }, { loom: internetPublic, config }, { loom: { ...lanPublic, id: 'LM-7K3Q-92XD' }, config }],
      head: { [lanPublic.id]: head(nvidia.machineId), [internetPublic.id]: head(nvidia.machineId), 'LM-7K3Q-92XD': null },
    })
    expect(looms.map((l) => l.head)).toEqual([{ machineId: nvidia.machineId }, null, null])
  })
})
