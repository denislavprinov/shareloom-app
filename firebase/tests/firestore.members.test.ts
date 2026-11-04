import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, collectionGroup, deleteField, doc, getDoc, getDocs, increment, query, serverTimestamp, setDoc, Timestamp,
  updateDoc, where, writeBatch,
} from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest'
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

// Amounts. `seedLoom` sets the loom; 7.3 GB is 73 tenths, the model's memory on a copies loom.
describe('given amounts', () => {
  const seedLoom = (o: Over, members: Record<string, unknown> = {}) => seed(env, {
    [loomPath]: fx.loom(o),
    ...Object.fromEntries(Object.entries(members).map(([uid, m]) => [memberPath(uid), m as Over])),
  })
  const seedStamped = () => seedLoom({ givenTotalTenths: 146 }, { alice: fx.givenMember('alice'), bob: fx.givenMember('bob') })

  /** The one-time stamp: my member doc gains its amount and the loom's total moves. `total` null leaves that write out. */
  function stampBatch(actor: string, uid: string,
    { member = { givenMemoryGB: 7.3, computePct: 100 } as Over, total = increment(73) as unknown, loom = {} as Over } = {}) {
    const { db } = as(actor)
    const batch = writeBatch(db)
    batch.update(doc(db, memberPath(uid)), member)
    if (total !== null) batch.update(doc(db, loomPath), { givenTotalTenths: total, ...loom })
    return batch.commit()
  }

  it('given is write-once', async () => {
    await seedLoom({ layout: 'split', givenTotalTenths: 146 }, { alice: fx.givenMember('alice'), bob: fx.givenMember('bob') })
    const amounts = { givenMemoryGB: 8, computePct: 50 }
    await assertFails(stampBatch('bob', 'bob', { member: amounts, total: increment(7) }))
    await assertFails(stampBatch('alice', 'bob', { member: amounts, total: increment(7) }))
    await assertFails(updateDoc(doc(as('bob').db, memberPath('bob')), { computePct: 50 }))
    await assertFails(updateDoc(doc(as('alice').db, memberPath('bob')), { computePct: 50 }))
    await assertFails(updateDoc(doc(as('bob').db, memberPath('bob')), { givenMemoryGB: deleteField(), computePct: deleteField() }))
  })

  // The owner's memberCount drift (`membershipCount`'s known gap) lets this loom write through, so only the member rule's
  // write-once can deny a change to the owner's own amount.
  it('given is write-once: an owner cannot re-stamp under a count drift', async () => {
    await seedLoom({ layout: 'split', givenTotalTenths: 146 }, { alice: fx.givenMember('alice'), bob: fx.givenMember('bob') })
    const { db } = as('alice')
    const batch = writeBatch(db)
    batch.update(doc(db, memberPath('alice')), { givenMemoryGB: 8 })
    batch.update(doc(db, loomPath), { memberCount: increment(1), givenTotalTenths: increment(80) })
    await assertFails(batch.commit())
  })

  it('an amount cannot change alongside the machine fields', async () => {
    await seedLoom({ layout: 'split' }, { alice: fx.member('alice'), bob: fx.member('bob') })
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 8, computePct: 50, city: 'Sofia' }, total: 80 }))
  })

  it('leave/remove subtract the amount', async () => {
    await seedStamped()
    for (const actor of ['bob', 'alice']) {
      await assertFails(leaveBatch(actor, 'bob'))                   // the total unchanged
      await assertFails(leaveBatch(actor, 'bob', { loom: { givenTotalTenths: 72 } }))
      await assertFails(leaveBatch(actor, 'bob', { loom: { givenTotalTenths: 74 } }))
    }
    await assertSucceeds(leaveBatch('bob', 'bob', { loom: { givenTotalTenths: 73 } }))
    await seedStamped()
    await assertSucceeds(leaveBatch('alice', 'bob', { loom: { givenTotalTenths: increment(-73) } }))
  })

  it('leave/remove: the total is never what blocks a leave', async () => {
    await seedLoom({ givenTotalTenths: 10 }, { alice: fx.member('alice'), bob: fx.givenMember('bob') })
    await assertSucceeds(leaveBatch('bob', 'bob', { loom: { givenTotalTenths: -63 } }))
  })

  it('unstamped leave', async () => {
    await seedLoom({ givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(leaveBatch('bob', 'bob', { loom: { givenTotalTenths: 0 } }))
    await assertSucceeds(leaveBatch('bob', 'bob'))
  })

  it('unstamped remove', async () => {
    await seedLoom({ givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(leaveBatch('alice', 'bob', { loom: { givenTotalTenths: 0 } }))
    await assertSucceeds(leaveBatch('alice', 'bob'))
  })

  it('stamp once', async () => {
    await seedLoom({ layout: 'split', givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(stampBatch('alice', 'bob'))                   // stamping another member
    await assertFails(stampBatch('bob', 'alice'))
    await assertSucceeds(stampBatch('bob', 'bob'))
    await assertFails(stampBatch('bob', 'bob'))                     // the second stamp
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 8, computePct: 100 }, total: increment(7) }))
    await assertFails(updateDoc(doc(as('bob').db, loomPath), { givenTotalTenths: increment(73) }))   // the total alone, once stamped
  })

  it('stamp once: an owner holding a legacy doc stamps', async () => {
    await seedLoom({}, { alice: fx.member('alice'), bob: fx.member('bob') })
    await assertSucceeds(stampBatch('alice', 'alice'))
  })

  // The total's delta is right for alice's own stamp, so only `uid == me()` can deny bob's doc.
  it('stamp once: an owner cannot stamp a member along with their own', async () => {
    await seedLoom({}, { alice: fx.member('alice'), bob: fx.member('bob') })
    const { db } = as('alice')
    const batch = writeBatch(db)
    batch.update(doc(db, memberPath('alice')), { givenMemoryGB: 7.3, computePct: 100 })
    batch.update(doc(db, memberPath('bob')), { givenMemoryGB: 7.3, computePct: 100 })
    batch.update(doc(db, loomPath), { givenTotalTenths: 73 })
    await assertFails(batch.commit())
  })

  it('stamp once: no stamp, no total, even a zero one', async () => {
    await seedLoom({}, { alice: fx.member('alice'), bob: fx.member('bob') })
    await assertFails(updateDoc(doc(as('bob').db, loomPath), { givenTotalTenths: 0 }))
  })

  it('a member cannot decrement without leaving', async () => {
    await seedLoom({ memberCount: 3, givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(updateDoc(doc(as('bob').db, loomPath), { memberCount: increment(-1) }))
  })

  it('stamp once: a stamp moves the total by exactly the amount, and nothing else', async () => {
    await seedLoom({ givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(stampBatch('bob', 'bob', { total: null }))    // the amount with no total
    await assertFails(stampBatch('bob', 'bob', { total: increment(72) }))
    await assertFails(stampBatch('bob', 'bob', { total: increment(74) }))
    await assertFails(stampBatch('bob', 'bob', { loom: { cap: 3 } }))
    await assertFails(updateDoc(doc(as('bob').db, loomPath), { givenTotalTenths: 146 }))   // the total with no amount
    await assertFails(updateDoc(doc(as('dave').db, loomPath), { givenTotalTenths: 146 }))
  })

  it('stamp once: the amount passes the same checks as an offer', async () => {
    await seedLoom({ givenTotalTenths: 73 }, { alice: fx.givenMember('alice'), bob: fx.member('bob') })
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 8, computePct: 100 }, total: increment(80) }))    // copies: not the model
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 7.3, computePct: 5 } }))
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 7.3 } }))
    await assertFails(stampBatch('bob', 'bob', { member: { computePct: 100 }, total: null }))
    await seedLoom({ layout: 'split', givenTotalTenths: 73 })
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 0.5, computePct: 100 }, total: increment(5) }))
    await assertFails(stampBatch('bob', 'bob', { member: { givenMemoryGB: 27.5, computePct: 100 }, total: increment(275) }))
    await assertSucceeds(stampBatch('bob', 'bob', { member: { givenMemoryGB: 27, computePct: 10 }, total: increment(270) }))
  })
})
