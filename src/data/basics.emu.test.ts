import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { doc, getDoc, Timestamp } from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, fx, hoursAgo, LOOM, seed, setupEnv } from '../../firebase/tests/helpers'
import { saveConfig, subscribeConfigs } from './configs'
import { getMachine, saveMachine } from './machines'
import type { MachineSnapshot, ModelConfig, UsageDoc } from './types'
import { subscribeUsageForDay, writeUsage } from './usage'
import { ensureUserDoc } from './users'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const machine = (o: Partial<MachineSnapshot> = {}): MachineSnapshot & { nodeId: string } =>
  ({ ...(fx.snapshot({ machineId: 'm1' }) as MachineSnapshot), nodeId: 'a'.repeat(64), ...o })
const config = (o: Partial<ModelConfig> = {}): Omit<ModelConfig, 'updatedAt'> =>
  ({ memoryGB: 9, gpuCapPct: 80, runWhen: 'plugged-in', paused: false, ...o })
const LOOM2 = 'LM-ZZ99-YY88'

beforeAll(async () => {
  env = await setupEnv()
})
beforeEach(async () => {
  await env.clearFirestore()
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

it('ensureUserDoc creates once and keeps createdAt', async () => {
  const alice = as('alice')
  const read = async () => (await getDoc(doc(alice.db, 'users/alice'))).data()

  await ensureUserDoc('alice', 'Alice', alice)
  const created = await read()
  expect(created).toEqual({ displayName: 'Alice', createdAt: expect.any(Timestamp) })

  await ensureUserDoc('alice', 'Alice', alice)
  expect(await read()).toEqual(created)

  await ensureUserDoc('alice', 'Alice Liddell', alice)
  expect(await read()).toEqual({ displayName: 'Alice Liddell', createdAt: created?.createdAt })
})

it('saveMachine keeps createdAt and bumps updatedAt; getMachine reads it back', async () => {
  const alice = as('alice')
  expect(await getMachine('alice', 'm1', alice)).toBeNull()

  await saveMachine('alice', 'm1', machine(), alice)
  const fresh = await getMachine('alice', 'm1', alice)
  expect(fresh).toMatchObject(machine())
  expect(fresh?.createdAt).toBeInstanceOf(Timestamp)
  expect(fresh?.updatedAt).toEqual(fresh?.createdAt)

  const before = hoursAgo(2)
  await seed(env, { 'users/alice/machines/m1': { ...machine(), createdAt: before, updatedAt: before } })
  await saveMachine('alice', 'm1', machine({ freeDiskGB: 300 }), alice)
  const saved = await getMachine('alice', 'm1', alice)
  expect(saved).toEqual({ ...machine({ freeDiskGB: 300 }), createdAt: before, updatedAt: expect.any(Timestamp) })
  expect(saved?.updatedAt.toMillis()).toBeGreaterThan(before.toMillis())
})

it('saveConfig writes users/{uid}/machines/{m}/configs/{loomId}; rejects gpuCapPct 5', async () => {
  const alice = as('alice')
  const read = async () => (await getDoc(doc(alice.db, `users/alice/machines/m1/configs/${LOOM}`))).data()

  await saveConfig('alice', 'm1', LOOM, config(), alice)
  expect(await read()).toEqual({ ...config(), updatedAt: expect.any(Timestamp) })

  await expect(saveConfig('alice', 'm1', LOOM, config({ gpuCapPct: 5 }), alice)).rejects.toThrow(RangeError)
  await expect(saveConfig('alice', 'm1', LOOM, config({ gpuCapPct: 101 }), alice)).rejects.toThrow(RangeError)
  await expect(saveConfig('alice', 'm1', LOOM, config({ gpuCapPct: 50.5 }), alice)).rejects.toThrow(RangeError)
  await expect(saveConfig('alice', 'm1', LOOM, config({ memoryGB: 0 }), alice)).rejects.toThrow(RangeError)
  expect(await read()).toMatchObject(config())
})

it('subscribeConfigs emits by loom ID', async () => {
  const alice = as('alice')
  await saveConfig('alice', 'm1', LOOM, config(), alice)
  const cb = vi.fn()
  const unsubscribe = subscribeConfigs('alice', 'm1', cb, { ctx: alice })
  try {
    await vi.waitFor(() => expect(cb).toHaveBeenLastCalledWith({ [LOOM]: expect.objectContaining(config()) }))
    await saveConfig('alice', 'm1', LOOM2, config({ memoryGB: 4, paused: true }), alice)
    await vi.waitFor(() => expect(cb).toHaveBeenLastCalledWith({
      [LOOM]: { ...config(), updatedAt: expect.any(Timestamp) },
      [LOOM2]: { ...config({ memoryGB: 4, paused: true }), updatedAt: expect.any(Timestamp) },
    }))
  } finally {
    unsubscribe()
  }
})

it('writeUsage writes the member’s day doc; a non-member is rejected', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom(),
    [`looms/${LOOM}/members/alice`]: fx.member('alice'),
    [`looms/${LOOM}/members/bob`]: fx.member('bob'),
  })
  const bob = as('bob')
  const read = async () => (await getDoc(doc(bob.db, `looms/${LOOM}/usage/2026-10-30_bob`))).data()

  await writeUsage(LOOM, 'bob', { day: '2026-10-30', requestsServed: 3, tokensServed: 1200, requestsMade: 2 }, bob)
  expect(await read()).toEqual({ uid: 'bob', day: '2026-10-30', requestsServed: 3, tokensServed: 1200, requestsMade: 2,
    updatedAt: expect.any(Timestamp) })

  // Whole-day totals: a later write replaces the counts.
  await writeUsage(LOOM, 'bob', { day: '2026-10-30', requestsServed: 5, tokensServed: 2000, requestsMade: 2 }, bob)
  expect(await read()).toMatchObject({ requestsServed: 5, tokensServed: 2000, requestsMade: 2 })

  await expect(writeUsage(LOOM, 'carol', { day: '2026-10-30', requestsServed: 1, tokensServed: 1, requestsMade: 1 },
    as('carol'))).rejects.toMatchObject({ code: 'permission-denied' })
})

it('subscribeUsageForDay lists the day’s docs for a member', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom(),
    [`looms/${LOOM}/members/alice`]: fx.member('alice'),
    [`looms/${LOOM}/members/bob`]: fx.member('bob'),
    [`looms/${LOOM}/usage/2026-10-30_alice`]: fx.usage('alice', '2026-10-30', { requestsServed: 7 }),
    [`looms/${LOOM}/usage/2026-10-30_bob`]: fx.usage('bob', '2026-10-30', { requestsMade: 4 }),
    [`looms/${LOOM}/usage/2026-10-29_bob`]: fx.usage('bob', '2026-10-29'),
  })
  const cb = vi.fn<(u: UsageDoc[]) => void>()
  const unsubscribe = subscribeUsageForDay(LOOM, '2026-10-30', cb, { ctx: as('bob') })
  try {
    await vi.waitFor(() => expect(cb).toHaveBeenCalled())
    const days = cb.mock.lastCall?.[0] ?? []
    expect(days.map((u) => [u.uid, u.day]).sort()).toEqual([['alice', '2026-10-30'], ['bob', '2026-10-30']])
    expect(days.find((u) => u.uid === 'alice')).toMatchObject({ requestsServed: 7 })
  } finally {
    unsubscribe()
  }

  const onError = vi.fn()
  const stranger = subscribeUsageForDay(LOOM, '2026-10-30', vi.fn(), { ctx: as('dave'), onError })
  try {
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'permission-denied' })))
  } finally {
    stranger()
  }
})
