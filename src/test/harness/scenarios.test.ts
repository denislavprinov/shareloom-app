import { describe, expect, it } from 'vitest'
import { modelById } from '../../catalogue/catalogue'
import { isLoomId } from '../../checks/loomId'
import type { Loom } from '../../data/types'
import { sampleIdentity } from '../../ipc/mocks'
import { EMPTY_DATA, harnessUser, scenarioFrom, scenarios } from './scenarios'

// Every artboard in `docs/design/woven-light/DIGEST.md` but Foundations, which isn't a screen.
const ARTBOARDS = [
  'Main', 'SignInCreate', 'Discover', 'JoinCheck', 'JoinRunning', 'JoinFailed', 'JoinCases', 'MyLooms', 'LoomSplit', 'LoomCopies',
  'LoomInternetSplit', 'LoomShort', 'LoomUse', 'LoomRequests', 'LoomSettings', 'Create', 'Created', 'Machine', 'MachineMemory',
]
const VARIANTS = ['LoomShort-free-seat', 'Discover-no-lan', 'Create-copies', 'Create-too-big', 'JoinCases-copies', 'JoinCases-no-gpu', 'JoinCases-enough', 'JoinCases-sent', 'MachineMemory-16gb-pc', 'MachineMemory-16gb-mac', 'Machine-delete-confirm']

const entries = Object.entries(scenarios)
const dataOf = (s: (typeof scenarios)[string]) => ({ ...EMPTY_DATA, ...s.data })
const loomsOf = (s: (typeof scenarios)[string]): Loom[] => {
  const d = dataOf(s)
  return [...d.mine.map((m) => m.loom), ...d.publicLooms, ...d.looms]
}
const routeId = (hash: string | undefined, name: string) => (hash?.startsWith(`#${name}/`) ? hash.split('/')[1] : null)

describe('scenarios', () => {
  it('has one per artboard and the named variants, nothing else', () => {
    expect(Object.keys(scenarios).sort()).toEqual([...ARTBOARDS, ...VARIANTS].sort())
  })

  it('finds a scenario by ?s=, and only by its exact name', () => {
    expect(scenarioFrom('?s=Discover')).toBe(scenarios.Discover)
    expect(scenarioFrom('?s=Discover-no-lan')).toBe(scenarios['Discover-no-lan'])
    expect(scenarioFrom('?s=discover')).toBeNull()
    expect(scenarioFrom('?s=toString')).toBeNull()
    expect(scenarioFrom('')).toBeNull()
  })

  it.each(entries)('%s: every loom has a real ID and a catalogue model', (_name, s) => {
    for (const loom of loomsOf(s)) {
      expect(isLoomId(loom.id), loom.id).toBe(true)
      expect(modelById(loom.modelId), loom.modelId).toBeDefined()
    }
  })

  it.each(entries)('%s: a loom route opens a loom this person holds on this machine', (_name, s) => {
    const id = routeId(s.hash, 'loom')
    if (!id) return
    const d = dataOf(s)
    expect(d.mine.some((m) => m.loom.id === id), `${id} isn't in mine, so LoomView sends it to the join check`).toBe(true)
    expect(d.members[id].find((m) => m.uid === harnessUser.uid)?.machineId).toBe(sampleIdentity.machineId)
  })

  it.each(entries)('%s: a join route opens a loom this person is not in', (_name, s) => {
    const id = routeId(s.hash, 'join-check')
    if (!id) return
    const d = dataOf(s)
    expect(loomsOf(s).some((l) => l.id === id), `no loom ${id}`).toBe(true)
    expect(d.mine.some((m) => m.loom.id === id), `${id} is in mine, so the check says You’re in this loom`).toBe(false)
  })

  it('sign-in scenarios are the only ones without a route', () => {
    for (const [name, s] of entries) expect(s.surface === 'signin' || s.hash?.startsWith('#'), name).toBe(true)
  })

  it('keeps the owner of an owned loom consistent with the role', () => {
    for (const [name, s] of entries) {
      for (const { loom, role } of dataOf(s).mine) {
        expect(loom.ownerUid === harnessUser.uid, `${name}: ${loom.name}`).toBe(role === 'owner')
      }
    }
  })
})
