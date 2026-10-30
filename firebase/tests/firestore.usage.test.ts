import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { collection, doc, getDoc, getDocs, serverTimestamp, setDoc } from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, it } from 'vitest'
import { clientFor, fx, LOOM, seed, setupEnv } from './helpers.ts'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const usagePath = (docId: string) => `looms/${LOOM}/usage/${docId}`

/** `actor` writes `usage/{docId}` holding the UsageDoc of `uid` for `day`. */
const writeUsage = (actor: string, docId: string, uid: string, day: string): Promise<void> =>
  setDoc(doc(as(actor).db, usagePath(docId)), fx.usage(uid, day, { updatedAt: serverTimestamp() }))

beforeAll(async () => {
  env = await setupEnv()
})
// alice owns LOOM; bob is a member.
beforeEach(async () => {
  await env.clearFirestore()
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom(),
    [`looms/${LOOM}/members/alice`]: fx.member('alice'),
    [`looms/${LOOM}/members/bob`]: fx.member('bob'),
  })
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

// Invariant 9
it('member writes own usage doc', async () => {
  await assertSucceeds(writeUsage('bob', '2026-10-30_bob', 'bob', '2026-10-30'))
})

it('usage for another uid / wrong doc ID / non-member', async () => {
  await assertFails(writeUsage('bob', '2026-10-30_alice', 'alice', '2026-10-30'))
  await assertFails(writeUsage('bob', '2026-10-31_bob', 'bob', '2026-10-30'))
  await assertFails(writeUsage('carol', '2026-10-30_carol', 'carol', '2026-10-30'))
})

it('members read usage; others cannot', async () => {
  await seed(env, { [usagePath('2026-10-30_alice')]: fx.usage('alice', '2026-10-30') })
  const bob = as('bob')
  await assertSucceeds(getDoc(doc(bob.db, usagePath('2026-10-30_alice'))))
  await assertSucceeds(getDocs(collection(bob.db, `looms/${LOOM}/usage`)))
  const dave = as('dave')
  await assertFails(getDoc(doc(dave.db, usagePath('2026-10-30_alice'))))
  await assertFails(getDocs(collection(dave.db, `looms/${LOOM}/usage`)))
})
