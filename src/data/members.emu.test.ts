import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { get, ref, type Database } from 'firebase/database'
import { doc, getDoc, Timestamp } from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { clientFor, fx, LOOM, seed, seedRtdb, setupEnv } from '../../firebase/tests/helpers'
import { getLoom, stampGiven, subscribeMyLooms, transferOwnership, updateLoom } from './looms'
import { leaveLoom, removeMember, subscribeMembers, subscribeMyMemberships, updateMyMember } from './members'
import { approveJoinRequest, sendJoinRequest } from './requests'
import type { JoinRequestDoc, Loom, MachineSnapshot, Member, MemberDoc } from './types'

type Client = ReturnType<typeof clientFor>

let env: RulesTestEnvironment
const open: Client[] = []
const as = (uid: string | null): Client => {
  const client = clientFor(uid)
  open.push(client)
  return client
}

const LOOM2 = 'LM-ZZ99-YY88'

/** What the join check hands `sendJoinRequest`: the fixture request's machine, node and passing checks. */
const requestInput = (uid: string) => {
  const { displayName, nodeId, machine, checks } = fx.request(uid)
  return { displayName, nodeId, machine: machine as MachineSnapshot, checks } as
    Pick<JoinRequestDoc, 'displayName' | 'nodeId' | 'machine' | 'checks'>
}

const readDoc = async <T>(client: Client, path: string) => (await getDoc(doc(client.db, path))).data() as T | undefined
const readMember = (client: Client, uid: string) => readDoc<MemberDoc>(client, `looms/${LOOM}/members/${uid}`)
const readRequest = (client: Client, uid: string) => readDoc<JoinRequestDoc>(client, `looms/${LOOM}/requests/${uid}`)

/** An RTDB value read with rules disabled. */
async function readAsAdmin(path: string): Promise<unknown> {
  let value: unknown
  await env.withSecurityRulesDisabled(async (c) => {
    value = (await get(ref(c.database() as unknown as Database, path))).val()
  })
  return value
}

const within5s = <T>(p: Promise<T>): Promise<'resolved' | 'timed out'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const sleep = new Promise<'timed out'>((resolve) => { timer = setTimeout(() => resolve('timed out'), 5000) })
  return Promise.race([p.then(() => 'resolved' as const), sleep]).finally(() => clearTimeout(timer))
}

beforeAll(async () => {
  env = await setupEnv()
})
// alice owns LOOM (cap 4, memberCount 2); bob is a member and keeps his approved request; /acl mirrors both.
beforeEach(async () => {
  await env.clearFirestore()
  await env.clearDatabase()
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom(),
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

it('leaveLoom removes member, request and acl entry; requesting again works', async () => {
  const alice = as('alice')
  const bob = as('bob')
  await leaveLoom(LOOM, 'bob', bob)
  expect(await readMember(alice, 'bob')).toBeUndefined()
  expect(await readRequest(bob, 'bob')).toBeUndefined()
  expect(await getLoom(LOOM, bob)).toMatchObject({ memberCount: 1 })
  await vi.waitFor(async () => expect(await readAsAdmin(`acl/${LOOM}`)).toEqual({ owner: 'alice', members: { alice: true } }))

  await sendJoinRequest(LOOM, 'bob', requestInput('bob'), bob)
  expect(await readRequest(bob, 'bob')).toMatchObject({ status: 'pending', ownerUid: 'alice' })
})

it('removeMember by the owner does the same', async () => {
  const alice = as('alice')
  const bob = as('bob')
  await removeMember(LOOM, 'bob', alice)
  expect(await readMember(alice, 'bob')).toBeUndefined()
  expect(await readRequest(alice, 'bob')).toBeUndefined()
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 1 })
  await vi.waitFor(async () => expect(await readAsAdmin(`acl/${LOOM}`)).toEqual({ owner: 'alice', members: { alice: true } }))

  await sendJoinRequest(LOOM, 'bob', requestInput('bob'), bob)
  expect(await readRequest(bob, 'bob')).toMatchObject({ status: 'pending' })
})

it('leave and remove decrement', async () => {
  // alice 7.3 (not counted here), bob 5.5, carol 8.2: each drop takes off exactly that member's amount.
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ layout: 'split', memberCount: 3, givenTotalTenths: 210 }),
    [`looms/${LOOM}/members/alice`]: fx.givenMember('alice'),
    [`looms/${LOOM}/members/bob`]: fx.givenMember('bob', { givenMemoryGB: 5.5, computePct: 80 }),
    [`looms/${LOOM}/members/carol`]: fx.givenMember('carol', { givenMemoryGB: 8.2, computePct: 40 }),
  })
  const alice = as('alice')
  await leaveLoom(LOOM, 'bob', as('bob'))
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 2, givenTotalTenths: 155 })
  await removeMember(LOOM, 'carol', alice)
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 1, givenTotalTenths: 73 })
})

it('unstamped leave leaves the total', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ memberCount: 3, givenTotalTenths: 73 }),
    [`looms/${LOOM}/members/alice`]: fx.givenMember('alice'),
    [`looms/${LOOM}/members/carol`]: fx.member('carol'),
  })
  const alice = as('alice')
  await leaveLoom(LOOM, 'bob', as('bob'))
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 2, givenTotalTenths: 73 })
  await removeMember(LOOM, 'carol', alice)
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 1, givenTotalTenths: 73 })
})

it('an unstamped leave adds no total to a loom without one', async () => {
  const bob = as('bob')
  await leaveLoom(LOOM, 'bob', bob)
  expect(await getLoom(LOOM, bob)).not.toHaveProperty('givenTotalTenths')
})

it('stamp idempotent', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ layout: 'split', givenTotalTenths: 73 }) })
  const bob = as('bob')
  const before = await getLoom(LOOM, bob)
  await stampGiven(LOOM, 'bob', { memoryGB: 5.5, computePct: 80 }, bob)
  const stamped = await getLoom(LOOM, bob)
  expect(stamped).toMatchObject({ givenTotalTenths: 128 })
  expect(stamped!.updatedAt).toEqual(before!.updatedAt)   // the stamp moves only the total
  expect(await readMember(bob, 'bob')).toMatchObject({ givenMemoryGB: 5.5, computePct: 80 })

  // Other amounts, so a second write would show; the rules would deny it too, and this call doesn't reject.
  await stampGiven(LOOM, 'bob', { memoryGB: 9, computePct: 50 }, bob)
  expect(await getLoom(LOOM, bob)).toEqual(stamped)
  expect(await readMember(bob, 'bob')).toMatchObject({ givenMemoryGB: 5.5, computePct: 80 })
})

it('a member who already has an amount never gets stamped', async () => {
  await seed(env, {
    [`looms/${LOOM}`]: fx.loom({ layout: 'split', givenTotalTenths: 73 }),
    [`looms/${LOOM}/members/bob`]: fx.givenMember('bob'),
  })
  const bob = as('bob')
  await stampGiven(LOOM, 'bob', { memoryGB: 5.5, computePct: 80 }, bob)
  expect(await getLoom(LOOM, bob)).toMatchObject({ givenTotalTenths: 73 })
  expect(await readMember(bob, 'bob')).toMatchObject({ givenMemoryGB: 7.3, computePct: 100 })
})

it('two stamps at once: the loser is denied or finds it done, and the total counts one', async () => {
  await seed(env, { [`looms/${LOOM}`]: fx.loom({ layout: 'split', givenTotalTenths: 73 }) })
  const bob = as('bob')
  const results = await Promise.allSettled([
    stampGiven(LOOM, 'bob', { memoryGB: 5.5, computePct: 80 }, bob),
    stampGiven(LOOM, 'bob', { memoryGB: 5.5, computePct: 80 }, as('bob')),
  ])
  for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'permission-denied' })
  expect(results.some((r) => r.status === 'fulfilled')).toBe(true)
  expect(await getLoom(LOOM, bob)).toMatchObject({ givenTotalTenths: 128 })
})

it('subscribeMembers and subscribeMyMemberships list members and my looms', async () => {
  await seed(env, {
    [`looms/${LOOM2}`]: fx.loom({ ownerUid: 'bob', ownerName: 'Bob', memberCount: 1 }),
    [`looms/${LOOM2}/members/bob`]: fx.member('bob', { role: 'owner' }),
  })
  const bob = as('bob')
  const members = vi.fn<(m: Member[]) => void>()
  const mine = vi.fn<(m: { loomId: string; member: Member }[]) => void>()
  const unsubscribeMembers = subscribeMembers(LOOM, members, { ctx: bob })
  const unsubscribeMine = subscribeMyMemberships('bob', mine, { ctx: bob })
  try {
    await vi.waitFor(() => expect(members.mock.lastCall?.[0].map((m) => [m.uid, m.role]).sort())
      .toEqual([['alice', 'owner'], ['bob', 'member']]))
    await vi.waitFor(() => expect(mine.mock.lastCall?.[0].map((m) => [m.loomId, m.member.role]).sort())
      .toEqual([[LOOM, 'member'], [LOOM2, 'owner']]))
  } finally {
    unsubscribeMembers()
    unsubscribeMine()
  }
})

it('subscribeMyLooms lists owned and joined looms with roles, follows a rename and drops a loom after leaving', async () => {
  await seed(env, {
    [`looms/${LOOM2}`]: fx.loom({ name: 'Bob’s loom', ownerUid: 'bob', ownerName: 'Bob', memberCount: 1 }),
    [`looms/${LOOM2}/members/bob`]: fx.member('bob', { role: 'owner' }),
  })
  const alice = as('alice')
  const bob = as('bob')
  const cb = vi.fn<(e: { loom: Loom; role: MemberDoc['role'] }[]) => void>()
  const rows = () => (cb.mock.lastCall?.[0] ?? []).map((e) => [e.loom.id, e.loom.name, e.role]).sort()
  const unsubscribe = subscribeMyLooms('bob', cb, { ctx: bob })
  try {
    await vi.waitFor(() => expect(cb).toHaveBeenCalled())
    // The first emit already carries both looms: it waits for each loom's first snapshot.
    expect(cb.mock.calls[0][0]).toHaveLength(2)
    expect(rows()).toEqual([[LOOM, 'Test loom', 'member'], [LOOM2, 'Bob’s loom', 'owner']])

    await updateLoom(LOOM, { name: 'Renamed loom' }, alice)
    await vi.waitFor(() => expect(rows()).toEqual([[LOOM, 'Renamed loom', 'member'], [LOOM2, 'Bob’s loom', 'owner']]))

    await leaveLoom(LOOM, 'bob', bob)
    await vi.waitFor(() => expect(rows()).toEqual([[LOOM2, 'Bob’s loom', 'owner']]))
    const calls = cb.mock.calls.length
    await updateLoom(LOOM, { name: 'Renamed again' }, alice)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(cb.mock.calls.length).toBe(calls)   // the dropped loom's listener is gone
  } finally {
    unsubscribe()
  }
})

it('transferOwnership swaps roles, moves ownerUid on the loom and pending requests, and hands /acl owner', async () => {
  await seed(env, { [`looms/${LOOM}/requests/carol`]: fx.request('carol') })
  const alice = as('alice')
  const bob = as('bob')
  await expect(transferOwnership(LOOM, 'carol', alice)).rejects.toMatchObject({ code: 'not-found' })
  await expect(transferOwnership(LOOM, 'alice', alice)).rejects.toMatchObject({ code: 'not-found' })

  await transferOwnership(LOOM, 'bob', alice)
  expect(await getLoom(LOOM, bob)).toMatchObject({ ownerUid: 'bob', ownerName: 'Bob', memberCount: 2 })
  expect(await readMember(bob, 'alice')).toMatchObject({ role: 'member' })
  expect(await readMember(bob, 'bob')).toMatchObject({ role: 'owner' })
  expect(await readRequest(bob, 'carol')).toMatchObject({ status: 'pending', ownerUid: 'bob' })
  expect(await readRequest(bob, 'bob')).toMatchObject({ status: 'approved', ownerUid: 'alice' })   // only pending ones move
  await vi.waitFor(async () => expect(await readAsAdmin(`acl/${LOOM}`)).toEqual({ owner: 'bob',
    members: { alice: true, bob: true } }))
})

it('approve and transfer resolve while the /acl write is denied', async () => {
  await seed(env, {
    [`looms/${LOOM}/requests/carol`]: fx.request('carol'),
    [`looms/${LOOM}/requests/dave`]: fx.request('dave'),
  })
  const squatted = { owner: 'dave', members: { dave: true } }
  await seedRtdb(env, `acl/${LOOM}`, squatted)
  const alice = as('alice')
  const bob = as('bob')

  expect(await within5s(approveJoinRequest(LOOM, { uid: 'carol' }, alice))).toBe('resolved')
  expect(await readMember(alice, 'carol')).toMatchObject({ role: 'member', nodeId: 'c'.repeat(64) })
  expect(await getLoom(LOOM, alice)).toMatchObject({ memberCount: 3 })
  expect(await readRequest(alice, 'carol')).toMatchObject({ status: 'approved' })

  expect(await within5s(transferOwnership(LOOM, 'bob', alice))).toBe('resolved')
  expect(await getLoom(LOOM, bob)).toMatchObject({ ownerUid: 'bob', ownerName: 'Bob' })
  expect(await readMember(bob, 'alice')).toMatchObject({ role: 'member' })
  expect(await readMember(bob, 'bob')).toMatchObject({ role: 'owner' })
  expect(await readRequest(bob, 'dave')).toMatchObject({ status: 'pending', ownerUid: 'bob' })
  expect(await readAsAdmin(`acl/${LOOM}`)).toEqual(squatted)
})

it('updateMyMember changes own nodeId', async () => {
  const bob = as('bob')
  await updateMyMember(LOOM, 'bob', { nodeId: 'e'.repeat(64), city: 'Sofia' }, bob)
  expect(await readMember(bob, 'bob')).toEqual({ ...fx.member('bob'), nodeId: 'e'.repeat(64), city: 'Sofia',
    joinedAt: expect.any(Timestamp) })
  await expect(updateMyMember(LOOM, 'alice', { city: 'Sofia' }, bob)).rejects.toMatchObject({ code: 'permission-denied' })
})
