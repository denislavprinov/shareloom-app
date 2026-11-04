import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { get, ref, type Database } from 'firebase/database'
import { doc, getDoc, Timestamp } from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, fx, hoursAgo, LOOM, seed, seedRtdb, setupEnv } from '../../firebase/tests/helpers'
import { DataError } from './errors'
import { getLoom } from './looms'
import {
  approveJoinRequest, canRequestAgainAt, declineJoinRequest, REREQUEST_AFTER_MS, sendJoinRequest,
  subscribeMyPendingRequests, subscribeMyRequest, subscribeOwnerPendingRequests, subscribePendingRequests,
  withdrawJoinRequest,
} from './requests'
import type { JoinRequest, JoinRequestDoc, MachineSnapshot, MemberDoc } from './types'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const LOOM2 = 'LM-ZZ99-YY88'
const LOOM3 = 'LM-QQ77-RR66'

/** What the join check hands `sendJoinRequest`: the fixture request's machine, node and passing checks. */
const requestInput = (uid: string, o: Partial<JoinRequestDoc> = {}) => {
  const { displayName, nodeId, machine, checks } = fx.request(uid)
  return { displayName, nodeId, machine: machine as MachineSnapshot, checks, ...o } as
    Pick<JoinRequestDoc, 'displayName' | 'nodeId' | 'machine' | 'checks' | 'offer'>
}

const readRequest = async (client: Client, uid: string, loomId = LOOM) =>
  (await getDoc(doc(client.db, `looms/${loomId}/requests/${uid}`))).data() as JoinRequestDoc | undefined

const readMember = async (client: Client, uid: string) =>
  (await getDoc(doc(client.db, `looms/${LOOM}/members/${uid}`))).data() as MemberDoc | undefined

/** An RTDB value read with rules disabled. */
async function readAsAdmin(path: string): Promise<unknown> {
  let value: unknown
  await env.withSecurityRulesDisabled(async (c) => {
    value = (await get(ref(c.database() as unknown as Database, path))).val()
  })
  return value
}

/** Each emitted list as `loomId/uid`, sorted. */
const keysOf = (requests: JoinRequest[] | undefined) => (requests ?? []).map((r) => `${r.loomId}/${r.uid}`).sort()

beforeAll(async () => {
  env = await setupEnv()
})
// alice owns LOOM (cap 3, memberCount 2); bob is a member and keeps his approved request; /acl mirrors both.
beforeEach(async () => {
  await env.clearFirestore()
  await env.clearDatabase()
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ cap: 3 }),
    [`looms/${LOOM}/members/alice`]: fx.member('alice'),
    [`looms/${LOOM}/members/bob`]: fx.member('bob'),
    [`looms/${LOOM}/requests/bob`]: fx.request('bob', { status: 'approved', decidedAt: Timestamp.now() }),
  })
  await seedRtdb(env, `acl/${LOOM}`, { owner: 'alice', members: { alice: true, bob: true } })
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
})
afterAll(async () => {
  await env.cleanup()
})

it('request, withdraw, request again', async () => {
  const carol = as('carol')
  const cb = vi.fn<(r: JoinRequest | null) => void>()
  const unsubscribe = subscribeMyRequest(LOOM, 'carol', cb, { ctx: carol })
  try {
    await vi.waitFor(() => expect(cb).toHaveBeenLastCalledWith(null))

    await sendJoinRequest(LOOM, 'carol', requestInput('carol'), carol)
    expect(await readRequest(carol, 'carol')).toEqual({ ...requestInput('carol'), uid: 'carol', ownerUid: 'alice',
      status: 'pending', allPass: true, createdAt: expect.any(Timestamp), decidedAt: null })
    await vi.waitFor(() => expect(cb.mock.lastCall?.[0]).toMatchObject({ uid: 'carol', loomId: LOOM, status: 'pending' }))

    await withdrawJoinRequest(LOOM, 'carol', carol)
    expect(await readRequest(carol, 'carol')).toMatchObject({ status: 'withdrawn' })
    await vi.waitFor(() => expect(cb.mock.lastCall?.[0]).toMatchObject({ status: 'withdrawn' }))

    await sendJoinRequest(LOOM, 'carol', requestInput('carol'), carol)
    expect(await readRequest(carol, 'carol')).toMatchObject({ status: 'pending', decidedAt: null })
    await vi.waitFor(() => expect(cb.mock.lastCall?.[0]).toMatchObject({ status: 'pending' }))
  } finally {
    unsubscribe()
  }
})

it('sendJoinRequest copies the loom’s ownerUid', async () => {
  await seed(env, {
    [`looms/${LOOM2}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob', memberCount: 1 }),
    [`looms/${LOOM2}/members/bob`]: fx.member('bob', { role: 'owner' }),
  })
  const carol = as('carol')
  await sendJoinRequest(LOOM2, 'carol', requestInput('carol'), carol)
  expect(await readRequest(carol, 'carol', LOOM2)).toMatchObject({ uid: 'carol', ownerUid: 'bob', status: 'pending' })

  await expect(sendJoinRequest('LM-ZZZZ-ZZZZ', 'carol', requestInput('carol'), carol))
    .rejects.toMatchObject({ code: 'not-found' })
  await seed(env, { [`looms/${LOOM3}`]: fx.loom({ status: 'closed' }) })
  await expect(sendJoinRequest(LOOM3, 'carol', requestInput('carol'), carol)).rejects.toMatchObject({ code: 'loom-closed' })
  expect(await readRequest(carol, 'carol', LOOM3)).toBeUndefined()
})

it('sendJoinRequest refuses failing checks without writing', async () => {
  const carol = as('carol')
  const { checks } = requestInput('carol')
  const failing = requestInput('carol', { checks: { ...checks, ram: { value: '8 GB', minimum: '16 GB', pass: false } } })
  const sent = sendJoinRequest(LOOM, 'carol', failing, carol)
  await expect(sent).rejects.toBeInstanceOf(DataError)
  await expect(sent).rejects.toMatchObject({ code: 'checks-failed' })
  expect(await readRequest(carol, 'carol')).toBeUndefined()
})

it('a re-request within 24 h of a decline is denied', async () => {
  await seed(env, { [`looms/${LOOM}/requests/carol`]: fx.request('carol', { status: 'declined', decidedAt: hoursAgo(1) }) })
  const carol = as('carol')
  await expect(sendJoinRequest(LOOM, 'carol', requestInput('carol'), carol)).rejects.toMatchObject({ code: 'permission-denied' })
  expect(await readRequest(carol, 'carol')).toMatchObject({ status: 'declined' })
})

it('approveJoinRequest adds the member, bumps the count and mirrors /acl', async () => {
  await seed(env, { [`looms/${LOOM}/requests/carol`]: fx.request('carol') })
  const alice = as('alice')
  await approveJoinRequest(LOOM, { uid: 'carol' }, alice)

  const { machine } = fx.member('carol')
  expect(await readMember(alice, 'carol')).toEqual({ uid: 'carol', role: 'member', displayName: 'Carol',
    machineId: 'm-carol', nodeId: 'c'.repeat(64), machine, city: null, joinedAt: expect.any(Timestamp) })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3 })
  expect(await readRequest(alice, 'carol')).toMatchObject({ status: 'approved', decidedAt: expect.any(Timestamp) })
  await vi.waitFor(async () => expect(await readAsAdmin(`acl/${LOOM}`)).toEqual({ owner: 'alice',
    members: { alice: true, bob: true, carol: true } }))
})

it('approveJoinRequest on a full loom throws loom-full', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ cap: 3, memberCount: 3 }), [`looms/${LOOM}/requests/carol`]: fx.request('carol') })
  const alice = as('alice')
  await expect(approveJoinRequest(LOOM, { uid: 'carol' }, alice)).rejects.toMatchObject({ code: 'loom-full' })
  expect(await readMember(alice, 'carol')).toBeUndefined()
  expect(await readRequest(alice, 'carol')).toMatchObject({ status: 'pending' })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3 })

  await expect(approveJoinRequest(LOOM, { uid: 'bob' }, alice)).rejects.toMatchObject({ code: 'not-pending' })
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ cap: 3, status: 'closed' }) })
  await expect(approveJoinRequest(LOOM, { uid: 'carol' }, alice)).rejects.toMatchObject({ code: 'loom-closed' })
})

it('two approvals for the last seat: one wins, the other is loom-full', async () => {
  // cap 3, memberCount 2, pending carol and dave
  await seed(env, { [`looms/${LOOM}/requests/carol`]: fx.request('carol'), [`looms/${LOOM}/requests/dave`]: fx.request('dave') })
  const alice = as('alice')
  const results = await Promise.allSettled([approveJoinRequest(LOOM, { uid: 'carol' }, alice), approveJoinRequest(LOOM, { uid: 'dave' }, alice)])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((r) => r.status === 'rejected')!.reason).toMatchObject({ code: 'loom-full' })
  expect((await getLoom(LOOM, alice))!.memberCount).toBe(3)
  const joined = [await readMember(alice, 'carol'), await readMember(alice, 'dave')].filter(Boolean)
  expect(joined).toHaveLength(1)
})

it('two approvals with seats free both succeed', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ cap: 4 }),
    [`looms/${LOOM}/requests/carol`]: fx.request('carol'),
    [`looms/${LOOM}/requests/dave`]: fx.request('dave'),
  })
  const alice = as('alice')
  const results = await Promise.allSettled([approveJoinRequest(LOOM, { uid: 'carol' }, alice), approveJoinRequest(LOOM, { uid: 'dave' }, alice)])
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
  expect((await getLoom(LOOM, alice))!.memberCount).toBe(4)
  expect(await readMember(alice, 'carol')).toMatchObject({ role: 'member' })
  expect(await readMember(alice, 'dave')).toMatchObject({ role: 'member' })
})

it('two approvals, seats free', async () => {
  // The literal total of whichever approval loses is stale, so it goes through the denied-and-retry path.
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ cap: 4, layout: 'split', givenTotalTenths: 100 }),
    [`looms/${LOOM}/requests/carol`]: fx.offerRequest('carol', { offer: { memoryGB: 5.5, computePct: 80 } }),
    [`looms/${LOOM}/requests/dave`]: fx.offerRequest('dave', { offer: { memoryGB: 7.3, computePct: 40 } }),
  })
  const alice = as('alice')
  const results = await Promise.allSettled([approveJoinRequest(LOOM, { uid: 'carol' }, alice), approveJoinRequest(LOOM, { uid: 'dave' }, alice)])
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 4, givenTotalTenths: 228 })
  expect(await readMember(alice, 'carol')).toMatchObject({ givenMemoryGB: 5.5, computePct: 80 })
  expect(await readMember(alice, 'dave')).toMatchObject({ givenMemoryGB: 7.3, computePct: 40 })
})

it('approve refuses a changed offer', async () => {
  const alice = as('alice')
  const carol = as('carol')
  await sendJoinRequest(LOOM, 'carol', requestInput('carol', { offer: { memoryGB: 7.3, computePct: 100 } }), carol)
  const seen = await readRequest(alice, 'carol')

  // Carol takes it back and sends another offer while the owner still looks at the first.
  await withdrawJoinRequest(LOOM, 'carol', carol)
  await sendJoinRequest(LOOM, 'carol', requestInput('carol', { offer: { memoryGB: 7.3, computePct: 50 } }), carol)

  const stale = approveJoinRequest(LOOM, { uid: 'carol', createdAt: seen!.createdAt }, alice)
  await expect(stale).rejects.toBeInstanceOf(DataError)
  await expect(stale).rejects.toMatchObject({ code: 'offer-changed' })
  expect(await readMember(alice, 'carol')).toBeUndefined()
  expect(await readRequest(alice, 'carol')).toMatchObject({ status: 'pending', offer: { memoryGB: 7.3, computePct: 50 } })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 2 })

  // The offer the owner now sees goes through, at the amount they saw.
  const fresh = await readRequest(alice, 'carol')
  await approveJoinRequest(LOOM, { uid: 'carol', createdAt: fresh!.createdAt }, alice)
  expect(await readMember(alice, 'carol')).toMatchObject({ givenMemoryGB: 7.3, computePct: 50 })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3, givenTotalTenths: 73 })
})

it('sendJoinRequest stores the offer, and an approval copies it to the member', async () => {
  const alice = as('alice')
  const carol = as('carol')
  await sendJoinRequest(LOOM, 'carol', requestInput('carol', { offer: { memoryGB: 7.3, computePct: 60 } }), carol)
  expect(await readRequest(carol, 'carol')).toMatchObject({ status: 'pending', offer: { memoryGB: 7.3, computePct: 60 } })

  await approveJoinRequest(LOOM, { uid: 'carol' }, alice)
  expect(await readMember(alice, 'carol')).toMatchObject({ givenMemoryGB: 7.3, computePct: 60 })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3, givenTotalTenths: 73 })
})

it('an offerless approval adds no amount and keeps the total', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ cap: 3, givenTotalTenths: 73 }),
    [`looms/${LOOM}/requests/carol`]: fx.request('carol'),
  })
  const alice = as('alice')
  await approveJoinRequest(LOOM, { uid: 'carol' }, alice)
  const member = await readMember(alice, 'carol')
  expect(member).not.toHaveProperty('givenMemoryGB')
  expect(member).not.toHaveProperty('computePct')
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3, givenTotalTenths: 73 })
})

it('declineJoinRequest sets declined and decidedAt', async () => {
  await seed(env, { [`looms/${LOOM}/requests/carol`]: fx.request('carol') })
  const alice = as('alice')
  await declineJoinRequest(LOOM, 'carol', alice)
  const declined = await readRequest(alice, 'carol')
  expect(declined).toMatchObject({ status: 'declined', decidedAt: expect.any(Timestamp) })
  expect(canRequestAgainAt(declined!)).toEqual(new Date(declined!.decidedAt!.toMillis() + REREQUEST_AFTER_MS))
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 2 })
})

it('subscribeMyPendingRequests lists my pending requests across looms', async () => {
  await seed(env, {
    [`looms/${LOOM2}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob', memberCount: 1 }),
    [`looms/${LOOM3}`]: fx.loom(),
    [`looms/${LOOM}/requests/carol`]: fx.request('carol'),
    [`looms/${LOOM2}/requests/carol`]: fx.request('carol', { ownerUid: 'bob' }),
    [`looms/${LOOM3}/requests/carol`]: fx.request('carol', { status: 'withdrawn' }),
    [`looms/${LOOM}/requests/dave`]: fx.request('dave'),
  })
  const carol = as('carol')
  const cb = vi.fn<(r: JoinRequest[]) => void>()
  const unsubscribe = subscribeMyPendingRequests('carol', cb, { ctx: carol })
  try {
    await vi.waitFor(() => expect(keysOf(cb.mock.lastCall?.[0])).toEqual([`${LOOM}/carol`, `${LOOM2}/carol`]))
    await withdrawJoinRequest(LOOM2, 'carol', carol)
    await vi.waitFor(() => expect(keysOf(cb.mock.lastCall?.[0])).toEqual([`${LOOM}/carol`]))
  } finally {
    unsubscribe()
  }
})

it('subscribePendingRequests lists pending requests for the owner', async () => {
  await seed(env, {
    [`looms/${LOOM}/requests/carol`]: fx.request('carol', { createdAt: hoursAgo(1) }),
    [`looms/${LOOM}/requests/dave`]: fx.request('dave', { createdAt: hoursAgo(2) }),
  })
  const alice = as('alice')
  const cb = vi.fn<(r: JoinRequest[]) => void>()
  const unsubscribe = subscribePendingRequests(LOOM, cb, { ctx: alice })
  try {
    await vi.waitFor(() => expect(cb.mock.lastCall?.[0].map((r) => r.uid)).toEqual(['dave', 'carol']))
    expect(cb.mock.lastCall?.[0][0]).toMatchObject({ loomId: LOOM, status: 'pending', displayName: 'Dave' })
    await declineJoinRequest(LOOM, 'dave', alice)
    await vi.waitFor(() => expect(cb.mock.lastCall?.[0].map((r) => r.uid)).toEqual(['carol']))
  } finally {
    unsubscribe()
  }
})

it('subscribeOwnerPendingRequests lists pending requests across my owned looms', async () => {
  await seed(env, {
    [`looms/${LOOM2}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob', memberCount: 1 }),
    [`looms/${LOOM3}`]: fx.loom(),
    [`looms/${LOOM}/requests/carol`]: fx.request('carol'),
    [`looms/${LOOM3}/requests/dave`]: fx.request('dave'),
    [`looms/${LOOM2}/requests/carol`]: fx.request('carol', { ownerUid: 'bob' }),
    [`looms/${LOOM3}/requests/carol`]: fx.request('carol', { status: 'declined', decidedAt: hoursAgo(1) }),
  })
  const alice = as('alice')
  const cb = vi.fn<(r: JoinRequest[]) => void>()
  const unsubscribe = subscribeOwnerPendingRequests('alice', cb, { ctx: alice })
  try {
    await vi.waitFor(() => expect(keysOf(cb.mock.lastCall?.[0])).toEqual([`${LOOM}/carol`, `${LOOM3}/dave`]))
    await approveJoinRequest(LOOM, { uid: 'carol' }, alice)
    await vi.waitFor(() => expect(keysOf(cb.mock.lastCall?.[0])).toEqual([`${LOOM3}/dave`]))
  } finally {
    unsubscribe()
  }
})
