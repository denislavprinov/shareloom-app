import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { claimHead, createPresenceWriter, releaseHead, type PresenceInput } from '../data/presence'
import type { Head, Loom, ModelConfig, Presence, RuntimeStatus } from '../data/types'
import { writeUsage } from '../data/usage'
import { modelById } from '../catalogue/catalogue'
import { clearMocks, mockCommands, sampleIdentity } from '../ipc/mocks'
import { useSession } from '../shell/session'
import type { LoomFeeds } from '../views/common/background'
import { internetPublic, lanPublic, members, models, nvidia, splitPublic } from '../views/common/fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from '../views/common/LoomsContext'
import { renderView } from '../views/common/test-utils'
import { useHeadElection, usePresenceSync, useUsageWriter } from './hooks'

vi.mock('../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../data/presence', () => ({ createPresenceWriter: vi.fn(), claimHead: vi.fn(), releaseHead: vi.fn() }))
vi.mock('../data/usage', () => ({ usageDay: (d: Date) => d.toISOString().slice(0, 10), writeUsage: vi.fn() }))

const ME = sampleIdentity.machineId
const [sofia, mira] = members
const config: ModelConfig = { memoryGB: 20, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: Timestamp.fromMillis(0) }

const my = (loom: Loom, c: ModelConfig | null = config): MyLoom => ({
  loom, role: 'member', model: models.find((m) => m.id === loom.modelId), config: c, runtime: null,
})

type LoomStatus = RuntimeStatus['looms'][number]
const st = (loomId: string, over: Partial<LoomStatus> = {}): LoomStatus => ({
  loomId, state: 'serving', load: 0.2, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 },
  ...over,
})

const online = (givenMemoryGB: number, uid = mira.uid): Presence => ({
  uid, state: 'serving', load: 0.2, givenMemoryGB, layers: null, nodeAddr: null, lastSeen: 1,
})

const feedsOf = (held: string[], over: Partial<LoomFeeds> = {}): LoomFeeds => ({
  members: {}, presence: {}, head: {}, held: { looms: new Set(held), complete: true }, ...over,
})

const loomsState = (over: Partial<LoomsState>): LoomsState => ({
  ready: true, configsReady: true, mine: [], pending: [], requestsByLoom: {}, pendingTotal: 0,
  runtimeStatus: null, progress: {}, diskUsage: [], roleIn: () => null,
  refreshDisk: () => {}, deleteModel: async () => {},
  ...over,
})

function Hooks({ feeds }: { feeds: LoomFeeds }) {
  usePresenceSync(feeds)
  useHeadElection(feeds)
  useUsageWriter()
  return null
}

// The inner LoomsContext wins over renderView's, so a rerender can change `mine` and the status in place.
const tree = (looms: Partial<LoomsState>, feeds: LoomFeeds) => (
  <LoomsContext value={loomsState(looms)}><Hooks feeds={feeds} /></LoomsContext>
)

type FakeWriter = { write: Mock<(p: PresenceInput) => void>; stop: Mock<() => Promise<void>> }
let writers: Record<string, FakeWriter>
const advance = (ms: number) => act(async () => {
  vi.advanceTimersByTime(ms)
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.UTC(2026, 9, 31, 9, 12))
  writers = {}
  vi.mocked(useSession).mockReturnValue({ user: { uid: mira.uid } as User, displayName: mira.displayName, identity: sampleIdentity })
  vi.mocked(createPresenceWriter).mockImplementation((loomId) => {
    const w: FakeWriter = { write: vi.fn(), stop: vi.fn(async () => {}) }
    writers[loomId] = w
    return w
  })
  vi.mocked(claimHead).mockResolvedValue(true)
  vi.mocked(releaseHead).mockResolvedValue(undefined)
  vi.mocked(writeUsage).mockResolvedValue(undefined)
  mockCommands()
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('writes presence for each open loom from runtime status', () => {
  const status: RuntimeStatus = {
    nodeAddr: 'addr-me',
    looms: [st(internetPublic.id, { load: 0.4 }), st(lanPublic.id, { state: 'error', load: 0, layers: [0, 40], error: 'Engine crashed' })],
  }
  const mine = [my(internetPublic), my(lanPublic, { ...config, memoryGB: 24 })]
  const feeds = feedsOf([internetPublic.id, lanPublic.id])
  const { rerender } = renderView(tree({ mine, runtimeStatus: status }, feeds))

  expect(vi.mocked(createPresenceWriter).mock.calls).toEqual([
    [internetPublic.id, ME, mira.uid],
    [lanPublic.id, ME, mira.uid],
  ])
  expect(writers[internetPublic.id].write).toHaveBeenLastCalledWith({ state: 'serving', load: 0.4, givenMemoryGB: 20, layers: null, nodeAddr: 'addr-me' })
  expect(writers[lanPublic.id].write).toHaveBeenLastCalledWith({ state: 'idle', load: 0, givenMemoryGB: 24, layers: [0, 40], nodeAddr: null })
  for (const w of Object.values(writers)) {
    for (const [p] of w.write.mock.calls) {
      expect(p).not.toHaveProperty('uid')
      expect(p).not.toHaveProperty('lastSeen')
    }
  }

  // Every status goes to the writer, which throttles; the writers stay.
  rerender(tree({ mine, runtimeStatus: { ...status, looms: [st(internetPublic.id, { load: 0.9 }), status.looms[1]] } }, feeds))
  expect(writers[internetPublic.id].write).toHaveBeenLastCalledWith(expect.objectContaining({ load: 0.9 }))
  expect(createPresenceWriter).toHaveBeenCalledTimes(2)
})

it('stops the presence writer when a loom leaves', () => {
  const status: RuntimeStatus = { nodeAddr: null, looms: [st(internetPublic.id), st(lanPublic.id)] }
  const { rerender, unmount } = renderView(tree(
    { mine: [my(internetPublic), my(lanPublic)], runtimeStatus: status }, feedsOf([internetPublic.id, lanPublic.id]),
  ))
  expect(createPresenceWriter).toHaveBeenCalledTimes(2)

  rerender(tree({ mine: [my(internetPublic)], runtimeStatus: status }, feedsOf([internetPublic.id])))
  expect(writers[lanPublic.id].stop).toHaveBeenCalledTimes(1)
  expect(writers[internetPublic.id].stop).not.toHaveBeenCalled()
  expect(createPresenceWriter).toHaveBeenCalledTimes(2)

  unmount()
  expect(writers[internetPublic.id].stop).toHaveBeenCalledTimes(1)
  expect(writers[lanPublic.id].stop).toHaveBeenCalledTimes(1)
})

const lanFeeds = (head: Head | null, presence: Record<string, Presence> = { [ME]: online(20), [nvidia.machineId]: online(24, sofia.uid) }) =>
  feedsOf([lanPublic.id], { presence: { [lanPublic.id]: presence }, head: { [lanPublic.id]: head } })
const lanStatus = (over: Partial<LoomStatus> = {}): RuntimeStatus => ({ nodeAddr: null, looms: [st(lanPublic.id, over)] })

it('does not claim after 3 s if someone else claimed meanwhile', async () => {
  const { rerender } = renderView(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus() }, lanFeeds(null)))
  await advance(2000)
  rerender(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus() }, lanFeeds({ machineId: nvidia.machineId, uid: sofia.uid, since: 1 })))
  await advance(5000)
  expect(claimHead).toHaveBeenCalledTimes(0)
})

it('claims after 3 s when no one else did, and releases the head when paused', async () => {
  const { rerender } = renderView(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus() }, lanFeeds(null)))
  await advance(1500)
  rerender(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus({ load: 0.7 }) }, lanFeeds(null)))   // no restart
  await advance(1499)
  expect(claimHead).not.toHaveBeenCalled()
  await advance(1)
  expect(claimHead).toHaveBeenCalledTimes(1)
  expect(claimHead).toHaveBeenCalledWith(lanPublic.id, ME, mira.uid)

  const mineHead: Head = { machineId: ME, uid: mira.uid, since: 2 }
  rerender(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus() }, lanFeeds(mineHead)))
  await advance(5000)
  expect(claimHead).toHaveBeenCalledTimes(1)
  expect(releaseHead).not.toHaveBeenCalled()

  rerender(tree({ mine: [my(lanPublic)], runtimeStatus: lanStatus({ state: 'paused' }) }, lanFeeds(mineHead)))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)
  expect(releaseHead).toHaveBeenCalledWith(lanPublic.id, ME)
})

it('claims the head of a split internet loom, never of a copies one', async () => {
  const feedsFor = (id: string) => feedsOf([id], { presence: { [id]: { [ME]: online(20) } }, head: { [id]: null } })
  const { rerender } = renderView(tree({ mine: [my(splitPublic)], runtimeStatus: { nodeAddr: null, looms: [st(splitPublic.id)] } }, feedsFor(splitPublic.id)))
  await advance(3000)
  expect(claimHead).toHaveBeenCalledWith(splitPublic.id, ME, mira.uid)
  vi.mocked(claimHead).mockClear()
  rerender(tree({ mine: [my(internetPublic)], runtimeStatus: { nodeAddr: null, looms: [st(internetPublic.id)] } }, feedsFor(internetPublic.id)))
  await advance(5000)
  expect(claimHead).not.toHaveBeenCalled()
})

it('writes no presence and claims no head for a loom held by another machine', async () => {
  const studio: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Studio' }
  const feeds: LoomFeeds = {
    members: { [lanPublic.id]: members, [studio.id]: [sofia, { ...mira, machineId: 'm-other' }] },
    presence: { [lanPublic.id]: { [ME]: online(20) }, [studio.id]: { [ME]: online(20), 'm-other': online(20) } },
    head: { [lanPublic.id]: null, [studio.id]: null },
    held: { looms: new Set([lanPublic.id]), complete: true },
  }
  const status: RuntimeStatus = { nodeAddr: null, looms: [st(lanPublic.id), st(studio.id)] }
  renderView(tree({ mine: [my(lanPublic), my(studio)], runtimeStatus: status }, feeds))
  await advance(5000)

  expect(vi.mocked(createPresenceWriter).mock.calls.map((c) => c[0])).toEqual([lanPublic.id])
  expect(writers[lanPublic.id].write).toHaveBeenCalled()
  expect(vi.mocked(claimHead).mock.calls).toEqual([[lanPublic.id, ME, mira.uid]])
})

// This machine gives 9.6 GB on a 13.6 GB model; 'm-big' at 16 GB covers it.
const giving9 = { ...my(splitPublic, { ...config, memoryGB: 9.6 }), model: modelById('gpt-oss-20b-mxfp4') }
const splitTree = (head: Head | null, presence: Record<string, Presence>, status: Partial<LoomStatus>) => tree(
  { mine: [giving9], runtimeStatus: { nodeAddr: null, looms: [st(splitPublic.id, status)] } },
  feedsOf([splitPublic.id], { presence: { [splitPublic.id]: presence }, head: { [splitPublic.id]: head } }),
)
const iHold: Head = { machineId: ME, uid: mira.uid, since: 2 }
const bigHolds: Head = { machineId: 'm-big', uid: sofia.uid, since: 1 }   // `online`'s `serving` is published after this claim
const big = online(16, sofia.uid)
const idleNow = { state: 'idle', load: 0 } as const

it('a head that can’t hold the model hands over once', async () => {
  const both = { [ME]: online(9.6), 'm-big': big }
  const { rerender } = renderView(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)
  expect(releaseHead).toHaveBeenCalledWith(splitPublic.id, ME)
  rerender(splitTree(iHold, both, idleNow))   // the head feed hasn't fired yet
  await advance(5000)
  rerender(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)

  rerender(splitTree(null, both, idleNow))
  await advance(14_999)
  expect(claimHead).not.toHaveBeenCalled()
  await advance(1)
  expect(claimHead).toHaveBeenCalledTimes(1)     // the phantom never claimed
  expect(claimHead).toHaveBeenCalledWith(splitPublic.id, ME, mira.uid)

  rerender(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)   // once per term: this time it loads

  rerender(splitTree(bigHolds, both, idleNow))
  await advance(0)
  rerender(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(2)   // another machine held it: a new term
})

it('a serving head stands firm when a covering member arrives, and hands over when one raises', async () => {
  const me = online(9.6)
  const serving = (load: number) => ({ state: 'serving', load }) as const
  const { rerender } = renderView(splitTree(iHold, { [ME]: me }, serving(0)))
  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving(0)))
  await advance(300_000)
  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving(0)))
  await advance(0)
  expect(releaseHead).not.toHaveBeenCalled()

  rerender(splitTree(iHold, { [ME]: me, 'm-big': online(9.6, sofia.uid) }, serving(0)))
  await advance(0)
  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving(0.5)))
  await advance(0)
  expect(releaseHead).not.toHaveBeenCalled()

  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving(0)))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)
})

it('a head hands back to the head it took over from, 2 minutes after it returns, while idle', async () => {
  const me = online(9.6)
  const serving = { state: 'serving', load: 0 } as const
  const { rerender } = renderView(splitTree(bigHolds, { [ME]: me, 'm-big': big }, idleNow))
  await advance(0)
  rerender(splitTree(bigHolds, { [ME]: me }, idleNow))   // it goes offline
  await advance(0)
  rerender(splitTree(iHold, { [ME]: me }, serving))
  await advance(0)

  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving))
  await advance(119_000)
  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving))   // the core's heartbeat
  await advance(0)
  expect(releaseHead).not.toHaveBeenCalled()

  await advance(1000)
  rerender(splitTree(iHold, { [ME]: me, 'm-big': big }, serving))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)
})

it('a hand-over skipped while a claim is in flight isn’t counted as done', async () => {
  let landed = () => {}
  vi.mocked(claimHead).mockImplementation(() => new Promise((resolve) => {
    landed = () => resolve(true)
  }))
  const both = { [ME]: online(9.6), 'm-big': big }
  const { rerender } = renderView(splitTree(null, both, idleNow))
  await advance(3000)
  expect(claimHead).toHaveBeenCalledTimes(1)

  rerender(splitTree(iHold, both, idleNow))   // the head feed fires before the claim's promise ends
  await advance(0)
  expect(releaseHead).not.toHaveBeenCalled()

  await act(async () => landed())
  rerender(splitTree(iHold, both, { state: 'loading', load: 0 }))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)
})

it('a loom that leaves forgets its hand-over', async () => {
  const both = { [ME]: online(9.6), 'm-big': big }
  const { rerender } = renderView(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(1)

  rerender(tree({ mine: [], runtimeStatus: { nodeAddr: null, looms: [] } }, feedsOf([])))
  await advance(0)
  rerender(splitTree(iHold, both, idleNow))
  await advance(0)
  expect(releaseHead).toHaveBeenCalledTimes(2)
})
