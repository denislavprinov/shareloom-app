import { describe, expect, it } from 'vitest'
import { Timestamp } from 'firebase/firestore'
import type { Head, Loom, Member, ModelConfig, Presence } from '../../data/types'
import { apple36, internetPublic, lanPublic, members, nvidia, privateLoom, splitPublic } from './fixtures'
import type { MyLoom } from './LoomsContext'
import { approvedAmounts, buildRuntimeLooms, legacyAmounts, usedHereGB } from './runtimeLooms'

const config: ModelConfig = {
  memoryGB: 20, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12)),
}

const presence = (over: Partial<Presence> = {}): Presence => ({
  uid: 'u-sofia', state: 'serving', load: 0.2, givenMemoryGB: 24, layers: null, nodeAddr: 'addr-sofia', lastSeen: 1, ...over,
})

const closed: Loom = { ...privateLoom, status: 'closed' }

const [sofia, mira] = members
/** My member doc with the amounts a person chose before joining. */
const given = (over: Partial<Member> = {}): Member => ({ ...mira, givenMemoryGB: 5.5, computePct: 60, ...over })

describe('approvedAmounts', () => {
  it('reads the member first and the config for what the member lacks', () => {
    expect(approvedAmounts(given(), config)).toEqual({ memoryGB: 5.5, gpuCapPct: 60 })
    expect(approvedAmounts(mira, config)).toEqual({ memoryGB: 20, gpuCapPct: 80 })
    expect(approvedAmounts(null, config)).toEqual({ memoryGB: 20, gpuCapPct: 80 })
  })
})

describe('legacyAmounts', () => {
  const small: Member = { ...mira, machine: { ...mira.machine, usableModelMemoryGB: 16 } }
  const amounts = (o: Partial<Parameters<typeof legacyAmounts>[0]> = {}) => legacyAmounts({
    loom: lanPublic, model: { memoryGB: 22.2 }, member: mira, config: { ...config, memoryGB: 12, gpuCapPct: 55 }, usableGB: 27, ...o,
  })

  it('legacyAmounts copies → model memory; split clamps to the lower of usable and the member doc’s usable; no config → model memory or usable; under 1 → null, no stamp', () => {
    // Copies: the whole model, whatever the config or this machine says; the rule compares it with the catalogue.
    expect(amounts({ loom: internetPublic, usableGB: 4 })).toEqual({ memoryGB: 22.2, computePct: 55 })

    // Split: the config's amount inside 1 GB and the lower of the two usable figures.
    expect(amounts()).toEqual({ memoryGB: 12, computePct: 55 })
    expect(amounts({ config: { ...config, memoryGB: 20 }, usableGB: 18 })).toEqual({ memoryGB: 18, computePct: 80 })
    expect(amounts({ config: { ...config, memoryGB: 20 }, member: small })).toEqual({ memoryGB: 16, computePct: 80 })
    expect(amounts({ config: { ...config, memoryGB: 20 }, member: small, usableGB: 14.5 })).toEqual({ memoryGB: 14.5, computePct: 80 })
    expect(amounts({ config: { ...config, memoryGB: 0.5 } })).toEqual({ memoryGB: 1, computePct: 80 })
    expect(amounts({ config: { ...config, memoryGB: 1.7999999999999998 } })).toEqual({ memoryGB: 1.8, computePct: 80 })

    // No config: the model's memory, or the usable figure when that is lower; the default compute.
    expect(amounts({ config: null })).toEqual({ memoryGB: 22.2, computePct: 80 })
    expect(amounts({ config: null, usableGB: 9.6 })).toEqual({ memoryGB: 9.6, computePct: 80 })
    expect(amounts({ config: null, member: small })).toEqual({ memoryGB: 16, computePct: 80 })
    expect(amounts({ config: null, loom: internetPublic, usableGB: 4 })).toEqual({ memoryGB: 22.2, computePct: 80 })

    // Under 1 GB: the rule would refuse it, so no stamp.
    expect(amounts({ usableGB: 0.9 })).toBeNull()
    expect(amounts({ member: { ...mira, machine: { ...mira.machine, usableModelMemoryGB: 0.9 } } })).toBeNull()
    expect(amounts({ config: null, usableGB: 0.9 })).toBeNull()
    expect(amounts({ loom: internetPublic, model: { memoryGB: 0.9 } })).toBeNull()
    expect(amounts({ usableGB: 1 })).toEqual({ memoryGB: 1, computePct: 55 })
  })
})

describe('usedHereGB', () => {
  const held = (loom: Loom, member: Member | null, c: ModelConfig | null = config): MyLoom =>
    ({ loom, role: 'member', model: undefined, config: c, member, runtime: null })

  it('usedHereGB skips looms held on my other machine', () => {
    const here = apple36.machineId
    expect(usedHereGB([held(internetPublic, given())], here)).toBe(5.5)
    expect(usedHereGB([held(internetPublic, given()), held(lanPublic, given({ givenMemoryGB: 9, machineId: 'm-other' }))], here)).toBe(5.5)
    expect(usedHereGB([held(internetPublic, null)], here)).toBe(0)
  })

  it('usedHereGB adds the member amounts, a legacy doc’s config, and nothing paused or closed', () => {
    const here = apple36.machineId
    expect(usedHereGB([
      held(internetPublic, given()),
      held(lanPublic, mira),                                                 // legacy: the config's 20
      held(splitPublic, given({ givenMemoryGB: 3 }), null),                  // no config yet: not paused
      held(privateLoom, given({ givenMemoryGB: 9 }), { ...config, paused: true }),
      held(closed, given({ givenMemoryGB: 9 })),
    ], here)).toBe(28.5)
    expect(usedHereGB([held(lanPublic, mira, null)], here)).toBe(0)          // legacy with no config: no figure yet
  })
})

describe('buildRuntimeLooms', () => {
  const base = { machineId: apple36.machineId, members: {}, presence: {}, head: {} }

  it('excludes closed looms and looms without a config', () => {
    const looms = buildRuntimeLooms({
      ...base,
      mine: [
        { loom: internetPublic, config, member: null },
        { loom: lanPublic, config: { ...config, paused: true }, member: null },
        { loom: closed, config, member: null },
        { loom: { ...internetPublic, id: 'LM-7K3Q-92XD' }, config: null, member: null },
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
      mine: [{ loom: internetPublic, config, member: null }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence(), [apple36.machineId]: presence({ uid: 'u-mira' }) } },
    })
    expect(online[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true, ready: true },
    ])

    const offline = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: null }], members: { [internetPublic.id]: members } })
    expect(offline[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: null, givenMemoryGB: null, online: false, ready: false },
    ])

    // Online but still fetching the model, or paused: not ready to take layers.
    const downloading = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config, member: null }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ state: 'downloading' }) } },
    })
    expect(downloading[0].peers).toEqual([
      { uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true, ready: false },
    ])
    const paused = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config, member: null }],
      members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ state: 'paused' }) } },
    })
    expect(paused[0].peers[0]).toMatchObject({ online: true, ready: false })

    // No members snapshot yet: no peers.
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: null }] })[0].peers).toEqual([])
  })

  it('head for lan and split internet looms; null for copies', () => {
    const head = (machineId: string): Head => ({ machineId, uid: 'u-x', since: 1 })
    const looms = buildRuntimeLooms({
      ...base,
      mine: [
        { loom: lanPublic, config, member: null },
        { loom: internetPublic, config, member: null },
        { loom: splitPublic, config, member: null },
        { loom: { ...lanPublic, id: 'LM-7K3Q-92XD' }, config, member: null },
      ],
      head: {
        [lanPublic.id]: head(nvidia.machineId), [internetPublic.id]: head(nvidia.machineId),
        [splitPublic.id]: head(nvidia.machineId), 'LM-7K3Q-92XD': null,
      },
    })
    expect(looms.map((l) => l.head)).toEqual([{ machineId: nvidia.machineId }, null, { machineId: nvidia.machineId }, null])
    expect(looms.map((l) => l.layout)).toEqual(['split', 'copies', 'split', 'split'])
  })

  it('core gets approved amounts, config ignored', () => {
    const [loom] = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: given() }] })
    expect(loom.config).toEqual({ ...config, memoryGB: 5.5, gpuCapPct: 60 })
  })

  it('legacy member falls back to config', () => {
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: mira }] })[0].config).toEqual(config)
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: null }] })[0].config).toEqual(config)
  })

  it('an approved member with no config isn’t pushed', () => {
    expect(buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config: null, member: given() }] })).toEqual([])
  })

  it('peers prefer member amount over presence', () => {
    const [loom] = buildRuntimeLooms({
      ...base,
      mine: [{ loom: internetPublic, config, member: given() }],
      members: { [internetPublic.id]: [{ ...sofia, givenMemoryGB: 3.5, computePct: 50 }, mira] },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ givenMemoryGB: 24 }) } },
    })
    expect(loom.peers).toEqual([{ uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: 'addr-sofia', givenMemoryGB: 3.5, online: true, ready: true }])

    // Offline, the amount still stands; a legacy peer online falls back to presence.
    const offline = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: given() }], members: { [internetPublic.id]: [{ ...sofia, givenMemoryGB: 3.5, computePct: 50 }, mira] } })
    expect(offline[0].peers[0]).toMatchObject({ givenMemoryGB: 3.5, online: false, ready: false })
    const legacy = buildRuntimeLooms({
      ...base, mine: [{ loom: internetPublic, config, member: given() }], members: { [internetPublic.id]: members },
      presence: { [internetPublic.id]: { [nvidia.machineId]: presence({ givenMemoryGB: 24 }) } },
    })
    expect(legacy[0].peers[0].givenMemoryGB).toBe(24)
  })

  it('peer with no amount and no presence is null', () => {
    const [loom] = buildRuntimeLooms({ ...base, mine: [{ loom: internetPublic, config, member: given() }], members: { [internetPublic.id]: members } })
    expect(loom.peers[0]).toMatchObject({ givenMemoryGB: null, online: false })
  })
})
