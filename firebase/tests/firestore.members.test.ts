import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, collectionGroup, doc, getDoc, getDocs, increment, query, serverTimestamp, setDoc, Timestamp, updateDoc,
  where, writeBatch,
} from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, it } from 'vitest'
import { clientFor, fx, LOOM, seed, setupEnv } from './helpers.ts'

type Client = ReturnType<typeof clientFor>
type Over = Partial<Record<string, unknown>>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const loomPath = `looms/${LOOM}`
const memberPath = (uid: string) => `${loomPath}/members/${uid}`
const requestPath = (uid: string) => `${loomPath}/requests/${uid}`

/**
 * A leave (actor == uid) or remove: delete the member doc, memberCount - 1 (plus any `loom` fields) and delete
 * the request. `count` or `request` false leaves that write out.
 */
function leaveBatch(actor: string, uid: string, { count = true, request = true, loom = {} as Over } = {}) {
  const { db } = as(actor)
  const batch = writeBatch(db)
  batch.delete(doc(db, memberPath(uid)))
  if (count) batch.update(doc(db, loomPath), { memberCount: increment(-1), ...loom })
  if (request) batch.delete(doc(db, requestPath(uid)))
  return batch.commit()
}

beforeAll(async () => {
  env = await setupEnv()
})
// alice owns LOOM (memberCount 2, cap 4); bob is a member and keeps his approved request; carol is pending.
beforeEach(async () => {
  await env.clearFirestore()
  await seed(env, {
    [loomPath]: fx.loom(),
    [memberPath('alice')]: fx.member('alice'),
    [memberPath('bob')]: fx.member('bob'),
    [requestPath('bob')]: fx.request('bob', { status: 'approved', decidedAt: Timestamp.now() }),
    [requestPath('carol')]: fx.request('carol'),
  })
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

// Invariant 7
it('auto-join attempt: requester creates own member doc', async () => {
  const { db } = as('carol')
  const carol = fx.member('carol', { joinedAt: serverTimestamp() })
  await assertFails(setDoc(doc(db, memberPath('carol')), carol))
  const batch = writeBatch(db)
  batch.set(doc(db, memberPath('carol')), carol)
  batch.update(doc(db, loomPath), { memberCount: increment(1) })
  await assertFails(batch.commit())
})

it('auto-join attempt: owner role on an existing loom', async () => {
  await assertFails(setDoc(doc(as('carol').db, memberPath('carol')), fx.member('carol', { role: 'owner',
    joinedAt: serverTimestamp() })))
})

it('members read members; others cannot', async () => {
  const bob = as('bob')
  await assertSucceeds(getDoc(doc(bob.db, memberPath('alice'))))
  await assertSucceeds(getDocs(collection(bob.db, `${loomPath}/members`)))
  for (const uid of ['carol', 'dave']) {
    const other = as(uid)
    await assertFails(getDoc(doc(other.db, memberPath('alice'))))
    await assertFails(getDocs(collection(other.db, `${loomPath}/members`)))
  }
})

it('a member leaves', async () => {
  await assertSucceeds(leaveBatch('bob', 'bob'))
})

it('leave without the count / without deleting the request', async () => {
  await assertFails(leaveBatch('bob', 'bob', { count: false }))
  await assertFails(leaveBatch('bob', 'bob', { request: false }))
})

it('leave that also changes the cap', async () => {
  await assertFails(leaveBatch('bob', 'bob', { loom: { cap: 3 } }))
})

it('owner removes a member', async () => {
  await assertSucceeds(leaveBatch('alice', 'bob'))
})

it('owner cannot remove or leave as owner', async () => {
  await assertFails(leaveBatch('alice', 'alice'))
})

// carol is a member here, so only the rule (not a missing doc) can deny the delete.
it('a member cannot remove another member', async () => {
  await seed(env, {
    [loomPath]: fx.loom({ memberCount: 3 }),
    [memberPath('carol')]: fx.member('carol'),
    [requestPath('carol')]: fx.request('carol', { status: 'approved', decidedAt: Timestamp.now() }),
  })
  await assertFails(leaveBatch('bob', 'carol'))
})

it('a member updates own machine fields', async () => {
  await assertSucceeds(updateDoc(doc(as('bob').db, memberPath('bob')), { nodeId: 'e'.repeat(64),
    machine: { ...fx.member('bob').machine, name: 'Studio' }, city: 'Sofia' }))
})

it('member changing role', async () => {
  await assertFails(updateDoc(doc(as('bob').db, memberPath('bob')), { role: 'owner' }))
})

it('a member cannot edit another member', async () => {
  await assertFails(updateDoc(doc(as('bob').db, memberPath('alice')), { city: 'Sofia' }))
})

// Invariant 9a
it('my memberships by collection group', async () => {
  const members = () => collectionGroup(as('bob').db, 'members')
  await assertSucceeds(getDocs(query(members(), where('uid', '==', 'bob'))))
  await assertFails(getDocs(members()))
  await assertFails(getDocs(query(members(), where('uid', '==', 'alice'))))
})
