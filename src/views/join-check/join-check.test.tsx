import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { loomKey } from '../../checks/loomId'
import { artFor, artUrl, threadOf } from '../../components/art'
import { subscribeLoom } from '../../data/looms'
import { sendJoinRequest, subscribeMyRequest, withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom } from '../../data/types'
import type { LanBeacon, ProbeResult, SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe, sampleSpeed } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16, fullLoom, internetPublic, lanPublic, members, models, nvidia, privateLoom, requests, splitPublic } from '../common/fixtures'
import type { LoomsState } from '../common/LoomsContext'
import type { MachineState } from '../common/MachineContext'
import { renderView, stubMatchMedia } from '../common/test-utils'
import { JoinCheck } from './JoinCheck'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', async (importOriginal) => ({
  givenTotalGB: (await importOriginal<typeof import('../../data/looms')>()).givenTotalGB,
  subscribeLoom: vi.fn(),
}))
vi.mock('../../data/requests', async (importOriginal) => ({
  canRequestAgainAt: (await importOriginal<typeof import('../../data/requests')>()).canRequestAgainAt,
  subscribeMyRequest: vi.fn(), sendJoinRequest: vi.fn(), withdrawJoinRequest: vi.fn(),
}))

const UID = 'u-mira'
const INTERNET_ROWS = ['Holds whole model', 'Disk', 'CPU', 'GPU', 'RAM', 'Operating system', 'Download', 'Upload', 'Latency']
const SPLIT_ROWS = ['Disk', 'CPU', 'GPU', 'RAM', 'Operating system', 'Download', 'Upload', 'Latency']
const MEASURED_ROWS = ['CPU', 'GPU', 'RAM', 'Operating system', 'Download', 'Upload', 'Latency']
const BIG_COPIES: Loom = { ...internetPublic, modelId: 'qwen3-32b-q8' }   // 38 GB: apple36 can use 27
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB
const WRITERS: Loom = {   // Qwen3.8 27B, 22.2 GB of memory, 19 GB on disk, with 18 given and one seat left after you
  ...splitPublic, name: 'Neukölln Writers’ Room', modelId: 'qwen3.8-27b-q4km', cap: 3, memberCount: 1, ownerName: 'Hannah Keller', givenTotalTenths: 180,
}
const SUNDAY: Loom = { ...splitPublic, name: 'Sunday Coders', cap: 6, memberCount: 3, givenTotalTenths: 160 }   // gpt-oss 20B needs 13.6

/** Pushes a new value through the latest subscribeLoom / subscribeMyRequest callback. */
let pushRequest: (r: JoinRequest | null) => void = () => {}

const myRequest = (status: JoinRequest['status'], decidedAt: Timestamp | null = null): JoinRequest => ({
  ...requests[0], uid: UID, displayName: 'Mira Lindqvist', machine: apple36, status, decidedAt,
})

const probeOf = ({ speed: _speed, appVersion: _appVersion, ...probe }: typeof cpu16): ProbeResult => probe
const speedOf = (m: typeof cpu16): SpeedResult => ({ downMbps: m.speed!.downMbps, upMbps: m.speed!.upMbps, latencyMs: m.speed!.latencyMs })

function setup(o: {
  loom?: Loom | null; request?: JoinRequest | null; hash?: string; machine?: Partial<MachineState>; looms?: Partial<LoomsState>
} = {}) {
  const loom = o.loom === undefined ? internetPublic : o.loom
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    cb(loom)
    return () => {}
  })
  vi.mocked(subscribeMyRequest).mockImplementation((_loomId, _uid, cb) => {
    pushRequest = cb
    cb(o.request ?? null)
    return () => {}
  })
  return renderView(<JoinCheck />, { hash: o.hash ?? `#join-check/${loom?.id ?? internetPublic.id}`, machine: o.machine, looms: o.looms })
}

const rowOf = (label: string) => screen.getByRole('rowheader', { name: label }).closest('tr') as HTMLTableRowElement
const yours = (label: string) => rowOf(label).cells[1]
const result = (label: string) => rowOf(label).cells[2]
const shorts = () => document.querySelector('.shorts') as HTMLElement
/** The hero's dial for a row: its class list, the big value and the unit under it. */
function dial(label: string) {
  const li = within(screen.getByRole('list', { name: 'This machine at a glance' })).getByText(label)
  const face = li.querySelector('.dial') as HTMLElement
  return { className: face.className, value: face.querySelector('b')?.textContent, unit: face.querySelector('small')?.textContent }
}
const heading = (name: string) => screen.findByRole('heading', { level: 2, name })
/** Lets the mocked probe, speed test and IPC calls resolve, with the clock stopped. */
const flush = () => act(async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
})
/**
 * Moves the clock in 10 ms steps, each in its own `act`: React renders only when an `act` ends, so a row's timer set
 * by the render after the last one fired would never run inside one long advance.
 */
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 10) await act(() => vi.advanceTimersByTimeAsync(Math.min(10, left)))
}

let calls: { cmd: string; args: unknown }[]

beforeEach(() => {
  // shouldAdvanceTime: user-event's calls end on a setTimeout(0) that plain fake timers never run.
  vi.useFakeTimers({ shouldAdvanceTime: true })
  stubMatchMedia(true)
  vi.mocked(useSession).mockReturnValue({ user: { uid: UID } as User, displayName: 'Mira Lindqvist', identity: sampleIdentity })
  vi.mocked(sendJoinRequest).mockResolvedValue(undefined)
  vi.mocked(withdrawJoinRequest).mockResolvedValue(undefined)
  calls = mockCommands().calls
})
afterEach(() => {
  cleanup()
  clearMocks()
  vi.clearAllMocks()
  vi.useRealTimers()
  history.replaceState(null, '', '#')
})

it('animates rows Waiting → Testing… → result in order', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  stubMatchMedia(false)
  let speedDone: (s: SpeedResult) => void = () => {}
  setup({ machine: { runSpeedTest: vi.fn(() => new Promise<SpeedResult | null>((resolve) => { speedDone = resolve })) } })
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBeInTheDocument()
  await flush()
  expect(yours('CPU')).toHaveTextContent('Testing…')
  expect(yours('GPU')).toHaveTextContent('Waiting')
  expect(result('CPU')).toBeEmptyDOMElement()

  await advance(590)
  expect(yours('CPU')).toHaveTextContent('Testing…')
  await advance(10)
  expect(yours('CPU')).toHaveTextContent('12 cores')
  expect(yours('CPU')).toHaveTextContent('Apple M3 Pro')
  expect(result('CPU')).toHaveTextContent('Measured')
  expect(yours('GPU')).toHaveTextContent('Testing…')
  expect(yours('RAM')).toHaveTextContent('Waiting')

  await advance(700)
  expect(result('GPU')).toHaveTextContent('Measured')
  expect(yours('RAM')).toHaveTextContent('Testing…')
  await advance(450 + 350 + 300 + 300)
  expect(result('Disk')).toHaveTextContent('Fits')
  expect(yours('Download')).toHaveTextContent('Testing…')

  // Download waits for this run's speed test, however long its minimum time has passed.
  await advance(5000)
  expect(yours('Download')).toHaveTextContent('Testing…')
  expect(yours('Upload')).toHaveTextContent('Waiting')
  expect(screen.queryByRole('heading', { level: 2, name: /^You give/ })).toBeNull()
  await act(async () => speedDone(sampleSpeed))
  await flush()
  expect(yours('Download')).toHaveTextContent('480 Mbps')
  expect(yours('Upload')).toHaveTextContent('Testing…')
  await advance(1100)
  expect(yours('Latency')).toHaveTextContent('Testing…')
  expect(screen.queryByRole('heading', { level: 2, name: /^You give/ })).toBeNull()
  await advance(500)
  expect(result('Latency')).toHaveTextContent('Measured')
  expect(screen.getByRole('heading', { level: 2, name: 'You give 7.3 GB and 80% of the GPU' })).toBeInTheDocument()
})

it('shows every result at once under reduced motion', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  setup()
  await flush()
  for (const label of MEASURED_ROWS) expect(result(label)).toHaveTextContent('Measured')
  for (const label of ['Holds whole model', 'Disk']) expect(result(label)).toHaveTextContent('Fits')
  expect(screen.queryByText('Testing…')).toBeNull()
  expect(screen.getByRole('heading', { level: 2, name: 'You give 7.3 GB and 80% of the GPU' })).toBeInTheDocument()
})

it('internet: all pass → Request to join sends the snapshot and checks once on a double click', async () => {
  let sent: () => void = () => {}
  vi.mocked(sendJoinRequest).mockImplementation(() => new Promise<void>((resolve) => { sent = resolve }))
  const { user } = setup()
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getByText(/^Downloads about 5 GB once approved\./)).toBeInTheDocument()
  expect(screen.getByText('Mira’s MacBook Pro', { selector: '#check-who' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the download' })).toHaveAccessibleDescription(
    `A full copy of ${models[0].name}. Every member downloads the whole model.`,
  )

  const button = screen.getByRole('button', { name: 'Request to join' })
  await user.dblClick(button)
  expect(sendJoinRequest).toHaveBeenCalledTimes(1)
  expect(button).toBeDisabled()
  const [loomId, uid, r] = vi.mocked(sendJoinRequest).mock.calls[0]
  expect([loomId, uid]).toEqual([internetPublic.id, UID])
  expect(r.displayName).toBe('Mira Lindqvist')
  expect(r.nodeId).toBe(sampleIdentity.nodeId)
  expect(r.machine).toEqual({ ...sampleProbe, speed: { ...sampleSpeed, at: expect.any(Timestamp) }, appVersion: '0.1.0' })
  expect(Object.keys(r.checks).sort()).toEqual(['disk', 'whole-model'])
  expect(Object.values(r.checks).every((c) => c?.pass)).toBe(true)
  expect(r.offer).toEqual({ memoryGB: 7.3, computePct: 80 })

  await act(async () => {
    pushRequest(myRequest('pending'))
    sent()
  })
  expect(await heading('Request sent')).toHaveFocus()
  expect(announce).toHaveBeenCalledWith('Request sent')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('a model already here: no download promised, Disk passes', async () => {
  mockCommands({ model_disk_usage: () => [HERE] })
  setup({ machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 0.1 })) }, looms: { diskUsage: [HERE] } })
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getByText('Sofia Marchetti sees what you offer.')).toBeInTheDocument()
  expect(screen.queryByText(/Downloads about/)).toBeNull()
  expect(screen.getByText('Already here')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the download' })).toHaveAccessibleDescription(
    'Qwen3 8B is already on this machine, so joining doesn’t download it again.',
  )
  expect(yours('Disk')).toHaveTextContent('Needs 5 GB')
  expect(result('Disk')).toHaveTextContent('Fits')
})

it('a partial download is not Already here', async () => {
  const PART = { ...HERE, bytes: 2e9, complete: false }
  mockCommands({ model_disk_usage: () => [PART] })
  setup({ looms: { diskUsage: [PART] } })
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.queryByText('Already here')).toBeNull()
  expect(screen.getByText(/^Downloads about 5 GB once approved\./)).toBeInTheDocument()
  expect(yours('Disk')).toHaveTextContent('Needs 5 GB')
  expect(result('Disk')).toHaveTextContent('Fits')
})

it('a failed request shows Try again and keeps Request to join', async () => {
  vi.mocked(sendJoinRequest).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { user } = setup()
  await user.click(await screen.findByRole('button', { name: 'Request to join' }))
  expect(await screen.findByText('Couldn’t send the request. Try again.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Request to join' })).toBeEnabled()
  expect(announce).not.toHaveBeenCalled()
})

it('Request to join stays disabled until this machine has an identity', async () => {
  setup({ machine: { identity: null } })
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(screen.getByRole('button', { name: 'Request to join' })).toBeDisabled()
})

it('lan: no machine online → fails with the spec copy and lists Same network in shortfalls', async () => {
  setup({ loom: lanPublic })
  expect(await heading('This loom isn’t on your network')).toBeInTheDocument()
  const gap = 'No machine from this loom is online on this network.'
  expect(result('Same network')).toHaveTextContent(gap)
  const shortfalls = within(shorts())
  expect(shortfalls.getByText('Same network')).toBeInTheDocument()
  expect(shortfalls.getByText(gap)).toBeInTheDocument()
  expect(calls).toContainEqual({ cmd: 'lan_scan', args: { timeoutMs: 3000 } })
})

it('lan: beacon on another network does not count', async () => {
  const key = await loomKey(lanPublic.id)
  const beacon: LanBeacon = { loomKey: key, loomId: lanPublic.id, name: lanPublic.name, modelId: lanPublic.modelId, machineId: 'm-other', networkId: 'ffffffffffffffff' }
  calls = mockCommands({ lan_scan: () => [beacon] }).calls
  setup({ loom: lanPublic })
  expect(await heading('This loom isn’t on your network')).toBeInTheDocument()
  expect(result('Same network')).toHaveTextContent('No machine from this loom is online on this network.')

  cleanup()
  mockCommands({ lan_scan: () => [{ ...beacon, networkId: sampleProbe.networkId }] })
  setup({ loom: lanPublic })
  expect(await heading('You give 27 GB and 80% of the GPU')).toBeInTheDocument()
  expect(yours('Same network')).toHaveTextContent('Home-5G')
})

it('lan: a failed scan reads Couldn’t test', async () => {
  mockCommands({ lan_scan: () => { throw { code: 'error', message: 'no multicast' } } })
  setup({ loom: lanPublic })
  expect(await heading('Couldn’t finish the checks')).toBeInTheDocument()
  expect(yours('Same network')).toHaveTextContent('Couldn’t test')
})

it('lan has no speed rows and no speed test call', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  setup({ loom: lanPublic, machine: { runSpeedTest } })
  await heading('This loom isn’t on your network')
  for (const label of ['Download', 'Upload', 'Latency']) expect(screen.queryByRole('rowheader', { name: label })).toBeNull()
  expect(screen.queryByRole('columnheader', { name: 'Internet speed, for the owner to see' })).toBeNull()
  expect(screen.getByRole('columnheader', { name: 'Has to fit' })).toBeInTheDocument()
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(calls.some((c) => c.cmd === 'speed_test')).toBe(false)
  expect(screen.getByText(`about ${models[1].sizeGB} GB`)).toBeInTheDocument()   // the whole model on lan too
})

it('split internet: no Holds whole model row, the speed test runs, no LAN scan', async () => {
  const runSpeedTest = vi.fn(async () => speedOf(nvidia))
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => probeOf(nvidia)), runSpeedTest } })
  expect(await heading('You give 13.6 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual(SPLIT_ROWS)
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  expect(calls.some((c) => c.cmd === 'lan_scan')).toBe(false)
  expect(screen.getByText('Tower', { selector: '#check-who' })).toBeInTheDocument()
  expect(yours('Disk')).toHaveTextContent('Needs 24.2 GB: the model and its layer cache')   // at the 13.6 GB suggested
})

it('the join header tags a split loom Internet · Split', async () => {
  setup({ loom: splitPublic })
  expect(screen.getByText('Internet · Split').closest('.hero__main .row')).not.toBeNull()
  expect(screen.queryByText('Internet')).not.toBeInTheDocument()
  await flush()
})

it('JoinFailed shape: "A full copy won’t fit here", "Holds whole model", "11 GB short", "Looms this machine can join" links to #discover?need=1', async () => {
  setup({ loom: BIG_COPIES })
  expect(await heading('A full copy won’t fit here')).toBeInTheDocument()
  expect(shorts()).toHaveTextContent('Holds whole model 11 GB short')
  expect(within(shorts()).getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByText('This loom keeps the whole model on each machine. In a Split loom you could give what you have.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Looms this machine can join' })).toHaveAttribute('href', '#discover?need=1')
  expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
  expect(rowOf('Holds whole model')).toHaveClass('is-fail')
  expect(yours('Holds whole model')).toHaveTextContent('What the GPU can use. A copy takes 38 GB.')
  expect(result('Holds whole model')).toHaveTextContent('11 GB short')
  expect(dial('Whole model')).toMatchObject({ className: 'dial dial--fail', value: '27', unit: 'GB' })
  expect(result('Disk')).toHaveTextContent('Fits')
  expect(dial('Disk')).toMatchObject({ className: 'dial dial--pass', value: '412', unit: 'GB free' })
})

it('a copy that won’t fit on a short disk names both, under the copy’s heading', async () => {
  setup({ loom: BIG_COPIES, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 4.8 })) } })
  expect(await heading('A full copy won’t fit here')).toBeInTheDocument()
  expect(within(shorts()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Holds whole model 11 GB short', 'Disk 30 GB short'])
})

it('disk at the floor: "Not enough disk here", "Disk 12 GB short"', async () => {
  // gpt-oss 20B is 12.1 GB, and split internet holds 1 GB of layer cache at the floor: 13.1 GB against 1.1.
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 1.1 })) } })
  expect(await heading('Not enough disk here')).toBeInTheDocument()
  expect(shorts()).toHaveTextContent('Disk 12 GB short')
  expect(result('Disk')).toHaveTextContent('12 GB short')
  expect(screen.getByRole('link', { name: 'Looms this machine can join' })).toHaveAttribute('href', '#discover?need=1')
  expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('a disk that only just holds the model and 1 GB of cache doesn’t block', async () => {
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 13.1 })) } })
  expect(await heading('You give 1 GB and 80% of the GPU')).toBeInTheDocument()
  expect(result('Disk')).toHaveTextContent('Fits')
})

it('wrong network: "This loom isn’t on your network"', async () => {
  setup({ loom: lanPublic })
  expect(await heading('This loom isn’t on your network')).toBeInTheDocument()
  expect(dial('Network')).toMatchObject({ className: 'dial dial--fail', value: 'No', unit: 'not here' })
  expect(screen.getByRole('link', { name: 'Looms this machine can join' })).toHaveAttribute('href', '#discover?need=1')
  expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('limit under 1 GB blocks: "This machine can’t give 1 GB"', async () => {
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, usableModelMemoryGB: 0.9 })) } })
  expect(await heading('This machine can’t give 1 GB')).toBeInTheDocument()
  expect(screen.getByText('Looms can use 0.9 GB here, and every member gives at least 1 GB.')).toBeInTheDocument()
  expect(shorts()).toBeNull()
  expect(screen.getByRole('link', { name: 'Looms this machine can join' })).toHaveAttribute('href', '#discover?need=1')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it.each([
  ['just over the floor', 1.04],
  ['between two half-GB stops', 1.3],
])('a limit %s still reaches choosing', async (_case, usableModelMemoryGB) => {
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, usableModelMemoryGB })) } })
  expect(await heading('You give 1 GB and 80% of the GPU')).toBeInTheDocument()
})

it('a short disk on a machine under the limit reads the limit, and still lists the disk', async () => {
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, usableModelMemoryGB: 0.5, freeDiskGB: 1.1 })) } })
  expect(await heading('This machine can’t give 1 GB')).toBeInTheDocument()
  expect(shorts()).toHaveTextContent('Disk 12 GB short')
})

it('no minimum column', async () => {
  setup()
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
    'What', 'Your machine', 'Result', 'Has to fit', 'Hardware, for the owner to see', 'Internet speed, for the owner to see',
  ])
  for (const label of INTERNET_ROWS) expect(rowOf(label).cells).toHaveLength(3)
  expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual(INTERNET_ROWS)
})

it('failed speed test reads "Couldn’t test" and still reaches choosing', async () => {
  const reprobe = vi.fn(async () => sampleProbe)
  const runSpeedTest = vi.fn<() => Promise<SpeedResult | null>>().mockResolvedValueOnce(null).mockResolvedValue(sampleSpeed)
  const { user } = setup({ machine: { reprobe, runSpeedTest } })
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  for (const label of ['Download', 'Upload', 'Latency']) {
    expect(yours(label)).toHaveTextContent('Couldn’t test')
    expect(result(label)).toBeEmptyDOMElement()
    expect(dial(label)).toMatchObject({ className: 'dial', value: '–', unit: 'Couldn’t test' })
  }
  expect(screen.queryByRole('heading', { level: 2, name: 'Couldn’t finish the checks' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Request to join' }))
  expect(vi.mocked(sendJoinRequest).mock.calls[0][2].machine.speed).toBeNull()
  expect(Object.keys(vi.mocked(sendJoinRequest).mock.calls[0][2].checks).sort()).toEqual(['disk', 'whole-model'])
  await act(async () => pushRequest(null))

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(yours('Download')).toHaveTextContent('480 Mbps')
  expect(reprobe).toHaveBeenCalledTimes(2)
  expect(runSpeedTest).toHaveBeenCalledTimes(2)
})

it('scan failed reads today’s "Couldn’t finish the checks" with Run again', async () => {
  const key = await loomKey(lanPublic.id)
  let scans = 0
  const beacon: LanBeacon = { loomKey: key, loomId: lanPublic.id, name: lanPublic.name, modelId: lanPublic.modelId, machineId: 'm-other', networkId: sampleProbe.networkId! }
  mockCommands({
    lan_scan: () => {
      if (++scans === 1) throw { code: 'error', message: 'no multicast' }
      return [beacon]
    },
  })
  const { user } = setup({ loom: lanPublic })
  expect(await heading('Couldn’t finish the checks')).toBeInTheDocument()
  expect(yours('Same network')).toHaveTextContent('Couldn’t test')
  expect(result('Same network')).toBeEmptyDOMElement()
  expect(dial('Network')).toMatchObject({ className: 'dial', value: '–', unit: 'Couldn’t test' })
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('You give 27 GB and 80% of the GPU')).toBeInTheDocument()
  expect(dial('Network')).toMatchObject({ className: 'dial dial--pass', value: 'OK', unit: 'same' })
})

it('dials follow the rows’ phases', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  stubMatchMedia(false)
  let speedDone: (s: SpeedResult) => void = () => {}
  setup({ machine: { runSpeedTest: vi.fn(() => new Promise<SpeedResult | null>((resolve) => { speedDone = resolve })) } })
  await flush()
  expect(dial('CPU')).toMatchObject({ className: 'dial dial--test', value: '12', unit: 'cores' })
  expect(dial('GPU')).toMatchObject({ className: 'dial dial--wait', value: '–', unit: 'waiting' })
  expect(dial('Latency')).toMatchObject({ className: 'dial dial--wait', value: '–', unit: 'waiting' })

  await advance(600)
  expect(dial('CPU')).toMatchObject({ className: 'dial', value: '12', unit: 'cores' })
  expect(dial('GPU')).toMatchObject({ className: 'dial dial--test', value: '27', unit: 'GB VRAM' })
  await advance(700)
  expect(dial('GPU').className).toBe('dial')
  expect(dial('RAM')).toMatchObject({ className: 'dial dial--test', value: '36', unit: 'GB' })
  await advance(450 + 350 + 300 + 300)
  expect(dial('Whole model')).toMatchObject({ className: 'dial dial--pass', value: '27', unit: 'GB' })
  expect(dial('System')).toMatchObject({ className: 'dial', value: '15.4', unit: 'macOS' })
  expect(dial('Disk')).toMatchObject({ className: 'dial dial--pass', value: '412', unit: 'GB free' })

  // Nothing to show until this run's own test answers, whatever an older one measured.
  expect(dial('Download')).toMatchObject({ className: 'dial dial--test', value: '–', unit: 'testing' })
  await advance(1300)
  expect(dial('Download')).toMatchObject({ className: 'dial dial--test', value: '–', unit: 'testing' })
  await act(async () => speedDone(sampleSpeed))
  await flush()
  expect(dial('Download')).toMatchObject({ className: 'dial', value: '480', unit: 'Mbps' })
  expect(dial('Upload')).toMatchObject({ className: 'dial dial--test', value: '–', unit: 'testing' })
})

it.each([
  ['macOS 26.6.2 Tahoe', '26.6', 'macOS'],
  ['Windows 11', '11', 'Windows'],
  ['Ubuntu 24.04', '24.04', 'Ubuntu'],
  ['Linux', 'Linux', undefined],
  ['Arch Linux', 'Arch', 'Linux'],
])('the System dial reads %s', async (osVersion, value, unit) => {
  setup({ machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, osVersion })) } })
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(dial('System')).toMatchObject({ className: 'dial', value, unit })
  expect(yours('Operating system')).toHaveTextContent(osVersion)
})

it('a big number on a dial drops its decimals, the table keeps them', async () => {
  setup({ machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 1834.2 })) } })
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(dial('Disk')).toMatchObject({ value: '1834', unit: 'GB free' })
  expect(yours('Disk')).toHaveTextContent('1834.2 GB free')
})

it('a machine with no GPU reads None on the dial', async () => {
  setup({ machine: { reprobe: vi.fn(async () => probeOf(cpu16)), runSpeedTest: vi.fn(async () => speedOf(cpu16)) } })
  await heading('You give 7.3 GB and 80% of the CPU')
  expect(dial('GPU')).toMatchObject({ className: 'dial', value: 'None', unit: undefined })
})

it('"You choose the memory and GPU once the test is done." while testing', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  stubMatchMedia(false)
  setup()
  await flush()
  const line = 'You choose the memory and GPU once the test is done.'
  expect(screen.getByText(line)).toBeInTheDocument()
  expect(screen.getByText('Reading this machine…')).toBeInTheDocument()
  expect(screen.getByRole('heading', { level: 2, name: 'What you give' })).toBeInTheDocument()
  await advance(6000)
  expect(screen.queryByText(line)).toBeNull()
  expect(screen.getByRole('heading', { level: 2, name: 'You give 7.3 GB and 80% of the GPU' })).toBeInTheDocument()
})

it('a run that finds nothing to read leaves the test line', async () => {
  const reprobe = vi.fn<() => Promise<ProbeResult | null>>().mockResolvedValue(null)
  setup({ machine: { reprobe, probe: null } })
  await heading('Couldn’t read this machine.')
  expect(screen.queryByText('You choose the memory and GPU once the test is done.')).toBeNull()
})

it('the page follows the model: its art and thread, at the smaller title', async () => {
  setup({ loom: BIG_COPIES })
  await heading('A full copy won’t fit here')
  expect(document.querySelector('.hero__art')).toHaveAttribute('src', artUrl(artFor('qwen3-32b-q8')))
  expect(document.querySelector('.hero')).toHaveClass(`t${threadOf('qwen3-32b-q8')}`)
  expect(screen.getByRole('heading', { level: 1, name: BIG_COPIES.name })).toHaveClass('display--m')
})

it('the download hint says a split member holds only what they give', async () => {
  setup({ loom: splitPublic })
  await heading('You give 13.6 GB and 80% of the GPU')
  expect(screen.getByRole('button', { name: 'About the download' })).toHaveAccessibleDescription(
    'The whole gpt-oss 20B file. Your machine holds the part you give.',
  )
})

it('View of a pending request runs no speed test', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  const reprobe = vi.fn(async () => sampleProbe)
  setup({ request: myRequest('pending'), machine: { runSpeedTest, reprobe } })
  expect(await heading('Request sent')).toBeInTheDocument()
  await flush()
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(reprobe).not.toHaveBeenCalled()
  expect(calls.some((c) => c.cmd === 'lan_scan' || c.cmd === 'model_disk_usage')).toBe(false)
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByRole('list', { name: 'This machine at a glance' })).toBeNull()
})

it('a member runs no test either', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  setup({ machine: { runSpeedTest }, looms: { mine: [{ loom: internetPublic, role: 'member', model: models[0], config: null, member: null, runtime: null }] } })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  await flush()
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(screen.queryByRole('table')).toBeNull()

  cleanup()
  setup({ request: myRequest('approved'), machine: { runSpeedTest } })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  await flush()
  expect(runSpeedTest).not.toHaveBeenCalled()
})

it('a request sent mid-view stops the run, and withdrawing starts a fresh one', async () => {
  vi.mocked(withdrawJoinRequest).mockImplementation(async () => pushRequest(myRequest('withdrawn')))
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  const { user } = setup({ machine: { runSpeedTest } })
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  await act(async () => pushRequest(myRequest('pending')))
  expect(await heading('Request sent')).toBeInTheDocument()
  expect(screen.queryByRole('table')).toBeNull()
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: 'Withdraw' }))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(runSpeedTest).toHaveBeenCalledTimes(2)
})

it('without a probe now or before, the result reads Couldn’t read this machine.', async () => {
  const reprobe = vi.fn<() => Promise<ProbeResult | null>>().mockResolvedValueOnce(null).mockResolvedValue(sampleProbe)
  const { user } = setup({ machine: { reprobe, probe: null } })
  expect(await heading('Couldn’t read this machine.')).toBeInTheDocument()
  expect(screen.queryByText('Testing…')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
})

it('pending request shows Request sent and Withdraw calls withdrawJoinRequest', async () => {
  vi.mocked(withdrawJoinRequest).mockImplementation(async () => pushRequest(myRequest('withdrawn')))
  const { user } = setup({ request: myRequest('pending') })
  expect(await heading('Request sent')).toBeInTheDocument()
  expect(screen.getByText('Sofia Marchetti approves requests')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Withdraw' }))
  expect(withdrawJoinRequest).toHaveBeenCalledWith(internetPublic.id, UID)
  expect(announce).toHaveBeenCalledWith('Request withdrawn')
  expect(await screen.findByRole('button', { name: 'Request to join' })).toHaveFocus()
})

it('declined 2 h ago shows the re-request time and no Request button', async () => {
  vi.setSystemTime(new Date(2026, 9, 31, 9, 0))
  setup({ request: myRequest('declined', Timestamp.fromDate(new Date(2026, 9, 31, 7, 0))) })
  expect(await heading('Request declined')).toBeInTheDocument()
  expect(screen.getByText('You can ask again 1 Nov, 07:00.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('declined 25 h ago: the person chooses again, and the request carries an offer', async () => {
  vi.setSystemTime(new Date(2026, 9, 31, 9, 0))
  const { user } = setup({ request: myRequest('declined', Timestamp.fromDate(new Date(2026, 9, 30, 8, 0))) })
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 2, name: 'Request declined' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Request to join' }))
  expect(sendJoinRequest).toHaveBeenCalledTimes(1)
  expect(vi.mocked(sendJoinRequest).mock.calls[0][2].offer).toEqual({ memoryGB: 7.3, computePct: 80 })
})

it('declined 23 h 59 m ago: turns to choosing when the timer fires', async () => {
  // Plain fake timers: the boundary is exact only if the clock moves by hand.
  vi.useRealTimers()
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 9, 31, 9, 0))
  setup({ request: myRequest('declined', Timestamp.fromDate(new Date(2026, 9, 30, 9, 1))) })
  await flush()
  expect(screen.getByRole('heading', { level: 2, name: 'Request declined' })).toBeInTheDocument()

  await act(() => vi.advanceTimersByTimeAsync(59_990))
  expect(screen.getByRole('heading', { level: 2, name: 'Request declined' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()

  await advance(10)
  await flush()
  expect(screen.getByRole('heading', { level: 2, name: 'You give 7.3 GB and 80% of the GPU' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Request to join' })).toBeInTheDocument()
})

it('full loom → Passed, but the loom is full', async () => {
  setup({ loom: fullLoom })
  expect(await heading('Passed, but the loom is full')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Other looms' })).toHaveAttribute('href', '#discover?need=1')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('member → You’re in this loom', async () => {
  setup({ looms: { mine: [{ loom: internetPublic, role: 'member', model: models[0], config: null, member: null, runtime: null }] } })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open loom' })).toHaveAttribute('href', `#loom/${internetPublic.id}`)

  // An approved request counts too: the membership snapshot may land a moment later.
  cleanup()
  setup({ request: myRequest('approved') })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('shows no result and runs no test until my looms and my request have loaded', async () => {
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    cb(internetPublic)
    return () => {}
  })
  vi.mocked(subscribeMyRequest).mockImplementation((_loomId, _uid, cb) => {
    pushRequest = cb
    return () => {}
  })
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  renderView(<JoinCheck />, { hash: `#join-check/${internetPublic.id}`, machine: { runSpeedTest } })
  await act(() => vi.advanceTimersByTimeAsync(50))
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
  await act(async () => pushRequest(myRequest('pending')))
  expect(await heading('Request sent')).toBeInTheDocument()
  expect(runSpeedTest).not.toHaveBeenCalled()

  await act(async () => pushRequest(null))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
})

it('keeps the h1 mounted and focused while the loom loads, because the shell focuses it only once per route', async () => {
  let pushLoom: (l: Loom | null) => void = () => {}
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    pushLoom = cb
    return () => {}
  })
  vi.mocked(subscribeMyRequest).mockImplementation((_loomId, _uid, cb) => {
    cb(null)
    return () => {}
  })
  renderView(<JoinCheck />, { hash: `#join-check/${internetPublic.id}` })
  const h1 = screen.getByRole('heading', { level: 1, name: internetPublic.id })
  h1.focus()
  await act(async () => pushLoom(internetPublic))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBe(h1)
  expect(h1).toHaveFocus()
})

it('runs no test until my looms have loaded', async () => {
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  setup({ machine: { runSpeedTest }, looms: { ready: false } })
  await flush()
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
})

it('missing and closed looms', async () => {
  setup({ loom: null, hash: `#join-check/${internetPublic.id}` })
  expect(await heading('No loom with that ID.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '#discover')
  expect(screen.queryByRole('table')).toBeNull()

  cleanup()
  setup({ loom: { ...internetPublic, status: 'closed' } })
  expect(await heading('This loom is closed.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '#discover')
  expect(screen.queryByRole('table')).toBeNull()

  cleanup()
  vi.mocked(subscribeLoom).mockClear()
  setup({ hash: '#join-check/not-an-id' })
  expect(await heading('No loom with that ID.')).toBeInTheDocument()
  expect(subscribeLoom).not.toHaveBeenCalled()
})

const memorySlider = () => screen.getByRole('slider', { name: 'Memory to give' })
const computeSlider = (name: 'GPU' | 'CPU' = 'GPU') => screen.getByRole('slider', { name: new RegExp(`^${name} to give`) })
/** The memory slider's stops run 1, 1.5, 2, … so a stop's index is `(gb - 1) * 2`. */
const give = (gb: number) => fireEvent.change(memorySlider(), { target: { value: String((gb - 1) * 2) } })
const requestButton = () => screen.getByRole('button', { name: 'Request to join' })
const caps = () => [...document.querySelectorAll('.segs__cap')].map((c) => c.textContent)
const offered = (memoryGB: number, computePct: number) => ({ ...myRequest('pending'), offer: { memoryGB, computePct } })
/** A machine with this much memory given to a running loom. */
const givingElsewhere = (gb: number): Partial<LoomsState> => ({
  mine: [{ loom: privateLoom, role: 'member', model: models[0], config: null, member: { ...members[1], givenMemoryGB: gb, computePct: 80 }, runtime: null }],
})
const reprobing = (over: Partial<ProbeResult>) => ({ reprobe: vi.fn(async () => ({ ...sampleProbe, ...over })) })

it('offer written: sendJoinRequest gets { memoryGB: 3.5, computePct: 80 }', async () => {
  const { user } = setup({ loom: WRITERS, looms: givingElsewhere(23.3) })
  await heading('You give 3.5 GB and 80% of the GPU')
  await user.click(requestButton())
  const [, , r] = vi.mocked(sendJoinRequest).mock.calls[0]
  expect(r.offer).toEqual({ memoryGB: 3.5, computePct: 80 })
  expect(Object.keys(r.checks)).toEqual(['disk'])
})

it('the request carries the amounts on the sliders, and the checks at them', async () => {
  const { user } = setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  give(5)
  fireEvent.change(computeSlider(), { target: { value: '60' } })
  expect(await heading('You give 5 GB and 60% of the GPU')).toBeInTheDocument()
  await user.click(requestButton())
  const [, , r] = vi.mocked(sendJoinRequest).mock.calls[0]
  expect(r.offer).toEqual({ memoryGB: 5, computePct: 60 })
  expect(r.checks.disk).toEqual({ value: '412 GB free', minimum: '24 GB', pass: true })
})

it('disk follows the slider', async () => {
  // gpt-oss 20B is 12.1 GB, so 17.1 GB free holds the file and 5 GB of cache.
  const { user } = setup({ loom: splitPublic, machine: reprobing({ freeDiskGB: 17.1 }) })
  expect(await heading('You give 5 GB and 80% of the GPU')).toBeInTheDocument()
  expect(requestButton()).toBeEnabled()
  expect(result('Disk')).toHaveTextContent('Fits')
  expect(screen.queryByText(/at this amount/)).toBeNull()

  give(8)
  expect(requestButton()).toBeDisabled()
  expect(screen.getByText('Disk is 3 GB short at this amount. Give 5 GB or less.')).toBeInTheDocument()
  expect(yours('Disk')).toHaveTextContent('Needs 20.1 GB: the model and its layer cache')
  expect(result('Disk')).toHaveTextContent('3 GB short')
  expect(dial('Disk').className).toBe('dial dial--fail')
  await user.click(requestButton())
  expect(sendJoinRequest).not.toHaveBeenCalled()

  give(5)
  expect(requestButton()).toBeEnabled()
  expect(screen.queryByText(/at this amount/)).toBeNull()
  expect(dial('Disk').className).toBe('dial dial--pass')
})

it('a file on disk leaves more room for the cache', async () => {
  const onDisk = { modelId: 'gpt-oss-20b-mxfp4', bytes: 12.1e9, complete: true }
  mockCommands({ model_disk_usage: () => [onDisk] })
  setup({ loom: splitPublic, machine: reprobing({ freeDiskGB: 5 }), looms: { diskUsage: [onDisk] } })
  expect(await heading('You give 5 GB and 80% of the GPU')).toBeInTheDocument()
  give(8)
  expect(screen.getByText('Disk is 3 GB short at this amount. Give 5 GB or less.')).toBeInTheDocument()
})

it('past the file’s own size the cache stops growing, so the disk doesn’t cap the suggestion', async () => {
  // 13.6 GB needs 12.1 + 12.1: a disk with exactly that holds every amount.
  setup({ loom: splitPublic, machine: reprobing({ freeDiskGB: 24.2 }) })
  expect(await heading('You give 13.6 GB and 80% of the GPU')).toBeInTheDocument()
  expect(requestButton()).toBeEnabled()
})

it('a disk limit between two stops suggests the stop under it', async () => {
  setup({ loom: splitPublic, machine: reprobing({ freeDiskGB: 17.4 }) })
  expect(await heading('You give 5 GB and 80% of the GPU')).toBeInTheDocument()
  give(5.5)
  expect(screen.getByText('Disk is 0.2 GB short at this amount. Give 5.3 GB or less.')).toBeInTheDocument()
})

it('a disk the file doesn’t fit on names no amount', async () => {
  // The run's own read found the file; the app's list of files hasn't caught up.
  mockCommands({ model_disk_usage: () => [HERE] })
  setup({ machine: reprobing({ freeDiskGB: 0.1 }) })
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getByText('Disk is 4.9 GB short at this amount.')).toBeInTheDocument()
  expect(requestButton()).toBeDisabled()
})

it('Withdraw leaves the focus on the heading when Request can’t take it', async () => {
  vi.mocked(withdrawJoinRequest).mockImplementation(async () => pushRequest(myRequest('withdrawn')))
  const { user } = setup({ request: offered(7.3, 70), machine: { identity: null } })
  await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
  expect(await heading('You give 7.3 GB and 80% of the GPU')).toHaveFocus()
})

it('over free warns, doesn’t block', async () => {
  const { user } = setup({ loom: WRITERS, looms: givingElsewhere(23.3) })
  await heading('You give 3.5 GB and 80% of the GPU')
  expect(screen.getByText('3.7 GB is free now. Other looms take 23.3 of 27 GB.')).toBeInTheDocument()
  give(4)
  expect(screen.getByText('Other looms take 23.3 of 27 GB. Past 3.7 GB this loom waits until you pause one.')).toHaveClass('hint--warn')
  expect(screen.getByText('Suggested: 3.5 GB, what’s free here')).toBeInTheDocument()
  expect(requestButton()).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Use' }))
  expect(await heading('You give 3.5 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Use' })).toBeNull()
})

it.each<[string, Loom, Partial<LoomsState>, Partial<ProbeResult>, number, string]>([
  ['free', WRITERS, givingElsewhere(23.3), {}, 2.5, 'Suggested: 3.5 GB, what’s free here'],
  ['gap', { ...WRITERS, cap: 6 }, {}, {}, 2.5, 'Suggested: 4.5 GB, what the loom still needs'],
  ['fair', { ...WRITERS, cap: 7, givenTotalTenths: 200 }, {}, {}, 2.5, 'Suggested: 3.5 GB, an equal share'],
  ['top', { ...WRITERS, modelId: 'qwen3-32b-q8', givenTotalTenths: 0 }, {}, { usableModelMemoryGB: 22 }, 2.5, 'Suggested: 22 GB, all this machine can give'],
  ['floor', WRITERS, givingElsewhere(26.5), {}, 2.5, 'Suggested: 1 GB, the least you can give'],
])('the suggestion says why: %s', async (_why, loom, looms, probe, amount, text) => {
  setup({ loom, looms, machine: reprobing(probe) })
  await screen.findByRole('heading', { level: 2, name: /^You give/ })
  give(amount)
  expect(screen.getByText(text)).toBeInTheDocument()
})

it('the loom with you: "Given so far 18 GB", You, "Still needed 1.7 GB"', async () => {
  setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  give(2.5)
  expect(screen.getByRole('heading', { level: 3, name: 'The loom with you' })).toBeInTheDocument()
  expect(screen.getByText('20.5 of 22.2 GB')).toBeInTheDocument()
  expect(caps()).toEqual(['Given so far18 GB', 'You2.5 GB', 'Still needed1.7 GB'])
  expect(screen.getByRole('img', { name: 'Given so far 18 GB, you 2.5 GB, still needed 1.7 GB' })).toBeInTheDocument()
  expect(screen.getByText('One seat left after you. The loom needs 1.7 GB more to start, and it can fill up and still be short.')).toBeInTheDocument()
})

it('no per-person segments', async () => {
  setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  const segs = document.querySelector('.segs') as HTMLElement
  expect(segs).not.toHaveTextContent(WRITERS.ownerName)
  expect(segs.getAttribute('aria-label')).not.toContain(WRITERS.ownerName)
  expect(segs.querySelectorAll('.segs__i')).toHaveLength(2)
})

it('"With you the loom has all it needs."', async () => {
  setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  expect(screen.getByText('With you the loom has all it needs.')).toBeInTheDocument()
  expect(caps()).toEqual(['Given so far18 GB', 'You7.5 GB'])
  expect(screen.getByRole('img', { name: 'Given so far 18 GB, you 7.5 GB' })).toBeInTheDocument()
})

it('loom already has enough: "Sunday Coders has 16 of 13.6 GB. You stand by and step in when a machine drops out."', async () => {
  setup({ loom: SUNDAY })
  await heading('You give 2.5 GB and 80% of the GPU')
  expect(screen.getByText('Sunday Coders has 16 of 13.6 GB. You stand by and step in when a machine drops out.')).toBeInTheDocument()
  expect(screen.queryByText('With you the loom has all it needs.')).toBeNull()
  expect(screen.getByText('18.5 of 13.6 GB')).toBeInTheDocument()
})

it('a first member shows no given segment', async () => {
  setup({ loom: splitPublic })
  await heading('You give 13.6 GB and 80% of the GPU')
  expect(caps()).toEqual(['You13.6 GB'])
})

it('copies: no slider and no total, the whole model is the offer', async () => {
  setup()
  await heading('You give 7.3 GB and 80% of the GPU')
  expect(screen.queryByRole('slider', { name: 'Memory to give' })).toBeNull()
  expect(screen.getByText('A full copy always takes 7.3 GB.')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 3, name: 'The loom with you' })).toBeNull()
  expect(document.querySelector('.segs')).toBeNull()
})

it('result heading "You give 2.5 GB and 80% of the GPU"', async () => {
  setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  give(2.5)
  expect(await heading('You give 2.5 GB and 80% of the GPU')).toBeInTheDocument()
  expect(screen.getByText('Downloads about 19 GB once approved. Hannah Keller sees what you offer.')).toBeInTheDocument()
})

it('no GPU: the slider and the heading say CPU', async () => {
  setup({ loom: SUNDAY, machine: { reprobe: vi.fn(async () => probeOf(cpu16)), runSpeedTest: vi.fn(async () => speedOf(cpu16)) } })
  await heading('You give 2.5 GB and 80% of the CPU')
  fireEvent.change(computeSlider('CPU'), { target: { value: '50' } })
  expect(await heading('You give 2.5 GB and 50% of the CPU')).toBeInTheDocument()
})

it('a pick survives Run again, cut to what this machine can give now', async () => {
  const reprobe = vi.fn<() => Promise<ProbeResult | null>>().mockResolvedValueOnce(sampleProbe).mockResolvedValue({ ...sampleProbe, usableModelMemoryGB: 4 })
  const { user } = setup({ loom: WRITERS, machine: { reprobe } })
  await heading('You give 7.5 GB and 80% of the GPU')
  give(5)
  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('You give 4 GB and 80% of the GPU')).toBeInTheDocument()
})

it('stays on testing until the run has a whole snapshot', async () => {
  setup({ machine: { snapshot: null } })
  await flush()
  expect(screen.getByText('Reading this machine…')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 2, name: /^You give/ })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('sent: "You offered", "7.3 GB, 70% of the GPU", Waiting for approval, Withdraw', async () => {
  setup({ request: offered(7.3, 70) })
  expect(await heading('Request sent')).toBeInTheDocument()
  expect(screen.getByText('You offered')).toBeInTheDocument()
  expect(screen.getByText('7.3 GB, 70% of the GPU')).toBeInTheDocument()
  expect(screen.getByText('A full copy of Qwen3 8B. Sofia Marchetti sees this with your request.')).toBeInTheDocument()
  expect(screen.getByText('Waiting for approval')).toHaveClass('pill', 'pill--sent')
  expect(screen.getByRole('button', { name: 'Withdraw' })).toHaveClass('btn', 'btn--line', 'btn--s')
  expect(screen.getByText('To change it, withdraw and ask again. It can’t change once you’re in.')).toBeInTheDocument()
  expect(screen.queryByText('Sofia Marchetti approves requests')).toBeNull()
})

it('sent on a split: no full copy, and a machine with no GPU offers its CPU', async () => {
  setup({ loom: splitPublic, request: { ...offered(5, 60), machine: cpu16 } })
  await heading('Request sent')
  expect(screen.getByText('5 GB, 60% of the CPU')).toBeInTheDocument()
  expect(screen.getByText('Sofia Marchetti sees this with your request.')).toBeInTheDocument()
})

it('sent on a loom whose model this app doesn’t know still reads, with no model chip', async () => {
  setup({ loom: { ...internetPublic, modelId: 'model-from-the-future' }, request: offered(7.3, 70) })
  await heading('Request sent')
  expect(screen.getByText('Sofia Marchetti sees this with your request.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeInTheDocument()
  expect(document.querySelector('.mchip')).toBeNull()
})

it('a failed withdraw says so on the sent card', async () => {
  vi.mocked(withdrawJoinRequest).mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { user } = setup({ request: offered(7.3, 70) })
  await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
  expect(await screen.findByText('Couldn’t withdraw the request. Try again.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled()
})

it('Withdraw returns to testing', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  stubMatchMedia(false)
  vi.mocked(withdrawJoinRequest).mockImplementation(async () => pushRequest(myRequest('withdrawn')))
  const runSpeedTest = vi.fn(async () => sampleSpeed)
  setup({ request: offered(7.3, 70), machine: { runSpeedTest } })
  await flush()
  expect(runSpeedTest).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
  await flush()
  expect(withdrawJoinRequest).toHaveBeenCalledWith(internetPublic.id, UID)
  expect(screen.getByText('Reading this machine…')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 2, name: 'Request sent' })).toBeNull()
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  await advance(6000)
  expect(screen.getByRole('heading', { level: 2, name: 'You give 7.3 GB and 80% of the GPU' })).toBeInTheDocument()
})

it('sent without an offer: no "You offered" line, Withdraw stays', async () => {
  setup({ request: myRequest('pending') })
  await heading('Request sent')
  expect(screen.queryByText('You offered')).toBeNull()
  expect(screen.queryByText(/sees this with your request/)).toBeNull()
  expect(screen.queryByText(/To change it/)).toBeNull()
  expect(screen.getByText('Waiting for approval')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled()
})

it('no text says it can change later on This machine', async () => {
  setup({ loom: WRITERS })
  await heading('You give 7.5 GB and 80% of the GPU')
  expect(screen.getByRole('button', { name: 'About what you give' })).toHaveAccessibleDescription(
    'Your choice, before you join. Looms on this machine share up to 80% of RAM, and Macs stop at what the GPU can use. It can’t change once you’re in. To change it, leave and ask to join again.',
  )
  expect(document.body.textContent).not.toMatch(/on This machine/)
  expect(document.body.textContent).not.toMatch(/change (it|this) later/i)

  cleanup()
  setup({ request: offered(7.3, 70) })
  await heading('Request sent')
  expect(document.body.textContent).not.toMatch(/on This machine/)
})

it('a loom with a model this app doesn’t know asks for an update', async () => {
  setup({ loom: { ...internetPublic, modelId: 'model-from-the-future' } })
  expect(await heading('Update Shareloom to join this loom.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '#discover')
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBeInTheDocument()
})
