import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { Timestamp } from 'firebase/firestore'
import { subscribeConfigs } from '../../data/configs'
import { getLoom, subscribeMyLooms } from '../../data/looms'
import { subscribeMyPendingRequests, subscribeOwnerPendingRequests } from '../../data/requests'
import type { JoinRequest, Loom, ModelConfig, RuntimeStatus } from '../../data/types'
import type { ModelFile } from '../../ipc/commands'
import { clearMocks, emitMockEvent, mockCommands } from '../../ipc/mocks'
import { apple36, fullLoom, internetPublic, lanPublic, members, models, privateLoom, requests } from './fixtures'
import { LoomsProvider, useLooms, type LoomsState } from './LoomsContext'
import { useMachine, type MachineState } from './MachineContext'
import { renderView } from './test-utils'

vi.mock('../../data/looms', () => ({ subscribeMyLooms: vi.fn(), getLoom: vi.fn() }))
vi.mock('../../data/requests', () => ({ subscribeMyPendingRequests: vi.fn(), subscribeOwnerPendingRequests: vi.fn() }))
vi.mock('../../data/configs', () => ({ subscribeConfigs: vi.fn() }))

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))

// The latest callback each subscription was given, and one unsubscribe spy per subscription.
const feed = {} as {
  myLooms: Parameters<typeof subscribeMyLooms>[1]
  myPending: Parameters<typeof subscribeMyPendingRequests>[1]
  ownerPending: Parameters<typeof subscribeOwnerPendingRequests>[1]
  configs: Parameters<typeof subscribeConfigs>[2]
}
const stop = { myLooms: vi.fn(), myPending: vi.fn(), ownerPending: vi.fn(), configs: vi.fn() }

const LOOMS: Record<string, Loom> = Object.fromEntries([internetPublic, lanPublic, privateLoom, fullLoom].map((l) => [l.id, l]))

const req = (loomId: string, uid: string): JoinRequest => ({ ...requests[0], loomId, uid })

const member = members[1]

const serving: RuntimeStatus['looms'][number] = {
  loomId: internetPublic.id, state: 'serving', load: 0.4, layers: null, isHead: false, error: null,
  usage: { day: '2026-10-31', requestsServed: 3, tokensServed: 1200, requestsMade: 1 },
}

let looms: LoomsState
const keep = (l: LoomsState) => {
  looms = l
}
function Capture() {
  keep(useLooms())
  return null
}

const tree = (uid = 'u-me', machineId: string | null = 'm-me') => (
  <LoomsProvider uid={uid} machineId={machineId}><Capture /></LoomsProvider>
)

const count = (calls: { cmd: string }[], cmd: string) => calls.filter((c) => c.cmd === cmd).length

beforeEach(() => {
  vi.mocked(subscribeMyLooms).mockImplementation((_uid, cb) => {
    feed.myLooms = cb
    return stop.myLooms
  })
  vi.mocked(subscribeMyPendingRequests).mockImplementation((_uid, cb) => {
    feed.myPending = cb
    return stop.myPending
  })
  vi.mocked(subscribeOwnerPendingRequests).mockImplementation((_uid, cb) => {
    feed.ownerPending = cb
    return stop.ownerPending
  })
  vi.mocked(subscribeConfigs).mockImplementation((_uid, _machineId, cb) => {
    feed.configs = cb
    return stop.configs
  })
  vi.mocked(getLoom).mockImplementation(async (id) => LOOMS[id] ?? null)
  mockCommands()
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
  history.replaceState(null, '', '#')
})

it('orders owned looms first', () => {
  render(tree())
  const retired: Loom = { ...lanPublic, id: 'LM-AAAA-BBBB', name: 'Archive', modelId: 'retired-model' }
  act(() => feed.myLooms([
    { loom: lanPublic, role: 'member', member }, { loom: privateLoom, role: 'owner', member }, { loom: retired, role: 'member', member },
    { loom: fullLoom, role: 'member', member }, { loom: internetPublic, role: 'owner', member },
  ]))
  expect(looms.mine.map((m) => m.loom.name)).toEqual([
    'Saturday Robotics Club', 'Translators’ Guild', 'Archive', 'Indie Game Writers', 'Kreuzberg Flatshare',
  ])
  expect(looms.mine.map((m) => m.role)).toEqual(['owner', 'owner', 'member', 'member', 'member'])
  expect(looms.mine[0].model).toEqual(models[0])
  expect(looms.mine.find((m) => m.loom.id === lanPublic.id)?.model).toEqual(models[1])
  expect(looms.mine.find((m) => m.loom.id === retired.id)?.model).toBeUndefined()
  expect(looms.roleIn(privateLoom.id)).toBe('owner')
  expect(looms.roleIn(lanPublic.id)).toBe('member')
  expect(looms.roleIn('LM-ZZZZ-ZZZZ')).toBeNull()
})

it('carries my member doc, and a stamp replaces it without a restart', () => {
  render(tree())
  act(() => feed.myLooms([{ loom: internetPublic, role: 'member', member }]))
  expect(looms.mine[0].member).toEqual(member)
  const stamped = { ...member, givenMemoryGB: 5.5, computePct: 80 }
  act(() => feed.myLooms([{ loom: internetPublic, role: 'member', member: stamped }]))
  expect(looms.mine[0].member).toEqual(stamped)
})

it('counts pending requests across owned looms', () => {
  render(tree())
  expect(subscribeOwnerPendingRequests).toHaveBeenCalledExactlyOnceWith('u-me', expect.any(Function))
  act(() => feed.myLooms([
    { loom: internetPublic, role: 'owner', member }, { loom: privateLoom, role: 'owner', member }, { loom: lanPublic, role: 'member', member },
  ]))
  act(() => feed.ownerPending([req(internetPublic.id, 'u-clara'), req(privateLoom.id, 'u-kenji'), req(internetPublic.id, 'u-ana')]))
  expect(looms.pendingTotal).toBe(3)
  expect(looms.requestsByLoom[internetPublic.id].map((r) => r.uid)).toEqual(['u-clara', 'u-ana'])
  expect(looms.requestsByLoom[privateLoom.id].map((r) => r.uid)).toEqual(['u-kenji'])
})

it('lists my pending requests with their looms, not looms I am in', async () => {
  render(tree())
  act(() => feed.myLooms([{ loom: internetPublic, role: 'member', member }]))
  act(() => feed.myPending([req(fullLoom.id, 'u-me'), req(internetPublic.id, 'u-me')]))
  await waitFor(() => expect(looms.pending).toHaveLength(1))
  await act(async () => {})
  expect(looms.pending).toEqual([{ loom: fullLoom, request: req(fullLoom.id, 'u-me') }])
  expect(getLoom).toHaveBeenCalledWith(fullLoom.id)
})

it('leaves closed looms out of requestsByLoom, pendingTotal and pending', async () => {
  const closedOwned: Loom = { ...privateLoom, status: 'closed' }
  const closedLan: Loom = { ...lanPublic, status: 'closed' }
  vi.mocked(getLoom).mockImplementation(async (id) => ({ [closedLan.id]: closedLan, [fullLoom.id]: fullLoom })[id] ?? null)
  render(tree())
  act(() => feed.myLooms([
    { loom: internetPublic, role: 'owner', member }, { loom: closedOwned, role: 'owner', member }, { loom: lanPublic, role: 'member', member },
  ]))
  // The last two are on looms I no longer own: handed over (still a member), and left.
  act(() => feed.ownerPending([
    req(internetPublic.id, 'u-clara'), req(closedOwned.id, 'u-kenji'), req(lanPublic.id, 'u-ben'), req(fullLoom.id, 'u-ana'),
  ]))
  expect(Object.keys(looms.requestsByLoom)).toEqual([internetPublic.id])
  expect(looms.pendingTotal).toBe(1)

  // Closed, deleted, open.
  act(() => feed.myPending([req(closedLan.id, 'u-me'), req('LM-DDDD-0000', 'u-me'), req(fullLoom.id, 'u-me')]))
  await waitFor(() => expect(looms.pending).toHaveLength(1))
  await act(async () => {})
  expect(looms.pending.map((p) => p.loom.id)).toEqual([fullLoom.id])
})

it('configsReady turns true only after the first configs snapshot', () => {
  const config: ModelConfig = { memoryGB: 9, gpuCapPct: 80, runWhen: 'always', paused: false, updatedAt: at }
  const { rerender } = render(tree('u-me', null))
  act(() => feed.myLooms([{ loom: internetPublic, role: 'member', member }]))
  expect(looms.configsReady).toBe(false)
  expect(subscribeConfigs).not.toHaveBeenCalled()
  expect(looms.mine[0].config).toBeNull()

  rerender(tree('u-me', 'm-1'))
  expect(subscribeConfigs).toHaveBeenLastCalledWith('u-me', 'm-1', expect.any(Function))
  expect(looms.configsReady).toBe(false)
  act(() => feed.configs({ [internetPublic.id]: config }))
  expect(looms.configsReady).toBe(true)
  expect(looms.mine[0].config).toEqual(config)

  rerender(tree('u-me', 'm-2'))
  expect(stop.configs).toHaveBeenCalledOnce()
  expect(subscribeConfigs).toHaveBeenLastCalledWith('u-me', 'm-2', expect.any(Function))
  expect(looms.configsReady).toBe(false)
  expect(looms.mine[0].config).toBeNull()
  act(() => feed.configs({}))
  expect(looms.configsReady).toBe(true)
  expect(looms.mine[0].config).toBeNull()
})

it('applies runtime://status events', async () => {
  render(tree())
  act(() => feed.myLooms([{ loom: internetPublic, role: 'owner', member }, { loom: lanPublic, role: 'member', member }]))
  await waitFor(() => expect(looms.runtimeStatus).toEqual({ looms: [], nodeAddr: null }))
  expect(looms.mine.map((m) => m.runtime)).toEqual([null, null])

  await act(() => emitMockEvent('runtime://status', { looms: [serving], nodeAddr: null }))
  expect(looms.mine.find((m) => m.loom.id === internetPublic.id)?.runtime).toEqual(serving)
  expect(looms.mine.find((m) => m.loom.id === lanPublic.id)?.runtime).toBeNull()
})

it('exposes the latest runtimeStatus', async () => {
  render(tree())
  await waitFor(() => expect(looms.runtimeStatus).toEqual({ looms: [], nodeAddr: null }))
  const status: RuntimeStatus = { looms: [serving], nodeAddr: null }
  await act(() => emitMockEvent('runtime://status', status))
  expect(looms.runtimeStatus).toEqual(status)
  const later: RuntimeStatus = { looms: [], nodeAddr: 'iroh-node-addr' }
  await act(() => emitMockEvent('runtime://status', later))
  expect(looms.runtimeStatus).toEqual(later)
})

it('is not ready before the first membership snapshot', () => {
  const { unmount } = render(tree())
  expect(looms.ready).toBe(false)
  act(() => feed.myPending([]))
  expect(looms.ready).toBe(false)
  act(() => feed.myLooms([]))
  expect(looms.ready).toBe(true)
  unmount()

  // Nor before the first snapshot of my requests.
  render(tree())
  act(() => feed.myLooms([]))
  expect(looms.ready).toBe(false)
  act(() => feed.myPending([]))
  expect(looms.ready).toBe(true)
})

it('tracks download progress and reloads disk usage when a model completes', async () => {
  let disk: ModelFile[] = [{ modelId: 'qwen3-8b-q4km', bytes: 200, complete: false }]
  const { calls } = mockCommands({ model_disk_usage: () => disk })
  render(tree())
  await waitFor(() => expect(looms.diskUsage).toEqual(disk))
  expect(count(calls, 'model_disk_usage')).toBe(1)

  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 400, total: 1000 }))
  expect(looms.progress).toEqual({ 'qwen3-8b-q4km': { bytes: 400, total: 1000 } })
  expect(count(calls, 'model_disk_usage')).toBe(1)

  disk = [{ modelId: 'qwen3-8b-q4km', bytes: 1000, complete: true }]
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 1000, total: 1000 }))
  await waitFor(() => expect(looms.diskUsage).toEqual(disk))
  expect(count(calls, 'model_disk_usage')).toBe(2)

  // A repeat of the finished event reloads nothing.
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 1000, total: 1000 }))
  expect(count(calls, 'model_disk_usage')).toBe(2)
})

it('deleteModel deletes, reloads the model files and forgets the model’s progress', async () => {
  let disk: ModelFile[] = [{ modelId: 'qwen3-8b-q4km', bytes: 200, complete: false }]
  const { calls } = mockCommands({ model_disk_usage: () => disk, model_delete: () => { disk = [] } })
  render(tree())
  await waitFor(() => expect(looms.diskUsage).toEqual(disk))
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 200, total: 1000 }))
  await act(() => looms.deleteModel('qwen3-8b-q4km'))
  expect(calls.filter((c) => c.cmd === 'model_delete').map((c) => c.args)).toEqual([{ modelId: 'qwen3-8b-q4km' }])
  await waitFor(() => expect(looms.diskUsage).toEqual([]))
  expect(looms.progress).toEqual({})
})

it('a refused deleteModel rejects with the core’s error and still reloads', async () => {
  const { calls } = mockCommands({ model_delete: () => Promise.reject({ code: 'model/in-use', message: 'In use by a loom' }) })
  render(tree())
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(1))
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 200, total: 1000 }))
  await expect(looms.deleteModel('qwen3-8b-q4km')).rejects.toEqual({ code: 'model/in-use', message: 'In use by a loom' })
  expect(looms.progress).toEqual({ 'qwen3-8b-q4km': { bytes: 200, total: 1000 } })
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(2))
})

it('refreshDisk reads the model files again', async () => {
  const { calls } = mockCommands()
  render(tree())
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(1))
  const { refreshDisk, deleteModel } = looms
  act(() => looms.refreshDisk())
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(2))
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 1, total: 2 }))
  expect(looms.refreshDisk).toBe(refreshDisk)   // an unstable one loops: ModelFiles' effect → read → new value → effect
  expect(looms.deleteModel).toBe(deleteModel)
})

// `main.tsx` mounts under StrictMode; `tree()` alone doesn't, so nothing else here catches a guard its cleanup leaves false.
it('reads and listens under StrictMode', async () => {
  const disk: ModelFile[] = [{ modelId: 'qwen3-8b-q4km', bytes: 200, complete: false }]
  mockCommands({ model_disk_usage: () => disk })
  render(<StrictMode>{tree()}</StrictMode>)
  await waitFor(() => expect(looms.diskUsage).toEqual(disk))
  await waitFor(() => expect(looms.runtimeStatus).toEqual({ looms: [], nodeAddr: null }))
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 300, total: 1000 }))
  expect(looms.progress).toEqual({ 'qwen3-8b-q4km': { bytes: 300, total: 1000 } })
})

it('unsubscribes on unmount and on uid change', () => {
  const { rerender, unmount } = render(tree('u-me'))
  act(() => feed.myLooms([]))
  act(() => feed.myPending([]))
  expect(looms.ready).toBe(true)

  rerender(tree('u-other'))
  for (const s of Object.values(stop)) expect(s).toHaveBeenCalledOnce()
  expect(subscribeMyLooms).toHaveBeenLastCalledWith('u-other', expect.any(Function))
  expect(subscribeMyPendingRequests).toHaveBeenLastCalledWith('u-other', expect.any(Function))
  expect(subscribeOwnerPendingRequests).toHaveBeenLastCalledWith('u-other', expect.any(Function))
  expect(subscribeConfigs).toHaveBeenLastCalledWith('u-other', 'm-me', expect.any(Function))
  expect(looms.ready).toBe(false)

  unmount()
  for (const s of Object.values(stop)) expect(s).toHaveBeenCalledTimes(2)
})

it('renderView provides the fixture defaults, the overrides and the hash', async () => {
  let machine: MachineState | undefined
  let state: LoomsState | undefined
  const seen = (m: MachineState, l: LoomsState) => {
    machine = m
    state = l
  }
  const onClick = vi.fn()
  function Both() {
    seen(useMachine(), useLooms())
    return <button type="button" onClick={onClick}>Go</button>
  }
  const { user } = renderView(<Both />, {
    looms: { mine: [{ loom: internetPublic, role: 'owner', model: models[0], config: null, member: null, runtime: null }] },
    hash: '#my-looms',
  })
  expect(machine?.snapshot).toEqual(apple36)
  expect(machine?.identity?.machineId).toBe(apple36.machineId)
  expect(machine?.probeError).toBeNull()
  expect(state?.ready).toBe(true)
  expect(state?.configsReady).toBe(true)
  expect(state?.roleIn(internetPublic.id)).toBe('owner')
  expect(state?.roleIn(lanPublic.id)).toBeNull()
  expect(state?.pendingTotal).toBe(0)
  expect(location.hash).toBe('#my-looms')
  await user.click(screen.getByRole('button', { name: 'Go' }))
  expect(onClick).toHaveBeenCalledOnce()
})
