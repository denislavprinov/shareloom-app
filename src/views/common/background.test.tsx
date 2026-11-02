import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { repairAcl, subscribeAcl, type AclEntry } from '../../data/acl'
import { saveConfig } from '../../data/configs'
import { subscribeMembers, updateMyMember } from '../../data/members'
import { claimHead, createPresenceWriter, releaseHead, subscribeHead, subscribePresence } from '../../data/presence'
import type { Head, Loom, Member, ModelConfig, Presence, RuntimeLoom } from '../../data/types'
import { writeUsage } from '../../data/usage'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe, sampleSpeed } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { BackgroundSync, forgetLastRuntimeSync, resubscribing, stopRuntime } from './background'
import { apple36, internetPublic, lanPublic, members, models, nvidia, splitPublic } from './fixtures'
import { LoomsContext, type LoomsState, type MyLoom } from './LoomsContext'
import { MachineContext, type MachineState } from './MachineContext'
import { defaultConfig } from './runtimeLooms'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../../data/acl', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../data/acl')>(), subscribeAcl: vi.fn(), repairAcl: vi.fn(),
}))
vi.mock('../../data/configs', () => ({ subscribeConfigs: vi.fn(), saveConfig: vi.fn() }))
vi.mock('../../data/members', () => ({ subscribeMembers: vi.fn(), updateMyMember: vi.fn() }))
vi.mock('../../data/presence', () => ({
  subscribePresence: vi.fn(), subscribeHead: vi.fn(), createPresenceWriter: vi.fn(), claimHead: vi.fn(), releaseHead: vi.fn(),
}))
vi.mock('../../data/usage', () => ({ usageDay: (d: Date) => d.toISOString().slice(0, 10), writeUsage: vi.fn() }))
const updating = vi.hoisted(() => {
  let on = false
  const subs = new Set<(u: boolean) => void>()
  return {
    isUpdating: () => on,
    onUpdatingChange: (cb: (u: boolean) => void) => {
      subs.add(cb)
      return () => {
        subs.delete(cb)
      }
    },
    set(v: boolean) {
      on = v
      for (const cb of subs) cb(v)
    },
  }
})
vi.mock('../../update/updater', () => ({ isUpdating: updating.isUpdating, onUpdatingChange: updating.onUpdatingChange }))

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))
const config: ModelConfig = { memoryGB: 20, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: at }
const [sofia, mira] = members

const my = (loom: Loom, c: ModelConfig | null = config): MyLoom => ({
  loom, role: 'member', model: models.find((m) => m.id === loom.modelId), config: c, runtime: null,
})

const machineState = (over: Partial<MachineState>): MachineState => ({
  identity: sampleIdentity, probe: sampleProbe, speed: apple36.speed, snapshot: apple36,
  probeError: null, speedTesting: false, speedError: null,
  reprobe: vi.fn(async () => sampleProbe), runSpeedTest: vi.fn(async () => sampleSpeed),
  ...over,
})

const loomsState = (over: Partial<LoomsState>): LoomsState => ({
  ready: true, configsReady: true, mine: [], pending: [], requestsByLoom: {}, pendingTotal: 0,
  runtimeStatus: null, progress: {}, diskUsage: [], roleIn: () => null,
  refreshDisk: () => {}, deleteModel: async () => {},
  ...over,
})

/** Fresh context objects on every call, as a new snapshot would give. */
const tree = (looms: Partial<LoomsState>, machine: Partial<MachineState> = {}) => (
  <MachineContext value={machineState(machine)}>
    <LoomsContext value={loomsState(looms)}><BackgroundSync /></LoomsContext>
  </MachineContext>
)

// The latest callback per loom for each subscription, and every unsubscribe handed out.
const feed = {} as {
  members: Record<string, (m: Member[]) => void>
  presence: Record<string, (p: Record<string, Presence>) => void>
  head: Record<string, (h: Head | null) => void>
  acl: Record<string, (a: AclEntry | null) => void>
}
let unsubs: Mock[] = []
const track = () => {
  const off = vi.fn()
  unsubs.push(off)
  return off
}

let calls: { cmd: string; args: unknown }[]
const argsOf = (cmd: string) => calls.filter((c) => c.cmd === cmd).map((c) => c.args)
const syncs = () => (argsOf('runtime_sync') as { looms: RuntimeLoom[] }[]).map((a) => a.looms)
const settle = () => act(async () => {
  vi.advanceTimersByTime(500)
})

const online = (over: Partial<Presence> = {}): Presence => ({
  uid: sofia.uid, state: 'serving', load: 0.2, givenMemoryGB: 24, layers: null, nodeAddr: 'addr-sofia', lastSeen: 1, ...over,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  updating.set(false)
  forgetLastRuntimeSync()
  unsubs = []
  Object.assign(feed, { members: {}, presence: {}, head: {}, acl: {} })
  vi.mocked(useSession).mockReturnValue({ user: { uid: mira.uid } as User, displayName: mira.displayName, identity: sampleIdentity })
  vi.mocked(subscribeMembers).mockImplementation((loomId, cb) => {
    feed.members[loomId] = cb
    return track()
  })
  vi.mocked(subscribePresence).mockImplementation((loomId, cb) => {
    feed.presence[loomId] = cb
    return track()
  })
  vi.mocked(subscribeHead).mockImplementation((loomId, cb) => {
    feed.head[loomId] = cb
    return track()
  })
  vi.mocked(subscribeAcl).mockImplementation((loomId, cb) => {
    feed.acl[loomId] = cb
    return track()
  })
  vi.mocked(repairAcl).mockResolvedValue('fixed')
  vi.mocked(saveConfig).mockResolvedValue(undefined)
  vi.mocked(updateMyMember).mockResolvedValue(undefined)
  vi.mocked(createPresenceWriter).mockImplementation(() => ({ write: vi.fn(), stop: vi.fn(async () => {}) }))
  vi.mocked(claimHead).mockResolvedValue(false)
  vi.mocked(releaseHead).mockResolvedValue(undefined)
  vi.mocked(writeUsage).mockResolvedValue(undefined)
  calls = mockCommands().calls
})
afterEach(() => {
  cleanup()   // before clearMocks: unmounting announces [] through the mock core
  clearMocks()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('announces open lan looms with public flag and re-announces on network change', () => {
  const studio: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Studio', visibility: 'private' }
  const mine = [my(lanPublic), my(studio), my(internetPublic), my({ ...lanPublic, id: 'LM-R8WD-5KTX', status: 'closed' })]
  const announced = [
    { loomId: lanPublic.id, public: true, name: lanPublic.name, modelId: lanPublic.modelId },
    { loomId: studio.id, public: false, name: 'Studio', modelId: studio.modelId },
  ]
  const { rerender, unmount } = render(tree({ mine }))
  expect(argsOf('lan_announce')).toEqual([])   // not before the members are in
  for (const { id } of [lanPublic, studio, internetPublic]) act(() => feed.members[id](members))
  expect(argsOf('lan_announce')).toEqual([{ looms: announced }])

  rerender(tree({ mine: [...mine] }))
  expect(argsOf('lan_announce')).toHaveLength(1)

  rerender(tree({ mine }, { probe: { ...sampleProbe, networkId: '0a1b2c3d4e5f6a7b' } }))
  expect(argsOf('lan_announce')).toEqual([{ looms: announced }, { looms: announced }])

  unmount()
  expect(argsOf('lan_announce').at(-1)).toEqual({ looms: [] })
})

it('pushes runtime_sync once per distinct state', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic), my(lanPublic, null)] }))
  act(() => feed.members[internetPublic.id](members))
  act(() => feed.members[lanPublic.id](members))
  await settle()
  expect(syncs()).toEqual([[{
    loomId: internetPublic.id, network: 'internet', layout: 'copies', modelId: internetPublic.modelId, config,
    peers: [{ uid: sofia.uid, machineId: nvidia.machineId, nodeId: sofia.nodeId, nodeAddr: null, givenMemoryGB: null, online: false, ready: false }],
    head: null,
  }]])

  rerender(tree({ mine: [my(internetPublic), my(lanPublic, null)] }))
  act(() => feed.members[internetPublic.id](members.map((m) => ({ ...m }))))
  await settle()
  expect(syncs()).toHaveLength(1)

  act(() => feed.presence[internetPublic.id]({ [nvidia.machineId]: online() }))
  await settle()
  expect(syncs()).toHaveLength(2)
  expect(syncs()[1][0].peers[0]).toMatchObject({ nodeAddr: 'addr-sofia', givenMemoryGB: 24, online: true })
})

it('a loom leaving my looms deletes no model', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  rerender(tree({ mine: [] }))
  await settle()
  await act(async () => { vi.advanceTimersByTime(10_000) })
  expect(argsOf('model_delete')).toEqual([])
})

it('stops the runtime on sign-out, and the next sign-in pushes its whole state again', async () => {
  const before = render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(syncs()).toHaveLength(1)
  const pushed = syncs()[0]

  // A change the signed-out session still had pending is never pushed.
  before.rerender(tree({ mine: [my(internetPublic, { ...config, memoryGB: 12 })] }))
  await act(() => stopRuntime())
  await settle()
  expect(syncs()).toEqual([pushed, []])
  before.unmount()

  render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(syncs()).toEqual([pushed, [], pushed])
})

it('does not push while updating and pushes again after', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(syncs()).toHaveLength(1)

  act(() => updating.set(true))
  rerender(tree({ mine: [my(internetPublic, { ...config, memoryGB: 16 })] }))
  await settle()
  expect(syncs()).toHaveLength(1)                     // nothing while the update stops the looms

  act(() => updating.set(false))
  await settle()
  expect(syncs()).toHaveLength(2)                     // the current state, once the update gave up
  expect(syncs()[1][0].config.memoryGB).toBe(16)

  act(() => updating.set(true))
  act(() => updating.set(false))
  await settle()
  expect(syncs()).toHaveLength(3)                     // the same state again: the core runs nothing after a stop
  expect(syncs()[2]).toEqual(syncs()[1])
})

it('a new snapshot of the same state does not delay the push', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  await act(async () => {
    vi.advanceTimersByTime(300)
  })
  rerender(tree({ mine: [{ ...my(internetPublic), runtime: null }] }))   // as a runtime status event renews `mine`
  await act(async () => {
    vi.advanceTimersByTime(200)
  })
  expect(syncs()).toHaveLength(1)
})

it('a config whose only change is updatedAt does not push again', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(syncs()).toHaveLength(1)

  rerender(tree({ mine: [my(internetPublic, { ...config, updatedAt: Timestamp.fromMillis(at.toMillis() + 40) })] }))
  await settle()
  expect(syncs()).toHaveLength(1)

  rerender(tree({ mine: [my(internetPublic, { ...config, memoryGB: 12 })] }))
  await settle()
  expect(syncs()).toHaveLength(2)
})

it('retries a runtime_sync the core rejected on the next change', async () => {
  let fail = true
  calls = mockCommands({
    runtime_sync: () => {
      if (fail) throw { code: 'error', message: 'busy' }
    },
  }).calls
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id]([mira]))
  await settle()
  expect(syncs()).toHaveLength(1)

  fail = false
  rerender(tree({ mine: [my(internetPublic)] }))
  act(() => feed.members[internetPublic.id](members))
  act(() => feed.members[internetPublic.id]([mira]))   // back to the state that failed
  await settle()
  expect(syncs()).toHaveLength(2)
})

it('writes a default config once for a membership without one', async () => {
  const { rerender } = render(tree({ mine: [my(lanPublic, null), my(internetPublic)] }))
  expect(saveConfig).not.toHaveBeenCalled()   // not before its members are in
  act(() => feed.members[lanPublic.id](members))
  expect(saveConfig).toHaveBeenCalledTimes(1)
  expect(saveConfig).toHaveBeenCalledWith(
    mira.uid, sampleIdentity.machineId, lanPublic.id,
    defaultConfig(lanPublic, lanPublic.minimums, models[1], sampleProbe.usableModelMemoryGB),
  )

  rerender(tree({ mine: [my(lanPublic, null), my(internetPublic)] }))
  expect(saveConfig).toHaveBeenCalledTimes(1)

  // A failed write is tried again on the next snapshot.
  vi.mocked(saveConfig).mockRejectedValueOnce(new Error('offline'))
  const studio: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD' }
  rerender(tree({ mine: [my(lanPublic, null), my(studio, null)] }))
  act(() => feed.members[studio.id](members))
  expect(saveConfig).toHaveBeenCalledTimes(2)
  await act(async () => {})
  rerender(tree({ mine: [my(lanPublic, null), my(studio, null)] }))
  expect(saveConfig).toHaveBeenCalledTimes(3)
  expect(vi.mocked(saveConfig).mock.calls.map((c) => c[2])).toEqual([lanPublic.id, studio.id, studio.id])
})

it('does not write a default config before configsReady', () => {
  const mine = [my(lanPublic, null)]
  const { rerender } = render(tree({ mine, configsReady: false }))
  act(() => feed.members[lanPublic.id](members))
  rerender(tree({ mine }, { probe: null }))
  expect(saveConfig).not.toHaveBeenCalled()

  rerender(tree({ mine }))
  expect(saveConfig).toHaveBeenCalledTimes(1)
})

it('a membership held from another of my machines is not announced, synced or given a config', async () => {
  const elsewhere = [sofia, { ...mira, machineId: 'm-other' }]
  const studio: Loom = { ...lanPublic, id: 'LM-7K3Q-92XD', name: 'Studio' }
  const closed: Loom = { ...lanPublic, id: 'LM-R8WD-5KTX', status: 'closed' }
  const serving = { state: 'serving', load: 0.2, layers: null, isHead: false, error: null, usage: { day: '2026-10-31', requestsServed: 0, tokensServed: 0, requestsMade: 0 } } as const
  const runtimeStatus = { nodeAddr: null, looms: [{ loomId: lanPublic.id, ...serving }, { loomId: internetPublic.id, ...serving }] }
  render(tree({ mine: [my(lanPublic), my(studio, null), my(internetPublic), my(closed, null)], runtimeStatus }))
  act(() => feed.members[lanPublic.id](elsewhere))
  act(() => feed.members[studio.id](elsewhere))
  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(argsOf('lan_announce')).toEqual([{ looms: [] }])
  expect(syncs().map((looms) => looms.map((l) => l.loomId))).toEqual([[internetPublic.id]])
  expect(saveConfig).not.toHaveBeenCalled()
  expect(vi.mocked(createPresenceWriter).mock.calls).toEqual([[internetPublic.id, sampleIdentity.machineId, mira.uid]])
  // The core serves it and a presence of this machine is in its feed with nobody at the head, yet nothing is claimed.
  act(() => feed.presence[lanPublic.id]({ [sampleIdentity.machineId]: online({ uid: mira.uid, givenMemoryGB: 20 }) }))
  act(() => feed.head[lanPublic.id](null))
  await settle()
  expect(claimHead).not.toHaveBeenCalled()

  // Once my member doc names this machine, the loom is held here.
  act(() => feed.members[studio.id](members))
  await settle()
  expect(argsOf('lan_announce').at(-1)).toEqual({ looms: [{ loomId: studio.id, public: true, name: 'Studio', modelId: studio.modelId }] })
  expect(saveConfig).toHaveBeenCalledTimes(1)
  expect(vi.mocked(saveConfig).mock.calls[0].slice(0, 3)).toEqual([mira.uid, sampleIdentity.machineId, studio.id])
  expect(vi.mocked(createPresenceWriter).mock.calls.map((c) => c[0])).toEqual([internetPublic.id, studio.id])
})

it('announces and syncs once the members of every open loom are in; a default config needs only its own', async () => {
  render(tree({ mine: [my(lanPublic, null), my(internetPublic)] }))
  act(() => feed.members[lanPublic.id](members))
  await settle()
  expect(argsOf('lan_announce')).toEqual([])
  expect(syncs()).toEqual([])
  expect(vi.mocked(saveConfig).mock.calls.map((c) => c[2])).toEqual([lanPublic.id])

  act(() => feed.members[internetPublic.id](members))
  await settle()
  expect(argsOf('lan_announce')).toEqual([{ looms: [{ loomId: lanPublic.id, public: true, name: lanPublic.name, modelId: lanPublic.modelId }] }])
  expect(syncs().map((looms) => looms.map((l) => l.loomId))).toEqual([[internetPublic.id]])
})

it('updates my member nodeId when it differs from this machine', async () => {
  render(tree({ mine: [my(internetPublic), my(lanPublic)] }))
  const stale = [sofia, { ...mira, nodeId: 'f'.repeat(64) }]
  act(() => feed.members[internetPublic.id](stale))
  act(() => feed.members[lanPublic.id]([{ ...mira, machineId: 'm-other', nodeId: 'e'.repeat(64) }]))
  act(() => feed.members[internetPublic.id](stale.map((m) => ({ ...m }))))
  expect(updateMyMember).toHaveBeenCalledTimes(1)
  expect(updateMyMember).toHaveBeenCalledWith(internetPublic.id, mira.uid, { nodeId: sampleIdentity.nodeId })

  // Up to date: nothing more.
  act(() => feed.members[internetPublic.id](members))
  expect(updateMyMember).toHaveBeenCalledTimes(1)
})

it('retries a failed nodeId update on the next members snapshot', async () => {
  vi.mocked(updateMyMember).mockRejectedValueOnce(new Error('offline'))
  render(tree({ mine: [my(internetPublic)] }))
  const stale = [sofia, { ...mira, nodeId: 'f'.repeat(64) }]
  act(() => feed.members[internetPublic.id](stale))
  await act(async () => {})
  act(() => feed.members[internetPublic.id](stale.map((m) => ({ ...m }))))
  expect(updateMyMember).toHaveBeenCalledTimes(2)
})

it('re-subscribes presence the rules refused', async () => {
  vi.mocked(subscribePresence).mockImplementationOnce((_loomId, _cb, opts) => {
    queueMicrotask(() => opts?.onError?.(new Error('permission_denied')))
    return track()
  })
  const { unmount } = render(tree({ mine: [my(lanPublic)] }))
  act(() => feed.members[lanPublic.id]([{ ...sofia, machineId: nvidia.machineId }, mira]))
  await act(async () => {})   // the refusal arrives
  expect(subscribePresence).toHaveBeenCalledTimes(1)

  await act(async () => {
    vi.advanceTimersByTime(999)
  })
  expect(subscribePresence).toHaveBeenCalledTimes(1)
  expect(syncs().at(-1)?.[0].peers[0].online).toBe(false)

  await act(async () => {
    vi.advanceTimersByTime(1)
  })
  expect(subscribePresence).toHaveBeenCalledTimes(2)
  act(() => feed.presence[lanPublic.id]({ [nvidia.machineId]: online() }))
  act(() => feed.head[lanPublic.id]({ machineId: nvidia.machineId, uid: sofia.uid, since: 1 }))
  await settle()
  expect(syncs().at(-1)?.[0]).toMatchObject({ peers: [{ online: true, nodeAddr: 'addr-sofia' }], head: { machineId: nvidia.machineId } })

  unmount()
  await act(async () => {
    vi.advanceTimersByTime(60_000)
  })
  expect(subscribePresence).toHaveBeenCalledTimes(2)
  expect(unsubs).toHaveLength(4)   // members, refused presence, presence, head
  for (const off of unsubs) expect(off).toHaveBeenCalledTimes(1)
})

it('subscribes /head for lan and split internet looms only', () => {
  render(tree({ mine: [my(lanPublic), my(internetPublic), my(splitPublic)] }))
  expect(vi.mocked(subscribePresence).mock.calls.map((c) => c[0])).toEqual([lanPublic.id, internetPublic.id, splitPublic.id])
  expect(vi.mocked(subscribeHead).mock.calls.map((c) => c[0])).toEqual([lanPublic.id, splitPublic.id])
  expect(subscribeHead).not.toHaveBeenCalledWith(internetPublic.id, expect.anything(), expect.anything())
})

it('resubscribing backs off to its last delay and stops when unsubscribed', async () => {
  const onErrors: ((e: unknown) => void)[] = []
  const subscribe = vi.fn((onError: (e: unknown) => void) => {
    onErrors.push(onError)
    return track()
  })
  const off = resubscribing(subscribe, [10, 20])
  const fail = async () => {
    onErrors.at(-1)?.(new Error('denied'))
    onErrors.at(-1)?.(new Error('denied again'))   // a second error from the same attempt counts once
  }
  await fail()
  vi.advanceTimersByTime(9)
  expect(subscribe).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  expect(subscribe).toHaveBeenCalledTimes(2)
  await fail()
  vi.advanceTimersByTime(20)
  expect(subscribe).toHaveBeenCalledTimes(3)
  await fail()
  vi.advanceTimersByTime(20)
  expect(subscribe).toHaveBeenCalledTimes(4)

  off()
  onErrors.at(-1)?.(new Error('late'))
  vi.advanceTimersByTime(100)
  expect(subscribe).toHaveBeenCalledTimes(4)
  for (const u of unsubs) expect(u).toHaveBeenCalledTimes(1)
})

describe('useAclRepair', () => {
  const REPAIR_AFTER_MS = 35_000
  const owned = (loom: Loom): MyLoom => ({ ...my(loom), role: 'owner' })
  const fullAcl = { owner: mira.uid, members: Object.fromEntries(members.map((m) => [m.uid, true as const])) }
  const wait = (ms: number) => act(async () => {
    vi.advanceTimersByTime(ms)
  })

  it('repairs a loom I own whose /acl is missing, after the mirror had its chance', async () => {
    render(tree({ mine: [owned(internetPublic)] }))
    act(() => feed.members[internetPublic.id](members))
    act(() => feed.acl[internetPublic.id](null))
    await wait(REPAIR_AFTER_MS - 1)
    expect(repairAcl).not.toHaveBeenCalled()
    await wait(1)
    expect(vi.mocked(repairAcl).mock.calls).toEqual([[internetPublic.id, mira.uid]])
  })

  it('repairs a loom I own whose /acl misses a member', async () => {
    render(tree({ mine: [owned(internetPublic)] }))
    act(() => feed.members[internetPublic.id](members))
    act(() => feed.acl[internetPublic.id]({ owner: mira.uid, members: { [mira.uid]: true } }))
    await wait(REPAIR_AFTER_MS)
    expect(repairAcl).toHaveBeenCalledTimes(1)
  })

  it('leaves a loom whose /acl matches, and one that lands during the wait', async () => {
    render(tree({ mine: [owned(internetPublic)] }))
    act(() => feed.members[internetPublic.id](members))
    act(() => feed.acl[internetPublic.id](null))
    await wait(REPAIR_AFTER_MS - 1)
    act(() => feed.acl[internetPublic.id](fullAcl))
    await wait(REPAIR_AFTER_MS * 2)
    expect(repairAcl).not.toHaveBeenCalled()
  })

  it('decides nothing before both the members and /acl are in', async () => {
    render(tree({ mine: [owned(internetPublic)] }))
    act(() => feed.acl[internetPublic.id](null))
    await wait(REPAIR_AFTER_MS * 2)
    expect(repairAcl).not.toHaveBeenCalled()
  })

  it('doesn’t watch /acl of a loom I only belong to, or one that closed', () => {
    render(tree({ mine: [my(internetPublic), owned({ ...lanPublic, status: 'closed' })] }))
    expect(subscribeAcl).not.toHaveBeenCalled()
  })

  it('stops watching and repairing on unmount', async () => {
    const { unmount } = render(tree({ mine: [owned(internetPublic)] }))
    act(() => feed.members[internetPublic.id](members))
    act(() => feed.acl[internetPublic.id](null))
    unmount()
    await wait(REPAIR_AFTER_MS * 2)
    expect(repairAcl).not.toHaveBeenCalled()
  })
})
