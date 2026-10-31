// Request → approve on the emulators, through the app's own Firebase singleton and the exact data calls the views make
// (Create, the join check, the owner's Requests tab, My looms). One signed-in user at a time, as in the app.
import { deleteApp, getApp } from 'firebase/app'
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { modelById, type CatalogueModel } from '../catalogue/catalogue'
import { evaluateChecks } from '../checks/evaluate'
import type { Unsubscribe } from '../data/context'
import { createLoom, getLoom, subscribeMyLooms, type MemberSeed, type NewLoom } from '../data/looms'
import { subscribeMembers } from '../data/members'
import {
  approveJoinRequest, sendJoinRequest, subscribeMyPendingRequests, subscribeMyRequest, subscribePendingRequests,
  withdrawJoinRequest,
} from '../data/requests'
import type { JoinRequest, JoinRequestDoc, Loom, Member, Minimums } from '../data/types'
import { sampleIdentity } from '../ipc/mocks'
import { auth } from '../lib/firebase'
import { apple36 } from './common/fixtures'

function catalogueModel(id: string): CatalogueModel {
  const m = modelById(id)
  if (!m) throw new Error(`${id} is missing from the catalogue`)
  return m
}
// firestore.rules accepts only catalogue IDs.
const model = catalogueModel('qwen3-8b-q4km')

// The internet floor for 7.3 GB is RAM 13; apple36 (with its speed) passes every row.
const minimums: Minimums = {
  cpuCores: 4, gpu: 'none', vramGB: null, ramGB: 16, os: ['macos', 'windows', 'linux'], downMbps: 50, upMbps: 10, latencyMs: 150,
}
const loomInput = (cap: number): NewLoom => ({
  name: 'Flow test', description: 'Request to member.', modelId: model.id, network: 'internet', layout: 'copies',
  visibility: 'private', cap, minimums,
})

const PASSWORD = 'flow-test-password'
const WAIT = { timeout: 10_000, interval: 50 }

type User = { uid: string; email: string; displayName: string }

/** A new Auth emulator user, signed in. Unique per run, so a reused emulator never says email-already-in-use. */
async function newUser(role: string): Promise<User> {
  const email = `${role}-${crypto.randomUUID()}@example.com`
  const { user } = await createUserWithEmailAndPassword(auth, email, PASSWORD)
  return { uid: user.uid, email, displayName: role[0].toUpperCase() + role.slice(1) }
}

let listeners: Unsubscribe[] = []
const stopListening = () => {
  for (const stop of listeners) stop()
  listeners = []
}

/** Switches the app's user. The previous user's listeners go first, or they end in `permission-denied`. */
async function signInAs(u: User): Promise<void> {
  stopListening()
  await signOut(auth)
  await signInWithEmailAndPassword(auth, u.email, PASSWORD)
}

/** Subscribes until the next user switch; the getter returns the latest emitted value. */
function watch<T>(subscribe: (cb: (v: T) => void) => Unsubscribe): () => T | undefined {
  let latest: T | undefined
  listeners.push(subscribe((v) => {
    latest = v
  }))
  return () => latest
}

/** What Create passes as the owner: the machine, this machine's node ID, no city. */
const seedOf = (u: User): MemberSeed => ({ uid: u.uid, displayName: u.displayName, machine: apple36, nodeId: sampleIdentity.nodeId, city: null })

/** The join check: evaluate this machine against the loom, then send the request with its checks. */
async function requestToJoin(loomId: string, u: User): Promise<void> {
  const ev = evaluateChecks({ network: 'internet', layout: 'copies', minimums, model, machine: apple36, modelOnDiskGB: 0, sameNetwork: null })
  expect(ev.allPass).toBe(true)
  await sendJoinRequest(loomId, u.uid, { displayName: u.displayName, nodeId: sampleIdentity.nodeId, machine: apple36, checks: ev.checks })
}

const statusOf = (get: () => JoinRequest | null | undefined): JoinRequestDoc['status'] | null | undefined => get()?.status

afterEach(stopListening)

afterAll(async () => {
  stopListening()
  await signOut(auth)
  await deleteApp(getApp())
})

describe('request to member on the emulators', () => {
  it('owner creates, joiner requests, owner approves, joiner is a member', async () => {
    const owner = await newUser('owner')
    const joiner = await newUser('joiner')

    await signInAs(owner)
    const loomId = await createLoom(loomInput(8), seedOf(owner))

    await signInAs(joiner)
    await requestToJoin(loomId, joiner)
    const myRequest = watch<JoinRequest | null>((cb) => subscribeMyRequest(loomId, joiner.uid, cb))
    const myPending = watch<JoinRequest[]>((cb) => subscribeMyPendingRequests(joiner.uid, cb))
    await vi.waitFor(() => expect(statusOf(myRequest)).toBe('pending'), WAIT)
    await vi.waitFor(() => expect(myPending()?.map((r) => r.loomId)).toContain(loomId), WAIT)

    await signInAs(owner)
    const pending = watch<JoinRequest[]>((cb) => subscribePendingRequests(loomId, cb))
    await vi.waitFor(() => expect(pending()).toHaveLength(1), WAIT)
    const [req] = pending() ?? []
    expect(req.uid).toBe(joiner.uid)
    await approveJoinRequest(loomId, req)

    expect((await getLoom(loomId))?.memberCount).toBe(2)
    const members = watch<Member[]>((cb) => subscribeMembers(loomId, cb))
    await vi.waitFor(() => expect(members()?.find((m) => m.uid === joiner.uid)?.role).toBe('member'), WAIT)
    const decided = watch<JoinRequest | null>((cb) => subscribeMyRequest(loomId, joiner.uid, cb))
    await vi.waitFor(() => expect(statusOf(decided)).toBe('approved'), WAIT)

    await signInAs(joiner)
    const myLooms = watch<{ loom: Loom; role: 'owner' | 'member' }[]>((cb) => subscribeMyLooms(joiner.uid, cb))
    await vi.waitFor(() => expect(myLooms()?.find((e) => e.loom.id === loomId)?.role).toBe('member'), WAIT)
  })

  it('withdraw then request again works; approving into a full loom is rejected', async () => {
    const owner = await newUser('owner')
    const member = await newUser('member')
    const third = await newUser('third')

    // A cap 2 loom whose second seat goes to an approved member.
    await signInAs(owner)
    const loomId = await createLoom(loomInput(2), seedOf(owner))
    await signInAs(member)
    await requestToJoin(loomId, member)
    await signInAs(owner)
    await approveJoinRequest(loomId, { uid: member.uid })
    expect((await getLoom(loomId))?.memberCount).toBe(2)

    // The rules let a third user request a full loom; approving it is refused with Plan 1's DataError.
    await signInAs(third)
    await requestToJoin(loomId, third)
    await signInAs(owner)
    const pending = watch<JoinRequest[]>((cb) => subscribePendingRequests(loomId, cb))
    await vi.waitFor(() => expect(pending()?.map((r) => r.uid)).toEqual([third.uid]), WAIT)
    const [req] = pending() ?? []
    await expect(approveJoinRequest(loomId, req)).rejects.toMatchObject({ code: 'loom-full' })
    expect((await getLoom(loomId))?.memberCount).toBe(2)

    await signInAs(third)
    const myRequest = watch<JoinRequest | null>((cb) => subscribeMyRequest(loomId, third.uid, cb))
    await vi.waitFor(() => expect(statusOf(myRequest)).toBe('pending'), WAIT)
    await withdrawJoinRequest(loomId, third.uid)
    await vi.waitFor(() => expect(statusOf(myRequest)).toBe('withdrawn'), WAIT)
    await requestToJoin(loomId, third)
    await vi.waitFor(() => expect(statusOf(myRequest)).toBe('pending'), WAIT)
  })
})
