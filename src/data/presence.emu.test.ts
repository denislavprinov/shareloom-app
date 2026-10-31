import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { get, goOffline, goOnline, ref, type Database } from 'firebase/database'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, LOOM, seedRtdb, setupEnv } from '../../firebase/tests/helpers'
import {
  claimHead, createPresenceWriter, releaseHead, subscribeHead, subscribePresence, type PresenceInput, type PresenceWriter,
} from './presence'
import type { Head, Presence } from './types'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const cleanups: (() => unknown)[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const presencePath = (machineId: string) => `presence/${LOOM}/${machineId}`
const headPath = `head/${LOOM}`
const base: PresenceInput = { state: 'idle', load: 0.31, givenMemoryGB: 12, layers: null, nodeAddr: null }
const waitLong = { timeout: 10_000, interval: 100 }

/** An RTDB value read with rules disabled. */
async function readAsAdmin(path: string): Promise<unknown> {
  let value: unknown
  await env.withSecurityRulesDisabled(async (c) => {
    value = (await get(ref(c.database() as unknown as Database, path))).val()
  })
  return value
}

/** Starts a presence writer for `m-<uid>` and waits until the server has it; stopped in `afterEach`. */
async function online(client: Client, uid: string, p: PresenceInput = base): Promise<PresenceWriter> {
  const writer = createPresenceWriter(LOOM, `m-${uid}`, uid, { ctx: client })
  cleanups.push(() => writer.stop())
  writer.write(p)
  await vi.waitFor(async () => expect(await readAsAdmin(presencePath(`m-${uid}`))).not.toBeNull(), waitLong)
  return writer
}

/** Every value `subscribePresence` delivers to `client`; unsubscribed in `afterEach`. */
function watchPresence(client: Client): Record<string, Presence>[] {
  const seen: Record<string, Presence>[] = []
  cleanups.push(subscribePresence(LOOM, (byMachine) => seen.push(byMachine), { ctx: client }))
  return seen
}

beforeAll(async () => {
  env = await setupEnv()
})
beforeEach(async () => {
  await env.clearDatabase()
  await seedRtdb(env, `acl/${LOOM}`, { owner: 'alice', members: { alice: true, bob: true } })
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

it('createPresenceWriter writes bob’s presence, readable by alice', async () => {
  const seen = watchPresence(as('alice'))
  await online(as('bob'), 'bob', { state: 'serving', load: 0.4200001, givenMemoryGB: 16, layers: [0, 15], nodeAddr: null })
  await vi.waitFor(() => expect(seen.at(-1)?.['m-bob']).toEqual({
    uid: 'bob', state: 'serving', load: 0.4, givenMemoryGB: 16, layers: [0, 15], nodeAddr: null, lastSeen: expect.any(Number),
  }), waitLong)
  expect(seen.at(-1)?.['m-bob']).not.toHaveProperty('standby')
})

it('standby round-trips; absent otherwise', async () => {
  const seen = watchPresence(as('alice'))
  await online(as('bob'), 'bob', { state: 'idle', load: 0, givenMemoryGB: 16, layers: null, nodeAddr: null, standby: true })
  await vi.waitFor(() => expect(seen.at(-1)?.['m-bob']).toMatchObject({ standby: true }), waitLong)
})

it('presence disappears when bob goes offline', async () => {
  const seen = watchPresence(as('alice'))
  const bob = as('bob')
  await online(bob, 'bob')
  await vi.waitFor(() => expect(seen.at(-1)?.['m-bob']).toMatchObject({ uid: 'bob', layers: null, nodeAddr: null }), waitLong)

  goOffline(bob.rtdb)
  await vi.waitFor(() => expect(seen.at(-1)).not.toHaveProperty('m-bob'), waitLong)

  // Back online, the writer publishes again at once and re-arms onDisconnect.
  goOnline(bob.rtdb)
  await vi.waitFor(() => expect(seen.at(-1)?.['m-bob']).toMatchObject({ uid: 'bob', state: 'idle' }), waitLong)
  goOffline(bob.rtdb)
  await vi.waitFor(() => expect(seen.at(-1)).not.toHaveProperty('m-bob'), waitLong)
  goOnline(bob.rtdb)
})

it('claims an empty head', async () => {
  const alice = as('alice')
  const heads: (Head | null)[] = []
  cleanups.push(subscribeHead(LOOM, (h) => heads.push(h), { ctx: alice }))
  const bob = as('bob')
  await online(bob, 'bob')
  expect(await claimHead(LOOM, 'm-bob', 'bob', bob)).toBe(true)
  await vi.waitFor(() => expect(heads.at(-1)).toEqual({ machineId: 'm-bob', uid: 'bob', since: expect.any(Number) }), waitLong)
})

it('does not claim while the holder is online', async () => {
  const alice = as('alice')
  const bob = as('bob')
  await online(alice, 'alice')
  await online(bob, 'bob')
  expect(await claimHead(LOOM, 'm-alice', 'alice', alice)).toBe(true)
  expect(await claimHead(LOOM, 'm-bob', 'bob', bob)).toBe(false)
  expect(await readAsAdmin(headPath)).toMatchObject({ machineId: 'm-alice', uid: 'alice' })

  // The holder's repeat claim aborts on its own claim and still reports it holds the head.
  expect(await claimHead(LOOM, 'm-alice', 'alice', alice)).toBe(true)
})

it('claims when the holder is offline', async () => {
  const alice = as('alice')
  const bob = as('bob')
  await online(alice, 'alice')
  expect(await claimHead(LOOM, 'm-alice', 'alice', alice)).toBe(true)
  await seedRtdb(env, presencePath('m-alice'), null)
  await online(bob, 'bob')
  expect(await claimHead(LOOM, 'm-bob', 'bob', bob)).toBe(true)
  expect(await readAsAdmin(headPath)).toMatchObject({ machineId: 'm-bob', uid: 'bob' })
})

it('releaseHead clears only my claim', async () => {
  const alice = as('alice')
  const bob = as('bob')
  await online(alice, 'alice')
  await online(bob, 'bob')
  expect(await claimHead(LOOM, 'm-alice', 'alice', alice)).toBe(true)

  await releaseHead(LOOM, 'm-bob', bob)
  expect(await readAsAdmin(headPath)).toMatchObject({ machineId: 'm-alice', uid: 'alice' })

  await releaseHead(LOOM, 'm-alice', alice)
  expect(await readAsAdmin(headPath)).toBeNull()

  // A fresh client's cache is cold: its first attempt sees no head, and the release still reaches the server.
  expect(await claimHead(LOOM, 'm-alice', 'alice', alice)).toBe(true)
  await releaseHead(LOOM, 'm-alice', as('alice'))
  expect(await readAsAdmin(headPath)).toBeNull()
})
