import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import type { User } from 'firebase/auth'
import { Timestamp } from 'firebase/firestore'
import { loomKey } from '../../checks/loomId'
import { subscribeLoom } from '../../data/looms'
import { sendJoinRequest, subscribeMyRequest, withdrawJoinRequest } from '../../data/requests'
import type { JoinRequest, Loom } from '../../data/types'
import type { LanBeacon, ProbeResult, SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe, sampleSpeed } from '../../ipc/mocks'
import { useSession } from '../../shell/session'
import { announce } from '../common/announce'
import { apple36, cpu16, fullLoom, internetPublic, lanPublic, models, nvidia, requests, splitPublic } from '../common/fixtures'
import type { LoomsState } from '../common/LoomsContext'
import type { MachineState } from '../common/MachineContext'
import { renderView, stubMatchMedia } from '../common/test-utils'
import { JoinCheck } from './JoinCheck'

vi.mock('../../shell/session', () => ({ useSession: vi.fn() }))
vi.mock('../common/announce', () => ({ announce: vi.fn() }))
vi.mock('../../data/looms', () => ({ subscribeLoom: vi.fn() }))
vi.mock('../../data/requests', async (importOriginal) => ({
  canRequestAgainAt: (await importOriginal<typeof import('../../data/requests')>()).canRequestAgainAt,
  subscribeMyRequest: vi.fn(), sendJoinRequest: vi.fn(), withdrawJoinRequest: vi.fn(),
}))

const UID = 'u-mira'
const INTERNET_ROWS = ['CPU', 'GPU', 'RAM', 'Holds whole model', 'Operating system', 'Disk', 'Download', 'Upload', 'Latency']
const SPLIT_ROWS = ['CPU', 'GPU', 'RAM', 'Operating system', 'Disk', 'Download', 'Upload', 'Latency']
const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }   // 4.68 in GiB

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
const result = (label: string) => rowOf(label).cells[3]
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
  expect(result('CPU')).toHaveTextContent('Passed')
  expect(yours('GPU')).toHaveTextContent('Testing…')
  expect(yours('RAM')).toHaveTextContent('Waiting')

  await advance(700)
  expect(result('GPU')).toHaveTextContent('Passed')
  expect(yours('RAM')).toHaveTextContent('Testing…')
  await advance(450 + 350 + 300 + 300)
  expect(result('Disk')).toHaveTextContent('Passed')
  expect(yours('Download')).toHaveTextContent('Testing…')

  // Download waits for this run's speed test, however long its minimum time has passed.
  await advance(5000)
  expect(yours('Download')).toHaveTextContent('Testing…')
  expect(yours('Upload')).toHaveTextContent('Waiting')
  expect(screen.queryByRole('heading', { level: 2, name: /checks passed/ })).toBeNull()
  await act(async () => speedDone(sampleSpeed))
  await flush()
  expect(yours('Download')).toHaveTextContent('480 Mbps')
  expect(yours('Upload')).toHaveTextContent('Testing…')
  await advance(1100)
  expect(yours('Latency')).toHaveTextContent('Testing…')
  expect(screen.queryByRole('heading', { level: 2, name: /checks passed/ })).toBeNull()
  await advance(500)
  expect(result('Latency')).toHaveTextContent('Passed')
  expect(screen.getByRole('heading', { level: 2, name: 'All 9 checks passed' })).toBeInTheDocument()
})

it('shows every result at once under reduced motion', async () => {
  vi.useRealTimers()
  vi.useFakeTimers()
  setup()
  await flush()
  for (const label of INTERNET_ROWS) expect(result(label)).toHaveTextContent('Passed')
  expect(screen.queryByText('Testing…')).toBeNull()
  expect(screen.getByRole('heading', { level: 2, name: 'All 9 checks passed' })).toBeInTheDocument()
})

it('internet: all pass → Request to join sends the snapshot and checks once on a double click', async () => {
  let sent: () => void = () => {}
  vi.mocked(sendJoinRequest).mockImplementation(() => new Promise<void>((resolve) => { sent = resolve }))
  const { user } = setup()
  expect(await heading('All 9 checks passed')).toBeInTheDocument()
  expect(screen.getByText('Downloads about 5 GB once approved.')).toBeInTheDocument()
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
  expect(Object.keys(r.checks)).toHaveLength(9)
  expect(Object.values(r.checks).every((c) => c?.pass)).toBe(true)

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
  expect(await heading('All 9 checks passed')).toBeInTheDocument()
  expect(screen.getByText('Uses the copy already on this machine.')).toBeInTheDocument()
  expect(screen.queryByText(/Downloads about/)).toBeNull()
  expect(screen.getByText('Already here')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'About the download' })).toHaveAccessibleDescription(
    'Qwen3 8B is already on this machine, so joining doesn’t download it again.',
  )
  expect(yours('Disk')).toHaveTextContent('5 GB already here')
})

it('a partial download is not Already here', async () => {
  const PART = { ...HERE, bytes: 2e9, complete: false }
  mockCommands({ model_disk_usage: () => [PART] })
  setup({ looms: { diskUsage: [PART] } })
  expect(await heading('All 9 checks passed')).toBeInTheDocument()
  expect(screen.queryByText('Already here')).toBeNull()
  expect(screen.getByText('Downloads about 5 GB once approved.')).toBeInTheDocument()
  expect(yours('Disk')).toHaveTextContent('2 GB already here')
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
  await heading('All 9 checks passed')
  expect(screen.getByRole('button', { name: 'Request to join' })).toBeDisabled()
})

it('lan: no machine online → fails with the spec copy and lists Same network in shortfalls', async () => {
  setup({ loom: lanPublic })
  expect(await heading('Short on 1 of 6')).toBeInTheDocument()
  const gap = 'No machine from this loom is online on this network.'
  expect(result('Same network')).toHaveTextContent(gap)
  const shortfalls = within(screen.getByRole('list'))
  expect(shortfalls.getByText('Same network')).toBeInTheDocument()
  expect(shortfalls.getByText(gap)).toBeInTheDocument()
  expect(calls).toContainEqual({ cmd: 'lan_scan', args: { timeoutMs: 3000 } })
})

it('lan: beacon on another network does not count', async () => {
  const key = await loomKey(lanPublic.id)
  const beacon: LanBeacon = { loomKey: key, loomId: lanPublic.id, name: lanPublic.name, modelId: lanPublic.modelId, machineId: 'm-other', networkId: 'ffffffffffffffff' }
  calls = mockCommands({ lan_scan: () => [beacon] }).calls
  setup({ loom: lanPublic })
  expect(await heading('Short on 1 of 6')).toBeInTheDocument()
  expect(result('Same network')).toHaveTextContent('No machine from this loom is online on this network.')

  cleanup()
  mockCommands({ lan_scan: () => [{ ...beacon, networkId: sampleProbe.networkId }] })
  setup({ loom: lanPublic })
  expect(await heading('All 6 checks passed')).toBeInTheDocument()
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
  await heading('Short on 1 of 6')
  for (const label of ['Download', 'Upload', 'Latency']) expect(screen.queryByRole('rowheader', { name: label })).toBeNull()
  expect(screen.queryByRole('columnheader', { name: 'Internet speed' })).toBeNull()
  expect(runSpeedTest).not.toHaveBeenCalled()
  expect(calls.some((c) => c.cmd === 'speed_test')).toBe(false)
  expect(screen.getByText(`about ${models[1].sizeGB} GB`)).toBeInTheDocument()   // the whole model on lan too
})

it('split internet: no Holds whole model row, the speed test runs, no LAN scan', async () => {
  const runSpeedTest = vi.fn(async () => speedOf(nvidia))
  setup({ loom: splitPublic, machine: { reprobe: vi.fn(async () => probeOf(nvidia)), runSpeedTest } })
  expect(await heading('All 8 checks passed')).toBeInTheDocument()
  expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual(SPLIT_ROWS)
  expect(runSpeedTest).toHaveBeenCalledTimes(1)
  expect(calls.some((c) => c.cmd === 'lan_scan')).toBe(false)
})

it('the join header tags a split loom Internet · Split', async () => {
  setup({ loom: splitPublic })
  const summary = document.querySelector('.summary-row') as HTMLElement
  expect(within(summary).getByText('Internet · Split')).toBeInTheDocument()
  expect(within(summary).queryByText('Internet')).not.toBeInTheDocument()
  await flush()
})

it('fails list "Short on 2 of 9" and links to qualifying looms', async () => {
  setup({ machine: { reprobe: vi.fn(async () => probeOf(cpu16)), runSpeedTest: vi.fn(async () => speedOf(cpu16)) } })
  expect(await heading('Short on 2 of 9')).toBeInTheDocument()
  const shortfalls = screen.getByRole('list')
  expect(shortfalls).toHaveTextContent('GPU No GPU found')
  expect(shortfalls).toHaveTextContent('RAM 16 GB short')
  expect(within(shortfalls).getAllByRole('listitem')).toHaveLength(2)
  expect(screen.getByRole('link', { name: 'Looms I qualify for' })).toHaveAttribute('href', '#discover?qualify=1')
  expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
  expect(screen.getByText('Box', { selector: '#check-who' })).toBeInTheDocument()
})

it('speed test failure → "Couldn’t finish the checks", no Request button, Run again reruns', async () => {
  const reprobe = vi.fn(async () => sampleProbe)
  const runSpeedTest = vi.fn<() => Promise<SpeedResult | null>>().mockResolvedValueOnce(null).mockResolvedValue(sampleSpeed)
  const { user } = setup({ machine: { reprobe, runSpeedTest } })
  expect(await heading('Couldn’t finish the checks')).toBeInTheDocument()
  expect(screen.getByText('Couldn’t reach the Shareloom server.')).toBeInTheDocument()
  for (const label of ['Download', 'Upload', 'Latency']) expect(yours(label)).toHaveTextContent('Couldn’t test')
  expect(result('Download')).not.toHaveTextContent('short')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('All 9 checks passed')).toBeInTheDocument()
  expect(reprobe).toHaveBeenCalledTimes(2)
  expect(runSpeedTest).toHaveBeenCalledTimes(2)
})

it('without a probe now or before, the result reads Couldn’t read this machine.', async () => {
  const reprobe = vi.fn<() => Promise<ProbeResult | null>>().mockResolvedValueOnce(null).mockResolvedValue(sampleProbe)
  const { user } = setup({ machine: { reprobe, probe: null } })
  expect(await heading('Couldn’t read this machine.')).toBeInTheDocument()
  expect(screen.queryByText('Testing…')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Run again' }))
  expect(await heading('All 9 checks passed')).toBeInTheDocument()
})

it('pending request shows Request sent and Withdraw calls withdrawJoinRequest', async () => {
  vi.mocked(withdrawJoinRequest).mockImplementation(async () => pushRequest(myRequest('withdrawn')))
  const { user } = setup({ request: myRequest('pending') })
  expect(await heading('Request sent')).toBeInTheDocument()
  expect(screen.getByText('Sofia Marchetti approves requests')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'My looms' })).toHaveAttribute('href', '#my-looms')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Withdraw request' }))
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

it('full loom → Passed, but the loom is full', async () => {
  setup({ loom: fullLoom })
  expect(await heading('Passed, but the loom is full')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Other looms' })).toHaveAttribute('href', '#discover?qualify=1')
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('member → You’re in this loom', async () => {
  setup({ looms: { mine: [{ loom: internetPublic, role: 'member', model: models[0], config: null, runtime: null }] } })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open loom' })).toHaveAttribute('href', `#loom/${internetPublic.id}`)

  // An approved request counts too: the membership snapshot may land a moment later.
  cleanup()
  setup({ request: myRequest('approved') })
  expect(await heading('You’re in this loom')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull()
})

it('shows no result until my looms and my request have loaded', async () => {
  vi.mocked(subscribeLoom).mockImplementation((_id, cb) => {
    cb(internetPublic)
    return () => {}
  })
  vi.mocked(subscribeMyRequest).mockImplementation((_loomId, _uid, cb) => {
    pushRequest = cb
    return () => {}
  })
  renderView(<JoinCheck />, { hash: `#join-check/${internetPublic.id}` })
  await act(() => vi.advanceTimersByTimeAsync(50))
  expect(result('Latency')).toHaveTextContent('Passed')
  expect(screen.queryByRole('heading', { level: 2, name: /passed|sent/ })).toBeNull()
  await act(async () => pushRequest(myRequest('pending')))
  expect(await heading('Request sent')).toBeInTheDocument()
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

it('a loom with a model this app doesn’t know asks for an update', async () => {
  setup({ loom: { ...internetPublic, modelId: 'model-from-the-future' } })
  expect(await heading('Update Shareloom to join this loom.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '#discover')
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.getByRole('heading', { level: 1, name: internetPublic.name })).toBeInTheDocument()
})
