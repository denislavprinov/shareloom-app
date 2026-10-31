import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { get, ref, type Database } from 'firebase/database'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, fx, hoursAgo, LOOM, seed, seedRtdb, setupEnv } from '../../firebase/tests/helpers'
import { LOOM_ID_RE } from '../checks/loomId'
import { retainRealtime } from './connection'
import { closeLoom, createLoom, getLoom, subscribePublicLooms, updateLoom, type MemberSeed, type NewLoom } from './looms'
import type { Loom, MachineSnapshot, Minimums } from './types'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const newLoom: NewLoom = { name: 'Night shift', description: 'Late-night coding', modelId: 'qwen3-8b-q4km',
  network: 'internet', layout: 'copies', visibility: 'public', cap: 4, minimums: fx.minimums() as Minimums }
const aliceSeed: MemberSeed = { uid: 'alice', displayName: 'Alice', nodeId: 'a'.repeat(64), city: null,
  machine: fx.snapshot({ machineId: 'm-alice' }) as MachineSnapshot }
const lanSpeeds = { downMbps: null, upMbps: null, latencyMs: null }

/** An RTDB value read with rules disabled. */
async function readAsAdmin(path: string): Promise<unknown> {
  let value: unknown
  await env.withSecurityRulesDisabled(async (c) => {
    value = (await get(ref(c.database() as unknown as Database, path))).val()
  })
  return value
}

beforeAll(async () => {
  env = await setupEnv()
})
beforeEach(async () => {
  await env.clearFirestore()
  await env.clearDatabase()
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

it('createLoom writes the loom, the owner member and /acl', async () => {
  const alice = as('alice')
  const id = await createLoom(newLoom, aliceSeed, alice)
  expect(id).toMatch(LOOM_ID_RE)
  const loom = await getLoom(id, alice)
  expect(loom).toMatchObject({ id, memberCount: 1, status: 'open', ownerUid: 'alice' })
  expect(loom?.layout).toBe('copies')
  const release = retainRealtime(alice)   // the mirror's own release takes alice.rtdb offline (Task 6 note)
  try {
    await vi.waitFor(async () => expect((await get(ref(alice.rtdb, `acl/${id}`))).val()).toEqual({ owner: 'alice', members: { alice: true } }))
  } finally { release() }

  // A lan loom always splits, even when the input says copies (the rules deny a lan doc with copies).
  const lanId = await createLoom({ ...newLoom, network: 'lan', layout: 'copies', minimums: { ...newLoom.minimums, ...lanSpeeds } },
    aliceSeed, alice, { aclDelaysMs: [0, 0] })
  expect((await getLoom(lanId, alice))?.layout).toBe('split')
})

it('toLoom reads a legacy doc as copies (internet) or split (lan)', async () => {
  await seed(env, {
    'looms/LM-AAAA-0001': fx.legacyLoom(),
    'looms/LM-AAAA-0002': fx.legacyLoom({ network: 'lan', minimums: fx.minimums(lanSpeeds) }),
  })
  const dave = as('dave')
  expect(await getLoom('LM-AAAA-0001', dave)).toMatchObject({ network: 'internet', layout: 'copies' })
  expect(await getLoom('LM-AAAA-0002', dave)).toMatchObject({ network: 'lan', layout: 'split' })
})

it('createLoom succeeds when the acl write is denied', async () => {
  const alice = as('alice')
  const id = 'LM-DENY-0001'
  const squatted = { owner: 'dave', members: { dave: true } }
  await seedRtdb(env, `acl/${id}`, squatted)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await expect(createLoom(newLoom, aliceSeed, alice, { newId: () => id, aclDelaysMs: [0, 0] })).resolves.toBe(id)
    expect(await getLoom(id, alice)).toMatchObject({ id, memberCount: 1, status: 'open', ownerUid: 'alice' })
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(`/acl create for ${id} failed`),
      expect.anything()))
    expect(await readAsAdmin(`acl/${id}`)).toEqual(squatted)
  } finally {
    warn.mockRestore()
  }
})

it('createLoom trims the name', async () => {
  const alice = as('alice')
  const id = await createLoom({ ...newLoom, name: '  Night shift \n', description: ' Late-night coding  ' }, aliceSeed,
    alice, { aclDelaysMs: [0, 0] })
  expect(await getLoom(id, alice)).toMatchObject({ name: 'Night shift', description: 'Late-night coding' })
})

it('getLoom returns a private loom by ID and null for a missing one', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ visibility: 'private' }) })
  const dave = as('dave')
  expect(await getLoom(LOOM, dave)).toMatchObject({ id: LOOM, visibility: 'private', name: 'Test loom' })
  expect(await getLoom('LM-ZZZZ-ZZZZ', dave)).toBeNull()
})

it('subscribePublicLooms emits only public open internet looms, newest first', async () => {
  await seed(env, {
    'looms/LM-AAAA-0001': fx.loom({ createdAt: hoursAgo(3) }),
    'looms/LM-AAAA-0002': fx.loom({ createdAt: hoursAgo(1) }),
    'looms/LM-AAAA-0003': fx.loom({ visibility: 'private', createdAt: hoursAgo(2) }),
    'looms/LM-AAAA-0004': fx.loom({ status: 'closed', createdAt: hoursAgo(2) }),
    'looms/LM-AAAA-0005': fx.loom({ network: 'lan', minimums: fx.minimums(lanSpeeds), createdAt: hoursAgo(2) }),
  })
  const dave = as('dave')
  const cb = vi.fn<(l: Loom[]) => void>()
  const unsubscribe = subscribePublicLooms(cb, { ctx: dave })
  try {
    await vi.waitFor(() => expect(cb).toHaveBeenCalled())
    expect(cb.mock.lastCall?.[0].map((l) => l.id)).toEqual(['LM-AAAA-0002', 'LM-AAAA-0001'])
  } finally {
    unsubscribe()
  }

  const newest = vi.fn<(l: Loom[]) => void>()
  const unsubscribeNewest = subscribePublicLooms(newest, { ctx: dave, max: 1 })
  try {
    await vi.waitFor(() => expect(newest).toHaveBeenCalled())
    expect(newest.mock.lastCall?.[0].map((l) => l.id)).toEqual(['LM-AAAA-0002'])
  } finally {
    unsubscribeNewest()
  }
})

it('updateLoom applies a patch; cap below memberCount rejects', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ memberCount: 3 }) })
  const alice = as('alice')
  await updateLoom(LOOM, { name: 'Renamed loom', visibility: 'private', cap: 6 }, alice)
  expect(await getLoom(LOOM, alice)).toMatchObject({ name: 'Renamed loom', visibility: 'private', cap: 6, memberCount: 3 })

  await expect(updateLoom(LOOM, { cap: 2 }, alice)).rejects.toMatchObject({ code: 'permission-denied' })
  expect(await getLoom(LOOM, alice)).toMatchObject({ cap: 6 })
})

it('closeLoom closes and drops /acl', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ memberCount: 1 }), [`looms/${LOOM}/members/alice`]: fx.member('alice') })
  await seedRtdb(env, `acl/${LOOM}`, { owner: 'alice', members: { alice: true } })
  const alice = as('alice')
  await closeLoom(LOOM, alice)
  expect(await getLoom(LOOM, alice)).toMatchObject({ status: 'closed' })
  const release = retainRealtime(alice)
  try {
    await vi.waitFor(async () => expect((await get(ref(alice.rtdb, `acl/${LOOM}`))).exists()).toBe(false))
  } finally { release() }
})
