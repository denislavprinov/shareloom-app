import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, doc, getDoc, getDocs, increment, query, serverTimestamp, setDoc, updateDoc, where, writeBatch,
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

const NEW = 'LM-NEW1-2345'
const lanSpeeds = { downMbps: null, upMbps: null, latencyMs: null }

/** What a create sends: memberCount 1 and server timestamps. */
const stamps = { memberCount: 1, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }

/** The create batch for the loom doc `loom` as given, and its owner member. */
function createDoc(actor: string, loom: Over, id = NEW, memberOverrides: Over = {}): Promise<void> {
  const { db } = as(actor)
  const batch = writeBatch(db)
  batch.set(doc(db, `looms/${id}`), loom)
  batch.set(doc(db, `looms/${id}/members/${actor}`), fx.member(actor, { role: 'owner', joinedAt: serverTimestamp(),
    ...memberOverrides }))
  return batch.commit()
}

/** The create batch: the loom (`fx.loom` with the stamps) and its owner member. */
function createBatch(actor: string, loomOverrides: Over = {}, memberOverrides: Over = {}, id = NEW): Promise<void> {
  return createDoc(actor, fx.loom({ ...stamps, ...loomOverrides }), id, memberOverrides)
}

/** The owner's settings update on the seeded loom. */
const settings = (actor: string, data: Over): Promise<void> =>
  updateDoc(doc(as(actor).db, `looms/${LOOM}`), { ...data, updatedAt: serverTimestamp() })

/** The transfer batch from alice: the loom's owner fields and, unless `roles` is false, both role changes. */
function transferBatch(to: string, ownerName: string, roles = true, loom: Over = {}): Promise<void> {
  const { db } = as('alice')
  const batch = writeBatch(db)
  batch.update(doc(db, `looms/${LOOM}`), { ownerUid: to, ownerName, updatedAt: serverTimestamp(), ...loom })
  if (roles) {
    batch.update(doc(db, `looms/${LOOM}/members/alice`), { role: 'member' })
    batch.update(doc(db, `looms/${LOOM}/members/${to}`), { role: 'owner' })
  }
  return batch.commit()
}

const publicLooms = (actor: string, visibility: string, status: string, network?: string) => {
  const filters = [where('visibility', '==', visibility), where('status', '==', status)]
  if (network) filters.push(where('network', '==', network))
  return getDocs(query(collection(as(actor).db, 'looms'), ...filters))
}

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

// Invariant 2
it('any signed-in user gets a private loom by ID', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ visibility: 'private' }) })
  await assertSucceeds(getDoc(doc(as('dave').db, `looms/${LOOM}`)))
})

it('lists public open internet looms', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom() })
  await assertSucceeds(publicLooms('dave', 'public', 'open', 'internet'))
})

it('cannot list without all three filters', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom() })
  await assertFails(getDocs(query(collection(as('dave').db, 'looms'), where('visibility', '==', 'public'))))
})

it('cannot list private looms', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ visibility: 'private' }) })
  await assertFails(publicLooms('dave', 'private', 'open', 'internet'))
})

it('cannot list closed looms', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ status: 'closed' }) })
  await assertFails(publicLooms('dave', 'public', 'closed', 'internet'))
})

// Invariant 3
it('creates a loom with its owner member', async () => {
  await assertSucceeds(createBatch('alice'))
})

it('rejects a loom without the owner member', async () => {
  const { db } = as('alice')
  await assertFails(setDoc(doc(db, `looms/${NEW}`), fx.loom({ memberCount: 1, createdAt: serverTimestamp(),
    updatedAt: serverTimestamp() })))
})

it('rejects a malformed ID', async () => {
  for (const id of ['lm-ab12-cd34', 'LM-AB12-CD3U', 'LM-AB12CD34']) await assertFails(createBatch('alice', {}, {}, id))
})

it('rejects memberCount 2', async () => {
  await assertFails(createBatch('alice', { memberCount: 2 }))
})

it('rejects ownerUid of someone else', async () => {
  await assertFails(createBatch('alice', { ownerUid: 'bob', ownerName: 'Bob' }))
})

it('rejects status closed', async () => {
  await assertFails(createBatch('alice', { status: 'closed' }))
})

// A second create on an ID is an update (denied), so each allowed create in one `it` takes its own ID.
it('rejects cap 1 and 65; accepts 2 and 64', async () => {
  await assertFails(createBatch('alice', { cap: 1 }))
  await assertFails(createBatch('alice', { cap: 65 }))
  await assertSucceeds(createBatch('alice', { cap: 2 }, {}, 'LM-NEW1-0002'))
  await assertSucceeds(createBatch('alice', { cap: 64 }, {}, 'LM-NEW1-0064'))
})

it('rejects a name of 2 or 41 chars and a description of 81', async () => {
  await assertFails(createBatch('alice', { name: 'ab' }))
  await assertFails(createBatch('alice', { name: 'a'.repeat(41) }))
  await assertFails(createBatch('alice', { description: 'a'.repeat(81) }))
})

it('rejects an unknown modelId', async () => {
  await assertFails(createBatch('alice', { modelId: 'nope' }))
  await assertFails(createBatch('alice', { network: 'lan', modelId: 'nope', minimums: fx.minimums({ ramGB: 4, ...lanSpeeds }) }))
})

it('rejects an extra field', async () => {
  await assertFails(createBatch('alice', { featured: true }))
})

it('LAN looms have no speed minimums', async () => {
  await assertFails(createBatch('alice', { network: 'lan', layout: 'split',
    minimums: fx.minimums({ ...lanSpeeds, downMbps: 50 }) }))
})

it('layout: create requires copies or split; lan requires split', async () => {
  await assertFails(createDoc('alice', fx.legacyLoom(stamps)))
  await assertFails(createBatch('alice', { layout: 'mesh' }))
  await assertFails(createBatch('alice', { network: 'lan', layout: 'copies', minimums: fx.minimums(lanSpeeds) }))
  await assertSucceeds(createBatch('alice', { network: 'lan', layout: 'split', minimums: fx.minimums(lanSpeeds) }, {}, 'LM-SPT1-0001'))
})

it('split internet skips the memory floor but keeps the speed minimums', async () => {
  await assertSucceeds(createBatch('alice', { layout: 'split', modelId: 'qwen3-32b-q8', minimums: fx.minimums({ ramGB: 4 }) }, {}, 'LM-SPT1-0004'))
  await assertFails(createBatch('alice', { layout: 'split', minimums: fx.minimums({ downMbps: -1 }) }))
})
// (Loom IDs: the rules' alphabet [0-9A-HJKMNP-TV-Z] has no I, L, O or U.)

it('an owner member alone (no loom) is rejected', async () => {
  const { db } = as('alice')
  await assertFails(setDoc(doc(db, `looms/${NEW}/members/alice`), fx.member('alice', { role: 'owner',
    joinedAt: serverTimestamp() })))
})

// The owner's amount and the loom's total, written together. The default loom is copies on 7.3 GB.
it("create total equals owner's given", async () => {
  const given = { givenMemoryGB: 7.3, computePct: 100 }
  await assertFails(createBatch('alice', { givenTotalTenths: 80 }, given))
  await assertFails(createBatch('alice', { givenTotalTenths: 72 }, given))
  await assertFails(createBatch('alice', {}, given))                // the amount with no total
  await assertFails(createBatch('alice', { givenTotalTenths: 73 }))  // the total with no amount
  await assertSucceeds(createBatch('alice', { givenTotalTenths: 73 }, given))
})

it("create checks the owner's amount as it checks an offer", async () => {
  await assertFails(createBatch('alice', { givenTotalTenths: 80 }, { givenMemoryGB: 8, computePct: 100 }))    // copies: not the model
  await assertFails(createBatch('alice', { givenTotalTenths: 73 }, { givenMemoryGB: 7.3, computePct: 5 }))
  await assertFails(createBatch('alice', { layout: 'split', givenTotalTenths: 5 }, { givenMemoryGB: 0.5, computePct: 100 }))
  await assertFails(createBatch('alice', { layout: 'split', givenTotalTenths: 275 }, { givenMemoryGB: 27.5, computePct: 100 }))
  await assertSucceeds(createBatch('alice', { layout: 'split', givenTotalTenths: 270 }, { givenMemoryGB: 27, computePct: 10 }))
})

it('a member doc holds both amounts or neither', async () => {
  await assertFails(createBatch('alice', { givenTotalTenths: 73 }, { givenMemoryGB: 7.3 }))
  await assertFails(createBatch('alice', {}, { computePct: 100 }))
})

it('loom without minimums valid', async () => {
  const { minimums: _m, ...loom } = fx.loom(stamps)
  await assertSucceeds(createDoc('alice', loom))
  await seed(env, { [`looms/${LOOM}`]: loom })
  await assertSucceeds(settings('alice', { cap: 5 }))
})

it('minimums, when a loom carries them, still have to be valid', async () => {
  await assertFails(createBatch('alice', { minimums: fx.minimums({ ramGB: 0 }) }))
  await assertFails(createBatch('alice', { network: 'lan', layout: 'split', minimums: fx.minimums({ downMbps: 50 }) }))
})

it('non-member reads total', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 146 }) })
  await assertSucceeds(getDoc(doc(as('dave').db, `looms/${LOOM}`)))
  await assertSucceeds(publicLooms('dave', 'public', 'open', 'internet'))
})

// Invariant 4: alice owns LOOM (memberCount 2, cap 4); bob is a member.
describe('an existing loom', () => {
  beforeEach(async () => {
    await seed(env, {
      [`looms/${LOOM}`]: fx.loom(),
      [`looms/${LOOM}/members/alice`]: fx.member('alice'),
      [`looms/${LOOM}/members/bob`]: fx.member('bob'),
    })
  })

  it('owner changes cap, visibility, minimums', async () => {
    await assertSucceeds(settings('alice', { cap: 5, visibility: 'private', minimums: fx.minimums({ ramGB: 32 }) }))
  })

  it('non-owner cannot change settings', async () => {
    await assertFails(settings('bob', { cap: 5 }))
  })

  it('modelId, network, createdAt never change', async () => {
    await assertFails(settings('alice', { modelId: 'qwen3-32b-q8' }))
    // A legacy doc, so only `network` in changed() denies it, not lan-requires-split.
    await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
    await assertFails(settings('alice', { network: 'lan', minimums: fx.minimums(lanSpeeds) }))
    await assertFails(settings('alice', { createdAt: serverTimestamp() }))
  })

  it('cap below memberCount is rejected', async () => {
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ memberCount: 3 }) })
    await assertFails(settings('alice', { cap: 2 }))
  })

  it('owner closes a loom; a closed loom never reopens', async () => {
    await assertSucceeds(settings('alice', { status: 'closed' }))
    await assertFails(settings('alice', { status: 'open' }))
  })

  // With `updatedAt`, so the settings shape is complete and only the memberCount change is wrong.
  it('owner cannot change memberCount with other fields', async () => {
    await assertFails(settings('alice', { memberCount: 3, cap: 5 }))
  })

  it('transfer to a member with both role changes', async () => {
    await assertSucceeds(transferBatch('bob', 'Bob'))
  })

  it('transfer to a non-member', async () => {
    const { db } = as('alice')
    const batch = writeBatch(db)
    batch.update(doc(db, `looms/${LOOM}`), { ownerUid: 'dave', ownerName: 'Dave', updatedAt: serverTimestamp() })
    batch.update(doc(db, `looms/${LOOM}/members/alice`), { role: 'member' })
    await assertFails(batch.commit())
  })

  it('transfer without the role changes', async () => {
    await assertFails(transferBatch('bob', 'Bob', false))
  })

  it("ownerName must be the new owner's displayName", async () => {
    await assertFails(transferBatch('bob', 'Robert'))
  })

  it("owner settings can't touch total", async () => {
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 146 }) })
    await assertFails(settings('alice', { givenTotalTenths: 200 }))
    await assertFails(settings('alice', { cap: 5, givenTotalTenths: 200 }))
    await assertFails(updateDoc(doc(as('alice').db, `looms/${LOOM}`), { givenTotalTenths: 200 }))
    await assertSucceeds(settings('alice', { cap: 5 }))
  })

  it('legacy loom with minimums still updatable', async () => {
    await assertSucceeds(settings('alice', { cap: 5 }))
    await assertSucceeds(settings('alice', { minimums: fx.minimums({ ramGB: 4 }) }))
  })

  it('transfer and close keep total', async () => {
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 146 }),
      [`looms/${LOOM}/members/alice`]: fx.givenMember('alice'), [`looms/${LOOM}/members/bob`]: fx.givenMember('bob') })
    await assertFails(transferBatch('bob', 'Bob', true, { givenTotalTenths: 200 }))
    await assertFails(settings('alice', { status: 'closed', givenTotalTenths: 200 }))
    await assertSucceeds(settings('alice', { status: 'closed' }))
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 146 }) })
    await assertSucceeds(transferBatch('bob', 'Bob'))
  })

  // The owner's memberCount drift is a known gap (`membershipCount`), so here only `is int` can deny the first write.
  it('the total is a whole number of tenths', async () => {
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 100 }) })
    const { db } = as('alice')
    await assertFails(updateDoc(doc(db, `looms/${LOOM}`), { memberCount: increment(1), givenTotalTenths: 100.5 }))
    await assertSucceeds(updateDoc(doc(db, `looms/${LOOM}`), { memberCount: increment(1), givenTotalTenths: 101 }))
  })

  it("the owner's count change and total move the same way", async () => {
    await seed(env, { [`looms/${LOOM}`]: fx.loom({ givenTotalTenths: 100 }) })
    const { db } = as('alice')
    await assertFails(updateDoc(doc(db, `looms/${LOOM}`), { memberCount: increment(1), givenTotalTenths: 99 }))
    await assertFails(updateDoc(doc(db, `looms/${LOOM}`), { memberCount: increment(-1), givenTotalTenths: 101 }))
  })

  describe('layout on update', () => {
    it('never changes, and a legacy doc may not gain one', async () => {
      await assertFails(settings('alice', { layout: 'split' }))
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertFails(settings('alice', { layout: 'copies' }))
    })

    it('a legacy internet doc reads as copies: settings and close still work', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertSucceeds(settings('alice', { cap: 5 }))
      await assertSucceeds(settings('alice', { status: 'closed' }))
    })

    it('a legacy lan doc reads as split', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom({ network: 'lan', minimums: fx.minimums(lanSpeeds) }) })
      await assertSucceeds(settings('alice', { minimums: fx.minimums({ ...lanSpeeds, ramGB: 4 }) }))
    })

    it('split internet settings skip the floor', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.loom({ layout: 'split' }) })
      await assertSucceeds(settings('alice', { minimums: fx.minimums({ ramGB: 4 }) }))
    })
  })
})
