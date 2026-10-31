import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, collectionGroup, doc, getDoc, getDocs, increment, query, serverTimestamp, setDoc, Timestamp, updateDoc,
  where, writeBatch, type QueryConstraint,
} from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest'
import { clientFor, fx, hoursAgo, LOOM, seed, setupEnv } from './helpers.ts'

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

/** A request (create or re-request) from `actor`, written to `requests/{uid}` with the full JoinRequestDoc. */
const requestAs = (actor: string, o: Over = {}, uid = actor): Promise<void> =>
  setDoc(doc(as(actor).db, requestPath(uid)), fx.request(uid, { createdAt: serverTimestamp(), ...o }))

/**
 * The owner's approval: the request, the member doc and memberCount + 1. `member` or `count` false leaves that
 * write out. The fixture member's `machineId` (`m-<uid>`) and `nodeId` match the fixture request's.
 */
function approveBatch(actor: string, uid: string, { member = true, count = true, memberOver = {} as Over } = {}) {
  const { db } = as(actor)
  const batch = writeBatch(db)
  batch.update(doc(db, requestPath(uid)), { status: 'approved', decidedAt: serverTimestamp() })
  if (member) batch.set(doc(db, memberPath(uid)), fx.member(uid, { joinedAt: serverTimestamp(), ...memberOver }))
  if (count) batch.update(doc(db, loomPath), { memberCount: increment(1) })
  return batch.commit()
}

const groupQuery = (actor: string, group: string, ...filters: QueryConstraint[]) =>
  getDocs(query(collectionGroup(as(actor).db, group), ...filters))

beforeAll(async () => {
  env = await setupEnv()
})
// alice owns LOOM (memberCount 2, cap 4); bob is a member and keeps his approved request. carol has no request
// here; the `carol's pending request` block adds it.
beforeEach(async () => {
  await env.clearFirestore()
  await seed(env, {
    [loomPath]: fx.loom(),
    [memberPath('alice')]: fx.member('alice'),
    [memberPath('bob')]: fx.member('bob'),
    [requestPath('bob')]: fx.request('bob', { status: 'approved', decidedAt: Timestamp.now() }),
  })
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

// Invariant 5
it('requests to join an open loom', async () => {
  await assertSucceeds(requestAs('carol'))
})

it('cannot request for someone else', async () => {
  await assertFails(requestAs('carol', {}, 'dave'))
})

it('cannot request a closed loom', async () => {
  await seed(env, { [loomPath]: fx.loom({ status: 'closed' }) })
  await assertFails(requestAs('carol'))
})

// bob's request is withdrawn here, so only the membership check can deny the re-request.
it('a member cannot request', async () => {
  await seed(env, { [requestPath('bob')]: fx.request('bob', { status: 'withdrawn' }) })
  await assertFails(requestAs('bob'))
})

it('allPass must be true', async () => {
  await assertFails(requestAs('carol', { allPass: false }))
})

it('every present check must pass', async () => {
  const { checks } = fx.request('carol')
  await assertFails(requestAs('carol', { checks: { ...checks, ram: { ...checks.ram, pass: false } } }))
  await assertFails(requestAs('carol', { checks: { ...checks,
    'same-network': { value: 'Other network', minimum: 'Same network', pass: false } } }))
})

// The split join check has no whole-model row: checksPass allows the key but never requires it.
it('a split loom request needs no whole-model check', async () => {
  await seed(env, { [loomPath]: fx.loom({ layout: 'split' }) })
  const { 'whole-model': _w, ...checks } = fx.request('carol').checks
  await assertSucceeds(requestAs('carol', { checks }))
})

it('unknown check keys are rejected', async () => {
  const { checks } = fx.request('carol')
  await assertFails(requestAs('carol', { checks: { ...checks, gpuVendor: { value: 'Apple', minimum: 'Any', pass: true } } }))
})

it('re-request after withdrawing, any time', async () => {
  await seed(env, { [requestPath('carol')]: fx.request('carol', { status: 'withdrawn' }) })
  await assertSucceeds(requestAs('carol'))
})

it('re-request within 24 h of a decline', async () => {
  await seed(env, { [requestPath('carol')]: fx.request('carol', { status: 'declined', decidedAt: hoursAgo(23) }) })
  await assertFails(requestAs('carol'))
})

it('re-request after 24 h of a decline', async () => {
  await seed(env, { [requestPath('carol')]: fx.request('carol', { status: 'declined', decidedAt: hoursAgo(25) }) })
  await assertSucceeds(requestAs('carol'))
})

it('cannot reopen an approved request', async () => {
  await seed(env, { [requestPath('carol')]: fx.request('carol', { status: 'approved', decidedAt: Timestamp.now() }) })
  await assertFails(requestAs('carol'))
})

// Invariant 9a, on create
it('uid must equal the doc ID', async () => {
  await assertFails(requestAs('carol', { uid: 'dave' }))
})

it("ownerUid must be the loom's owner on create", async () => {
  await assertFails(requestAs('carol', { ownerUid: 'bob' }))
})

describe("carol's pending request", () => {
  beforeEach(async () => {
    await seed(env, { [requestPath('carol')]: fx.request('carol') })
  })

  // Invariant 6
  it('requester withdraws a pending request', async () => {
    await assertSucceeds(updateDoc(doc(as('carol').db, requestPath('carol')), { status: 'withdrawn' }))
  })

  // With and without `decidedAt`: status alone has the withdraw shape, so only the target status can deny it.
  it('requester cannot approve or decline', async () => {
    const { db } = as('carol')
    for (const status of ['approved', 'declined']) {
      await assertFails(updateDoc(doc(db, requestPath('carol')), { status }))
      await assertFails(updateDoc(doc(db, requestPath('carol')), { status, decidedAt: serverTimestamp() }))
    }
  })

  it('owner declines', async () => {
    await assertSucceeds(updateDoc(doc(as('alice').db, requestPath('carol')), { status: 'declined',
      decidedAt: serverTimestamp() }))
  })

  it('owner approves with member and count', async () => {
    await assertSucceeds(approveBatch('alice', 'carol'))
  })

  it('approve without the member doc', async () => {
    await assertFails(approveBatch('alice', 'carol', { member: false }))
  })

  it('approve without the count', async () => {
    await assertFails(approveBatch('alice', 'carol', { count: false }))
  })

  it('approve when full', async () => {
    await seed(env, { [loomPath]: fx.loom({ memberCount: 4 }) })
    await assertFails(approveBatch('alice', 'carol'))
  })

  it('non-owner approve', async () => {
    await assertFails(approveBatch('bob', 'carol'))
  })

  it('approve into a closed loom', async () => {
    await seed(env, { [loomPath]: fx.loom({ status: 'closed' }) })
    await assertFails(approveBatch('alice', 'carol'))
  })

  // Invariant 7: the approval's member doc copies the request's machine and node.
  it("member doc must match the request's machine and node", async () => {
    await assertFails(approveBatch('alice', 'carol', { memberOver: { nodeId: 'e'.repeat(64) } }))
  })

  // Invariant 8
  it('requester reads own request; owner reads all; others cannot', async () => {
    await assertSucceeds(getDoc(doc(as('carol').db, requestPath('carol'))))
    await assertSucceeds(getDocs(collection(as('alice').db, `${loomPath}/requests`)))
    await assertFails(getDoc(doc(as('bob').db, requestPath('carol'))))
    await assertFails(getDocs(collection(as('dave').db, `${loomPath}/requests`)))
  })

  // Invariant 9a
  it('my requests by collection group', async () => {
    await assertSucceeds(groupQuery('carol', 'requests', where('uid', '==', 'carol')))
    await assertFails(groupQuery('carol', 'requests', where('uid', '==', 'bob')))
  })

  it("owner's pending requests by collection group", async () => {
    await assertSucceeds(groupQuery('alice', 'requests', where('ownerUid', '==', 'alice'), where('status', '==', 'pending')))
    await assertFails(groupQuery('alice', 'requests', where('ownerUid', '==', 'alice')))
    await assertFails(groupQuery('dave', 'requests', where('ownerUid', '==', 'alice')))
    await assertFails(groupQuery('dave', 'requests', where('ownerUid', '==', 'alice'), where('status', '==', 'pending')))
  })

  it('transfer updates ownerUid on pending requests in the same batch', async () => {
    const { db } = as('alice')
    const batch = writeBatch(db)
    batch.update(doc(db, loomPath), { ownerUid: 'bob', ownerName: 'Bob', updatedAt: serverTimestamp() })
    batch.update(doc(db, memberPath('alice')), { role: 'member' })
    batch.update(doc(db, memberPath('bob')), { role: 'owner' })
    batch.update(doc(db, requestPath('carol')), { ownerUid: 'bob' })
    await assertSucceeds(batch.commit())
  })

  it('changing ownerUid outside a transfer', async () => {
    await assertFails(updateDoc(doc(as('alice').db, requestPath('carol')), { ownerUid: 'bob' }))
  })
})
