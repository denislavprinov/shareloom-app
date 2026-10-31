import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import type { RuntimeStatus } from '../data/types'
import { nextUsageWriteAt, startUsageWriter } from './usageWriter'

type Usage = RuntimeStatus['looms'][number]['usage']

const UID = 'u-mira'
const LOOM = 'LM-T4GN-8RVA'
const MIN = 60_000
const HOUR = 60 * MIN

const usage = (over: Partial<Usage> = {}): Usage => ({ day: '2026-10-31', requestsServed: 3, tokensServed: 120, requestsMade: 1, ...over })

let status: RuntimeStatus
const setUsage = (u: Usage) => {
  status = {
    nodeAddr: null,
    looms: [{ loomId: LOOM, state: 'serving', load: 0.2, layers: null, isHead: false, error: null, usage: u }],
  }
}

let write: Mock<(loomId: string, uid: string, u: Usage) => Promise<void>>
let stop: () => void
const start = (at: number) => {
  vi.setSystemTime(at)
  stop = startUsageWriter({ uid: UID, getStatus: () => status, write })
}
const advanceTo = (at: number) => vi.advanceTimersByTimeAsync(at - Date.now())

beforeEach(() => {
  vi.useFakeTimers()
  write = vi.fn(async () => {})
  setUsage(usage())
})
afterEach(() => {
  stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('writes at the top of each UTC hour', async () => {
  start(Date.UTC(2026, 9, 31, 9, 30))
  await advanceTo(Date.UTC(2026, 9, 31, 10, 0) - 1)
  expect(write).not.toHaveBeenCalled()
  await advanceTo(Date.UTC(2026, 9, 31, 10, 0))
  expect(write).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage())

  setUsage(usage({ requestsServed: 4, tokensServed: 300 }))
  await advanceTo(Date.UTC(2026, 9, 31, 11, 0) - 1)
  expect(write).toHaveBeenCalledTimes(1)
  await advanceTo(Date.UTC(2026, 9, 31, 11, 0))
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage({ requestsServed: 4, tokensServed: 300 }))

  expect(nextUsageWriteAt(Date.UTC(2026, 9, 31, 9, 30))).toBe(Date.UTC(2026, 9, 31, 10, 0))
  expect(nextUsageWriteAt(Date.UTC(2026, 9, 31, 10, 0))).toBe(Date.UTC(2026, 9, 31, 11, 0))
})

it('skips unchanged counts', async () => {
  start(Date.UTC(2026, 9, 31, 9, 30))
  await advanceTo(Date.UTC(2026, 9, 31, 10, 0))
  await advanceTo(Date.UTC(2026, 9, 31, 13, 0))
  expect(write).toHaveBeenCalledTimes(1)

  setUsage(usage({ requestsMade: 2 }))
  await advanceTo(Date.UTC(2026, 9, 31, 14, 0))
  expect(write).toHaveBeenCalledTimes(2)
})

it('writes final counts at 23:59:30 UTC', async () => {
  expect(nextUsageWriteAt(Date.UTC(2026, 9, 31, 23, 0))).toBe(Date.UTC(2026, 9, 31, 23, 59, 30))
  expect(nextUsageWriteAt(Date.UTC(2026, 9, 31, 23, 59, 30))).toBe(Date.UTC(2026, 10, 1, 0, 0))

  start(Date.UTC(2026, 9, 31, 22, 30))
  await advanceTo(Date.UTC(2026, 9, 31, 23, 0))
  expect(write).toHaveBeenCalledTimes(1)

  // Less than an hour after the 23:00 write, but the day is ending.
  setUsage(usage({ requestsServed: 9 }))
  await advanceTo(Date.UTC(2026, 9, 31, 23, 59, 30) - 1)
  expect(write).toHaveBeenCalledTimes(1)
  await advanceTo(Date.UTC(2026, 9, 31, 23, 59, 30))
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage({ requestsServed: 9 }))

  // The first slot of the new day writes the new day's doc.
  setUsage(usage({ day: '2026-11-01', requestsServed: 0, tokensServed: 0, requestsMade: 0 }))
  await advanceTo(Date.UTC(2026, 10, 1, 0, 0))
  expect(write).toHaveBeenCalledTimes(3)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage({ day: '2026-11-01', requestsServed: 0, tokensServed: 0, requestsMade: 0 }))
})

it('never writes the same doc twice within an hour', async () => {
  start(Date.UTC(2026, 9, 31, 23, 30))
  await advanceTo(Date.UTC(2026, 9, 31, 23, 59, 30))
  expect(write).toHaveBeenCalledTimes(1)

  // The core hasn't rolled over yet at midnight: the old day's doc was written 30 s ago.
  setUsage(usage({ requestsServed: 10 }))
  await advanceTo(Date.UTC(2026, 10, 1, 0, 0))
  expect(write).toHaveBeenCalledTimes(1)

  setUsage(usage({ day: '2026-11-01', requestsServed: 1 }))
  await advanceTo(Date.UTC(2026, 10, 1, 1, 0))
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage({ day: '2026-11-01', requestsServed: 1 }))

  // The host slept 40 min: the 03:00 timer fires at 03:40, and the 04:00 slot comes only 20 min after that write.
  setUsage(usage({ day: '2026-11-01', requestsServed: 2 }))
  vi.setSystemTime(Date.UTC(2026, 10, 1, 1, 40))   // wall time moves on, timers don't
  await vi.advanceTimersByTimeAsync(HOUR)
  expect(Date.now()).toBe(Date.UTC(2026, 10, 1, 2, 40))
  expect(write).toHaveBeenCalledTimes(3)
  setUsage(usage({ day: '2026-11-01', requestsServed: 3 }))
  await advanceTo(Date.UTC(2026, 10, 1, 3, 0))
  expect(write).toHaveBeenCalledTimes(3)
  await advanceTo(Date.UTC(2026, 10, 1, 4, 0))
  expect(write).toHaveBeenCalledTimes(4)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage({ day: '2026-11-01', requestsServed: 3 }))
})

it('retries a failed write at the next slot', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  write.mockRejectedValueOnce(new Error('unavailable'))
  start(Date.UTC(2026, 9, 31, 9, 30))
  await advanceTo(Date.UTC(2026, 9, 31, 10, 0))
  expect(write).toHaveBeenCalledTimes(1)

  await advanceTo(Date.UTC(2026, 9, 31, 10, 59))
  expect(write).toHaveBeenCalledTimes(1)   // pending until the next slot, not retried at once
  await advanceTo(Date.UTC(2026, 9, 31, 11, 0))
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith(LOOM, UID, usage())

  await advanceTo(Date.UTC(2026, 9, 31, 12, 0))
  expect(write).toHaveBeenCalledTimes(2)   // now written: unchanged counts are skipped
})
