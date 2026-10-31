import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { Timestamp } from 'firebase/firestore'
import { getMachine, saveMachine } from '../../data/machines'
import type { MachineDoc } from '../../data/types'
import type { SpeedResult } from '../../ipc/commands'
import { clearMocks, mockCommands, sampleIdentity, sampleProbe, sampleSpeed } from '../../ipc/mocks'
import { apple36 } from './fixtures'
import { MachineProvider, useMachine, type MachineState } from './MachineContext'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.0' }))
vi.mock('../../data/machines', () => ({ getMachine: vi.fn(), saveMachine: vi.fn() }))

const at = Timestamp.fromMillis(Date.UTC(2026, 9, 31, 9, 12))
const stored: MachineDoc = { ...apple36, nodeId: sampleIdentity.nodeId, createdAt: at, updatedAt: at }
const snapshot = { ...sampleProbe, speed: apple36.speed, appVersion: '0.1.0' }

let machine: MachineState
const keep = (m: MachineState) => {
  machine = m
}
function Capture() {
  keep(useMachine())
  return null
}

function renderMachine() {
  return render(<MachineProvider uid="u1"><Capture /></MachineProvider>)
}

const count = (calls: { cmd: string }[], cmd: string) => calls.filter((c) => c.cmd === cmd).length

/** Lets queued work finish: `reprobe()` resolves before the save it queues. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
  vi.mocked(getMachine).mockResolvedValue(stored)
  vi.mocked(saveMachine).mockResolvedValue(undefined)
})
afterEach(() => {
  clearMocks()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('probes, keeps the stored speed and saves the machine doc', async () => {
  let answer: ((doc: MachineDoc) => void) | undefined
  vi.mocked(getMachine).mockReturnValue(new Promise((resolve) => { answer = resolve }))
  mockCommands()
  renderMachine()
  // Probed, but the stored speed isn't known yet: saving now would overwrite it with null.
  await waitFor(() => expect(machine.probe).toEqual(sampleProbe))
  await settle()
  expect(saveMachine).not.toHaveBeenCalled()

  answer?.(stored)
  await waitFor(() => expect(saveMachine).toHaveBeenCalledOnce())
  expect(getMachine).toHaveBeenCalledWith('u1', sampleIdentity.machineId)
  expect(saveMachine).toHaveBeenCalledWith('u1', sampleIdentity.machineId, { ...snapshot, nodeId: sampleIdentity.nodeId })
  expect(machine.identity).toEqual(sampleIdentity)
  expect(machine.probe).toEqual(sampleProbe)
  expect(machine.speed).toEqual(apple36.speed)
  expect(machine.snapshot).toEqual(snapshot)
  expect(machine.probeError).toBeNull()

  // A reprobe that finds nothing new saves nothing.
  await act(() => machine.reprobe())
  await settle()
  expect(saveMachine).toHaveBeenCalledOnce()
})

it('runs one speed test when none is stored', async () => {
  vi.mocked(getMachine).mockResolvedValue(null)
  const { calls } = mockCommands()
  // StrictMode runs the mount effect twice: still one test.
  render(<StrictMode><MachineProvider uid="u1"><Capture /></MachineProvider></StrictMode>)
  await waitFor(() => expect(machine.speed).toEqual({ ...sampleSpeed, at: expect.any(Timestamp) }))
  expect(count(calls, 'speed_test')).toBe(1)
  expect(machine.speedTesting).toBe(false)
  await waitFor(() => expect(saveMachine).toHaveBeenLastCalledWith(
    'u1', sampleIdentity.machineId, { ...sampleProbe, speed: machine.speed, appVersion: '0.1.0', nodeId: sampleIdentity.nodeId },
  ))
})

it('does not run a speed test when one is stored', async () => {
  const { calls } = mockCommands()
  renderMachine()
  await waitFor(() => expect(saveMachine).toHaveBeenCalledOnce())
  await settle()
  expect(count(calls, 'speed_test')).toBe(0)
  expect(machine.speedTesting).toBe(false)
})

it('speed test failure sets speedError and keeps the old speed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  mockCommands({ speed_test: () => Promise.reject({ code: 'error', message: 'relay unreachable' }) })
  renderMachine()
  await waitFor(() => expect(saveMachine).toHaveBeenCalledOnce())
  let result: SpeedResult | null | undefined
  await act(async () => {
    result = await machine.runSpeedTest()
  })
  expect(result).toBeNull()
  expect(machine.speedError).toBe('Couldn’t reach the Shareloom server.')
  expect(machine.speed).toEqual(apple36.speed)
  expect(machine.snapshot).toEqual(snapshot)
  expect(machine.speedTesting).toBe(false)
  expect(warn).toHaveBeenCalledWith('The speed test failed', { code: 'error', message: 'relay unreachable' })
  await settle()
  expect(saveMachine).toHaveBeenCalledOnce()
})

it('shares one in-flight speed test between callers', async () => {
  let finish: ((r: SpeedResult) => void) | undefined
  const { calls } = mockCommands({ speed_test: () => new Promise<SpeedResult>((resolve) => { finish = resolve }) })
  renderMachine()
  await waitFor(() => expect(saveMachine).toHaveBeenCalledOnce())

  let first!: Promise<SpeedResult | null>
  let second!: Promise<SpeedResult | null>
  act(() => {
    first = machine.runSpeedTest()
    second = machine.runSpeedTest()
  })
  expect(second).toBe(first)
  await waitFor(() => expect(machine.speedTesting).toBe(true))
  expect(machine.runSpeedTest()).toBe(first)   // a caller after the re-render joins it too

  const fresh = { downMbps: 500, upMbps: 60, latencyMs: 15 }
  await act(async () => {
    finish?.(fresh)
    await first
  })
  expect(await second).toEqual(fresh)
  expect(count(calls, 'speed_test')).toBe(1)
  expect(machine.speedTesting).toBe(false)
  expect(machine.speed).toEqual({ ...fresh, at: expect.any(Timestamp) })
  await waitFor(() => expect(saveMachine).toHaveBeenCalledTimes(2))
  expect(saveMachine).toHaveBeenLastCalledWith('u1', sampleIdentity.machineId, expect.objectContaining({ speed: machine.speed }))
})

it('a rejected saveMachine is caught and the state stays', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(saveMachine).mockRejectedValueOnce(new Error('offline'))
  mockCommands()
  renderMachine()
  await waitFor(() => expect(warn).toHaveBeenCalledOnce())
  expect(machine.snapshot).toEqual(snapshot)
  expect(machine.probeError).toBeNull()

  // The next reprobe retries the save, even though nothing changed; once it went through, the one after doesn't.
  await act(() => machine.reprobe())
  await waitFor(() => expect(saveMachine).toHaveBeenCalledTimes(2))
  await act(() => machine.reprobe())
  await settle()
  expect(saveMachine).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenCalledOnce()
})

it('a failed probe sets probeError and leaves the snapshot null', async () => {
  mockCommands({ machine_probe: () => Promise.reject({ code: 'probe', message: 'Couldn’t read the hardware.' }) })
  renderMachine()
  await waitFor(() => expect(machine.probeError).toBe('Couldn’t read the hardware.'))
  expect(machine.probe).toBeNull()
  expect(machine.snapshot).toBeNull()
  expect(machine.speed).toEqual(apple36.speed)
  await settle()
  expect(saveMachine).not.toHaveBeenCalled()
})

it('reprobes on focus at most once a minute and every 5 minutes', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const { calls } = mockCommands()
  renderMachine()
  await waitFor(() => expect(saveMachine).toHaveBeenCalledOnce())
  expect(count(calls, 'machine_probe')).toBe(1)

  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  expect(count(calls, 'machine_probe')).toBe(1)

  act(() => {
    vi.advanceTimersByTime(61_000)
  })
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(count(calls, 'machine_probe')).toBe(2))

  act(() => {
    vi.advanceTimersByTime(5 * 60_000)
  })
  await waitFor(() => expect(count(calls, 'machine_probe')).toBe(3))
  await settle()
  expect(saveMachine).toHaveBeenCalledOnce()
})
