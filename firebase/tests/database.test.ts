import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  get, goOffline, onDisconnect, ref, remove, runTransaction, serverTimestamp, set, update, type Database,
} from 'firebase/database'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, LOOM, seedRtdb, setupEnv } from './helpers.ts'

type Client = ReturnType<typeof clientFor>
type Over = Partial<Record<string, unknown>>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const aclPath = `acl/${LOOM}`
const memberPath = (uid: string) => `${aclPath}/members/${uid}`
const presencePath = (machineId: string) => `presence/${LOOM}/${machineId}`
const headPath = `head/${LOOM}`

// alice owns LOOM, bob is a member; carol and dave are not in /acl.
const seedAcl = () => seedRtdb(env, aclPath, { owner: 'alice', members: { alice: true, bob: true } })
const dropAcl = () => seedRtdb(env, aclPath, null)

/** A valid presence for one of `uid`'s machines; overrides `o` are spread last. */
const presence = (uid: string, o: Over = {}) => ({ uid, state: 'idle', load: 0, givenMemoryGB: 12,
  lastSeen: serverTimestamp(), ...o })
const head = (uid: string) => ({ machineId: `m-${uid}`, uid, since: serverTimestamp() })

/** A head claim that always writes (never aborts), so only the rules decide. */
const claim = (db: Database, uid: string) => runTransaction(ref(db, headPath), () => head(uid))

/** A value read with rules disabled. */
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
  await env.clearDatabase()
  await seedAcl()
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

// /acl
it('creator claims owner and self-membership in one update', async () => {
  await dropAcl()
  await assertSucceeds(update(ref(as('alice').rtdb, aclPath), { owner: 'alice', 'members/alice': true }))
})

it('a second user cannot claim an owned loom', async () => {
  await assertFails(update(ref(as('carol').rtdb, aclPath), { owner: 'carol', 'members/carol': true }))
})

it('owner adds a member; member cannot add; non-member cannot add self', async () => {
  await assertSucceeds(set(ref(as('alice').rtdb, memberPath('carol')), true))
  await assertFails(set(ref(as('bob').rtdb, memberPath('dave')), true))
  await assertFails(set(ref(as('dave').rtdb, memberPath('dave')), true))
})

it('member removes self; member cannot remove another', async () => {
  await assertSucceeds(remove(ref(as('bob').rtdb, memberPath('bob'))))
  await seedAcl()
  await assertFails(remove(ref(as('bob').rtdb, memberPath('alice'))))
})

it('owner hands owner to a member; not to a non-member; member cannot take it', async () => {
  await assertSucceeds(set(ref(as('alice').rtdb, `${aclPath}/owner`), 'bob'))
  await seedAcl()
  await assertFails(set(ref(as('alice').rtdb, `${aclPath}/owner`), 'carol'))
  await assertFails(set(ref(as('bob').rtdb, `${aclPath}/owner`), 'bob'))
})

it('owner deletes the whole entry; member cannot', async () => {
  await assertSucceeds(remove(ref(as('alice').rtdb, aclPath)))
  await seedAcl()
  await assertFails(remove(ref(as('bob').rtdb, aclPath)))
})

it('anyone signed in reads an absent entry; non-member cannot read an existing one', async () => {
  await dropAcl()
  await assertSucceeds(get(ref(as('dave').rtdb, aclPath)))
  await seedAcl()
  await assertFails(get(ref(as('dave').rtdb, aclPath)))
})

it('owner drops an absent entry (a no-op)', async () => {
  await dropAcl()
  await assertSucceeds(remove(ref(as('alice').rtdb, aclPath)))
})

it('one update hands owner to a uid it also adds to members', async () => {
  await assertSucceeds(update(ref(as('alice').rtdb, aclPath), { 'members/carol': true, owner: 'carol' }))
})

it('a hand-over that removes the new owner from members', async () => {
  await assertFails(update(ref(as('alice').rtdb, aclPath), { owner: 'bob', 'members/bob': null }))
})

// /presence
it('member writes own presence', async () => {
  await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob')))
})

it('non-member cannot write presence', async () => {
  await assertFails(set(ref(as('dave').rtdb, presencePath('m-dave')), presence('dave')))
})

it('presence uid must be the writer', async () => {
  await assertFails(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('alice')))
})

it("cannot overwrite another member's machine", async () => {
  await seedRtdb(env, presencePath('m-alice'), presence('alice'))
  await assertFails(set(ref(as('bob').rtdb, presencePath('m-alice')), presence('bob')))
})

it('member removes own presence', async () => {
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await assertSucceeds(remove(ref(as('bob').rtdb, presencePath('m-bob'))))
})

it('invalid state, load 1.5, unknown field', async () => {
  for (const o of [{ state: 'running' }, { load: 1.5 }, { extra: true }]) {
    await assertFails(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', o)))
  }
})

it('layers needs both ends', async () => {
  await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { layers: [0, 16] })))
  for (const layers of [5, [3]]) {
    await assertFails(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { layers })))
  }
})

it('standby is an optional boolean', async () => {
  await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { standby: true })))
  await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob')))
  await assertFails(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { standby: 'yes' })))
})

it('members read presence; non-members cannot', async () => {
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await assertSucceeds(get(ref(as('bob').rtdb, `presence/${LOOM}`)))
  await assertFails(get(ref(as('dave').rtdb, `presence/${LOOM}`)))
})

// /head
it('online member claims an empty head', async () => {
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  const result = await assertSucceeds(claim(as('bob').rtdb, 'bob'))
  expect(result.committed).toBe(true)
})

it('claim without own presence', async () => {
  await assertFails(claim(as('bob').rtdb, 'bob'))
})

it('claim while the holder is online', async () => {
  await seedRtdb(env, presencePath('m-alice'), presence('alice'))
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await seedRtdb(env, headPath, head('alice'))
  await assertFails(claim(as('bob').rtdb, 'bob'))
})

it('claim when the holder is offline (no presence)', async () => {
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await seedRtdb(env, headPath, head('alice'))
  const result = await assertSucceeds(claim(as('bob').rtdb, 'bob'))
  expect(result.committed).toBe(true)
})

// The head is claimable once the holder's presence is gone, so this delete branch guards the head too.
it("a member cannot remove another member's presence to take the head", async () => {
  await seedRtdb(env, presencePath('m-alice'), presence('alice'))
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await seedRtdb(env, headPath, head('alice'))
  const bob = as('bob')
  await assertFails(remove(ref(bob.rtdb, presencePath('m-alice'))))
  await assertFails(claim(bob.rtdb, 'bob'))
  expect(await readAsAdmin(headPath)).toMatchObject({ machineId: 'm-alice', uid: 'alice' })
})

it('holder releases; non-holder cannot release while holder online', async () => {
  await seedRtdb(env, presencePath('m-alice'), presence('alice'))
  await seedRtdb(env, headPath, head('alice'))
  await assertSucceeds(remove(ref(as('alice').rtdb, headPath)))
  await seedRtdb(env, headPath, head('alice'))
  await assertFails(remove(ref(as('bob').rtdb, headPath)))
})

it('non-member cannot read head', async () => {
  await seedRtdb(env, presencePath('m-alice'), presence('alice'))
  await seedRtdb(env, headPath, head('alice'))
  await assertFails(get(ref(as('dave').rtdb, headPath)))
})

// Deletes and onDisconnect
it('owner removes a stale presence and a stale head of another member', async () => {
  await seedRtdb(env, presencePath('m-bob'), presence('bob'))
  await seedRtdb(env, headPath, head('bob'))
  const alice = as('alice')
  await assertSucceeds(remove(ref(alice.rtdb, headPath)))
  await assertSucceeds(remove(ref(alice.rtdb, presencePath('m-bob'))))
})

it('deleting an absent presence or head is a no-op', async () => {
  const bob = as('bob')
  await assertSucceeds(remove(ref(bob.rtdb, presencePath('m-bob'))))
  await assertSucceeds(remove(ref(bob.rtdb, headPath)))
})

it('a member removed from /acl still loses presence and head on disconnect', async () => {
  const bob = as('bob')
  const mine = ref(bob.rtdb, presencePath('m-bob'))
  await assertSucceeds(set(mine, presence('bob')))
  expect((await assertSucceeds(claim(bob.rtdb, 'bob'))).committed).toBe(true)
  await assertSucceeds(onDisconnect(mine).remove())
  await assertSucceeds(onDisconnect(ref(bob.rtdb, headPath)).remove())
  await assertSucceeds(remove(ref(as('alice').rtdb, memberPath('bob'))))
  expect(await readAsAdmin(presencePath('m-bob'))).not.toBeNull()
  expect(await readAsAdmin(headPath)).not.toBeNull()
  goOffline(bob.rtdb)
  await vi.waitFor(async () => {
    expect(await readAsAdmin(presencePath('m-bob'))).toBeNull()
    expect(await readAsAdmin(headPath)).toBeNull()
  }, { timeout: 10_000, interval: 200 })
})
