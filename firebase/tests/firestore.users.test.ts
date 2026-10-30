import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { doc, getDoc, serverTimestamp, setDoc, Timestamp } from 'firebase/firestore'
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

const userPaths = (uid: string) => [`users/${uid}`, `users/${uid}/machines/m1`, `users/${uid}/machines/m1/configs/${LOOM}`]
// Seeds take `Timestamp.now()`; client writes pass `serverTimestamp`.
const userDocs = (uid: string, at: () => unknown = () => Timestamp.now()) => ({
  [`users/${uid}`]: { displayName: uid, createdAt: at() },
  [`users/${uid}/machines/m1`]: { ...fx.snapshot({ machineId: 'm1' }), nodeId: uid[0].repeat(64),
    createdAt: at(), updatedAt: at() },
  [`users/${uid}/machines/m1/configs/${LOOM}`]: { memoryGB: 9, gpuCapPct: 100, runWhen: 'always', paused: false,
    updatedAt: at() },
})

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

it('harness: seeded docs are readable by their owner', async () => {
  await seed(env, { 'users/alice': { displayName: 'Alice', createdAt: Timestamp.now() } })
  await assertSucceeds(getDoc(doc(as('alice').db, 'users/alice')))
})

// Invariant 1
it('a user reads and writes their own user doc and subcollections', async () => {
  const alice = as('alice')
  for (const [path, data] of Object.entries(userDocs('alice', serverTimestamp))) {
    await assertSucceeds(setDoc(doc(alice.db, path), data))
    await assertSucceeds(getDoc(doc(alice.db, path)))
  }
})

it('a user cannot read or write another user doc', async () => {
  await seed(env, userDocs('alice'))
  const bob = as('bob')
  for (const [path, data] of Object.entries(userDocs('alice', serverTimestamp))) {
    await assertFails(getDoc(doc(bob.db, path)))
    await assertFails(setDoc(doc(bob.db, path), data))
  }
})

it('signed-out clients cannot read users', async () => {
  await seed(env, userDocs('alice'))
  const nobody = as(null)
  for (const path of userPaths('alice')) await assertFails(getDoc(doc(nobody.db, path)))
})

// Invariant 10
it('unknown collections are closed', async () => {
  const alice = as('alice')
  await assertFails(getDoc(doc(alice.db, 'foo/bar')))
  await assertFails(setDoc(doc(alice.db, 'foo/bar'), { x: 1 }))
})

it('looms are closed to signed-out clients', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom() })
  await assertFails(getDoc(doc(as(null).db, `looms/${LOOM}`)))
})

it('a user cannot plant docs in other subcollections of their own user doc', async () => {
  const dave = as('dave')
  await assertFails(setDoc(doc(dave.db, 'users/dave/requests/x'), { ownerUid: 'alice', status: 'pending' }))
  await assertFails(setDoc(doc(dave.db, 'users/dave/members/x'), { uid: 'bob' }))
  await assertFails(setDoc(doc(dave.db, 'users/dave/foo/x'), { x: 1 }))
})
