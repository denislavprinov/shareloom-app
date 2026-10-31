import { readFileSync } from 'node:fs'
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, where, writeBatch,
} from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clientFor, fx, LOOM, PROJECT_ID, seed, setupEnv } from './helpers.ts'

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
function transferBatch(to: string, ownerName: string, roles = true): Promise<void> {
  const { db } = as('alice')
  const batch = writeBatch(db)
  batch.update(doc(db, `looms/${LOOM}`), { ownerUid: to, ownerName, updatedAt: serverTimestamp() })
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
  // holdsModel returns early on a lan loom, so only the catalogue gate denies this one.
  await assertFails(createBatch('alice', { network: 'lan', modelId: 'nope', minimums: fx.minimums({ ramGB: 4, ...lanSpeeds }) }))
})

it('rejects an extra field', async () => {
  await assertFails(createBatch('alice', { featured: true }))
})

it('internet floor: RAM 13 GB passes for memoryGB 7.3, 12 fails', async () => {
  await assertSucceeds(createBatch('alice', { minimums: fx.minimums({ gpu: 'any', ramGB: 13 }) }, {}, 'LM-RAM1-0013'))
  await assertFails(createBatch('alice', { minimums: fx.minimums({ gpu: 'any', ramGB: 12 }) }, {}, 'LM-RAM1-0012'))
})

it('internet floor: a VRAM minimum counts in full', async () => {
  await assertSucceeds(createBatch('alice', { minimums: fx.minimums({ gpu: 'vram', vramGB: 8, ramGB: 8 }) }, {}, 'LM-VRAM-0008'))
  await assertFails(createBatch('alice', { minimums: fx.minimums({ gpu: 'vram', vramGB: 7, ramGB: 64 }) }, {}, 'LM-VRAM-0007'))
})

describe('with a 7 GB probe model in the catalogue', () => {
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8')
  const load = (text: string) => initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { rules: text } })

  beforeAll(async () => {
    const probe = rules.replace("{'qwen3-8b-q4km'", "{'probe-7': 7, 'qwen3-8b-q4km'")
    expect(probe).not.toBe(rules)
    await (await load(probe)).cleanup()
  })
  afterAll(async () => {
    await (await load(rules)).cleanup()
  })

  it("internet floor rounds up for a size that isn't a multiple of 0.6 GB", async () => {
    // ceil(7000 / 600) = 12; an integer division would give 11.
    await assertFails(createBatch('alice', { modelId: 'probe-7', minimums: fx.minimums({ ramGB: 11 }) }, {}, 'LM-PRB7-0011'))
    await assertSucceeds(createBatch('alice', { modelId: 'probe-7', minimums: fx.minimums({ ramGB: 12 }) }, {}, 'LM-PRB7-0012'))
  })
})

it('LAN-mode memory floor not applied', async () => {
  await assertSucceeds(createBatch('alice', { network: 'lan', layout: 'split', modelId: 'qwen3-32b-q8',
    minimums: fx.minimums({ ramGB: 4, ...lanSpeeds }) }))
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

  it('raising an internet minimum below the floor is rejected', async () => {
    await assertFails(settings('alice', { minimums: fx.minimums({ ramGB: 10 }) }))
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

  describe('layout on update', () => {
    it('never changes, and a legacy doc may not gain one', async () => {
      await assertFails(settings('alice', { layout: 'split' }))
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertFails(settings('alice', { layout: 'copies' }))
    })

    it('a legacy internet doc reads as copies: settings, floor and close still work', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertSucceeds(settings('alice', { cap: 5 }))
      await assertFails(settings('alice', { minimums: fx.minimums({ ramGB: 10 }) }))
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
