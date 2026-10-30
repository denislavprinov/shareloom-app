import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { get, ref, type Database } from 'firebase/database'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { clientFor, fx, LOOM, seed, seedRtdb, setupEnv } from '../../firebase/tests/helpers'
import { reconcileAcl } from './acl'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const aclPath = `acl/${LOOM}`
const LOOM2 = 'LM-ZZ99-YY88'

/** An RTDB value read with rules disabled. */
async function readAsAdmin(path: string): Promise<unknown> {
  let value: unknown
  await env.withSecurityRulesDisabled(async (c) => {
    value = (await get(ref(c.database() as unknown as Database, path))).val()
  })
  return value
}

/** LOOM in Firestore: owned by alice, with members alice and bob. */
const seedLoom = () => seed(env, {
  [`looms/${LOOM}`]: fx.loom(),
  [`looms/${LOOM}/members/alice`]: fx.member('alice'),
  [`looms/${LOOM}/members/bob`]: fx.member('bob'),
})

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

it('reconcileAcl restores a missing acl for an owned loom', async () => {
  await seedLoom()
  const alice = as('alice')
  expect(await reconcileAcl('alice', alice)).toEqual({ checked: [LOOM], fixed: [LOOM], failed: [] })
  expect(await readAsAdmin(aclPath)).toEqual({ owner: 'alice', members: { alice: true, bob: true } })

  // A second pass finds nothing to fix.
  expect(await reconcileAcl('alice', alice)).toEqual({ checked: [LOOM], fixed: [], failed: [] })
})

it('reconcileAcl removes members no longer in Firestore', async () => {
  await seedLoom()
  await seedRtdb(env, aclPath, { owner: 'alice', members: { alice: true, bob: true, carol: true } })
  expect(await reconcileAcl('alice', as('alice'))).toEqual({ checked: [LOOM], fixed: [LOOM], failed: [] })
  expect(await readAsAdmin(aclPath)).toEqual({ owner: 'alice', members: { alice: true, bob: true } })
})

it('reconcileAcl hands owner over after a failed transfer mirror', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob' }),
    [`looms/${LOOM}/members/alice`]: fx.member('alice', { role: 'member' }),
    [`looms/${LOOM}/members/bob`]: fx.member('bob', { role: 'owner' }),
  })
  // carol left while the hand-over was pending: members are synced before owner moves, while alice can still edit them.
  await seedRtdb(env, aclPath, { owner: 'alice', members: { alice: true, bob: true, carol: true } })
  expect(await reconcileAcl('alice', as('alice'))).toEqual({ checked: [LOOM], fixed: [LOOM], failed: [] })
  expect(await readAsAdmin(aclPath)).toEqual({ owner: 'bob', members: { alice: true, bob: true } })
})

it('reconcileAcl reports a squatted acl it cannot fix', async () => {
  await seedLoom()
  const alice = as('alice')
  const squatted = { loomId: LOOM, reason: 'acl-owned-by-other' }

  // alice is not in dave's members, so her read is denied.
  await seedRtdb(env, aclPath, { owner: 'dave', members: { dave: true } })
  const report = await reconcileAcl('alice', alice)
  expect(report.failed[0].reason).toBe('acl-owned-by-other')
  expect(report).toEqual({ checked: [LOOM], fixed: [], failed: [squatted] })
  expect(await readAsAdmin(aclPath)).toEqual({ owner: 'dave', members: { dave: true } })

  // alice can read it, but dave holds owner.
  await seedRtdb(env, aclPath, { owner: 'dave', members: { dave: true, alice: true } })
  expect(await reconcileAcl('alice', alice)).toEqual({ checked: [LOOM], fixed: [], failed: [squatted] })
  expect(await readAsAdmin(aclPath)).toEqual({ owner: 'dave', members: { dave: true, alice: true } })
})

it('reconcileAcl drops the acl of a closed loom I own and leaves looms owned by others alone', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ status: 'closed' }),
    [`looms/${LOOM}/members/alice`]: fx.member('alice'),
    [`looms/${LOOM2}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob' }),
    [`looms/${LOOM2}/members/alice`]: fx.member('alice', { role: 'member' }),
    [`looms/${LOOM2}/members/bob`]: fx.member('bob', { role: 'owner' }),
  })
  await seedRtdb(env, aclPath, { owner: 'alice', members: { alice: true } })
  await seedRtdb(env, `acl/${LOOM2}`, { owner: 'bob', members: { bob: true } })   // alice's add mirror failed: bob's to fix

  const report = await reconcileAcl('alice', as('alice'))
  expect([...report.checked].sort()).toEqual([LOOM, LOOM2])
  expect(report.fixed).toEqual([LOOM])
  expect(report.failed).toEqual([])
  expect(await readAsAdmin(aclPath)).toBeNull()
  expect(await readAsAdmin(`acl/${LOOM2}`)).toEqual({ owner: 'bob', members: { bob: true } })
})
