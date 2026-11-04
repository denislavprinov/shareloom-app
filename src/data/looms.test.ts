import { expect, it, vi } from 'vitest'
import type { DataContext } from './context'
import { givenTotalGB, memberDocFrom, subscribeMyLooms, type MemberSeed } from './looms'
import type { MachineSnapshot, Member } from './types'

type Listener = { next: (snap: unknown) => void; error: (e: Error) => void }
type Memberships = (m: { loomId: string; member: Pick<Member, 'role' | 'givenMemoryGB' | 'computePct'> }[]) => void
const fake = vi.hoisted(() => ({
  loomListeners: new Map<string, Listener>(),
  memberships: (() => {}) as Memberships,   // the callback subscribeMyLooms hands to subscribeMyMemberships
}))
vi.mock('firebase/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase/firestore')>()),
  doc: (_db: unknown, ...path: string[]) => path.join('/'),
  onSnapshot: (path: string, next: Listener['next'], error: Listener['error']) => {
    fake.loomListeners.set(path, { next, error })
    return () => fake.loomListeners.delete(path)
  },
}))
vi.mock('./members', () => ({
  subscribeMyMemberships: (_uid: string, cb: typeof fake.memberships) => {
    fake.memberships = cb
    return () => {}
  },
}))

const machine: MachineSnapshot = {
  machineId: 'm1', name: 'Mira’s MacBook Pro', os: 'macos', osVersion: '15.4',
  cpuModel: 'Apple M3 Pro', cpuCores: 12, gpuModel: '18-core GPU', vramGB: 27, unifiedMemory: true,
  ramGB: 36, usableModelMemoryGB: 27, freeDiskGB: 412, networkId: '3f9a1c0d5e7b2a46', networkName: null,
  speed: null, appVersion: '0.1.0',
}
const seed: MemberSeed = { uid: 'mira', displayName: 'Mira', machine, nodeId: 'a'.repeat(64), city: 'Lisbon', given: null }

it('memberDocFrom picks exactly the six machine fields', () => {
  const member = {
    uid: 'mira', displayName: 'Mira', machineId: 'm1', nodeId: 'a'.repeat(64), city: 'Lisbon',
    machine: { name: 'Mira’s MacBook Pro', os: 'macos', cpuModel: 'Apple M3 Pro', gpuModel: '18-core GPU', ramGB: 36,
      usableModelMemoryGB: 27 },
  }
  expect(memberDocFrom(seed, 'owner')).toEqual({ ...member, role: 'owner' })

  // Task 15 passes a whole request (`{ ...request, city: null }`): nothing beyond the member fields is copied.
  const request = { ...seed, city: null, status: 'pending', checks: {}, allPass: true } as MemberSeed
  expect(memberDocFrom(request, 'member')).toEqual({ ...member, city: null, role: 'member' })
})

it('memberDocFrom writes the amounts only when the seed has them', () => {
  expect(memberDocFrom(seed, 'owner')).not.toHaveProperty('givenMemoryGB')
  expect(memberDocFrom(seed, 'owner')).not.toHaveProperty('computePct')
  expect(memberDocFrom({ ...seed, given: { memoryGB: 5.5, computePct: 80 } }, 'member'))
    .toMatchObject({ givenMemoryGB: 5.5, computePct: 80 })
})

it('givenTotalGB is the tenths as GB, and a missing total is 0', () => {
  expect(givenTotalGB({ givenTotalTenths: 228 })).toBe(22.8)
  expect(givenTotalGB({ givenTotalTenths: 0 })).toBe(0)
  expect(givenTotalGB({})).toBe(0)
})

it('subscribeMyLooms keeps emitting when one loom listener fails', () => {
  const cb = vi.fn()
  const onError = vi.fn()
  subscribeMyLooms('mira', cb, { ctx: {} as DataContext, onError })
  fake.memberships([{ loomId: 'LM-AAAA-1111', member: { role: 'owner' } }, { loomId: 'LM-BBBB-2222', member: { role: 'member' } }])
  const loomA = { exists: () => true, id: 'LM-AAAA-1111', data: () => ({ name: 'Studio' }) }
  fake.loomListeners.get('looms/LM-AAAA-1111')?.next(loomA)
  const denied = new Error('permission-denied')
  fake.loomListeners.get('looms/LM-BBBB-2222')?.error(denied)

  expect(onError).toHaveBeenCalledWith(denied)
  // A doc without `layout` (or `network`) reads as copies.
  expect(cb).toHaveBeenLastCalledWith([{ loom: { name: 'Studio', layout: 'copies', id: 'LM-AAAA-1111' }, role: 'owner', member: { role: 'owner' } }])

  fake.loomListeners.get('looms/LM-AAAA-1111')?.next({ ...loomA, data: () => ({ name: 'Studio 2' }) })
  expect(cb).toHaveBeenLastCalledWith([{ loom: { name: 'Studio 2', layout: 'copies', id: 'LM-AAAA-1111' }, role: 'owner', member: { role: 'owner' } }])
})

it('subscribeMyLooms re-emits the new member when my member doc changes', () => {
  const cb = vi.fn()
  subscribeMyLooms('mira', cb, { ctx: {} as DataContext })
  fake.memberships([{ loomId: 'LM-CCCC-3333', member: { role: 'member' } }])
  const listener = fake.loomListeners.get('looms/LM-CCCC-3333')
  listener?.next({ exists: () => true, id: 'LM-CCCC-3333', data: () => ({ name: 'Lab' }) })
  expect(cb.mock.lastCall?.[0][0].member).toEqual({ role: 'member' })

  // The stamp lands: the loom hasn't changed, and the same listener stays.
  const stamped = { role: 'member', givenMemoryGB: 5.5, computePct: 80 } as const
  const emits = cb.mock.calls.length
  fake.memberships([{ loomId: 'LM-CCCC-3333', member: stamped }])
  expect(cb).toHaveBeenCalledTimes(emits + 1)
  expect(cb.mock.lastCall?.[0][0].member).toEqual(stamped)
  expect(fake.loomListeners.get('looms/LM-CCCC-3333')).toBe(listener)

  // A later loom snapshot keeps the new member.
  listener?.next({ exists: () => true, id: 'LM-CCCC-3333', data: () => ({ name: 'Lab 2' }) })
  expect(cb.mock.lastCall?.[0][0]).toMatchObject({ loom: { name: 'Lab 2' }, member: stamped })
})
