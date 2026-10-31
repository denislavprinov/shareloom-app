import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createPresenceWriterWith, decidePresenceWrite, presenceChanged, roundLoad, type PresenceInput, type PresenceIO,
} from './presence'

const base: PresenceInput = { state: 'idle', load: 0.31, givenMemoryGB: 12, layers: null, nodeAddr: null }

it.each([
  ['first write', null, base, 0, { kind: 'now' }],
  ['no change', { at: 0, value: base }, { ...base, load: 0.34 }, 5_000, { kind: 'skip' }],
  ['load moves to the next tenth inside the window', { at: 0, value: base }, { ...base, load: 0.38 }, 10_000, { kind: 'later', at: 60_000 }],
  ['state change after the window', { at: 0, value: base }, { ...base, state: 'serving' }, 61_000, { kind: 'now' }],
  ['givenMemoryGB change counts', { at: 0, value: base }, { ...base, givenMemoryGB: 16 }, 70_000, { kind: 'now' }],
] as const)('%s', (_, last, next, now, out) => expect(decidePresenceWrite(last, next, now)).toEqual(out))

it.each([
  [0.31, 0.3], [0.38, 0.4], [1.0000001, 1], [-0.2, 0], [Number.NaN, 0],
])('roundLoad(%s) is %s', (load, out) => expect(roundLoad(load)).toBe(out))

it.each<[string, Partial<PresenceInput>, boolean]>([
  ['layers', { layers: [0, 15] }, true],
  ['nodeAddr', { nodeAddr: 'node-addr' }, true],
  ['load inside the same tenth', { load: 0.27 }, false],
])('presenceChanged: %s', (_, o, out) => expect(presenceChanged(base, { ...base, ...o })).toBe(out))

it('presenceChanged sees a standby flip', () => {
  expect(presenceChanged(base, { ...base, standby: true })).toBe(true)
  expect(presenceChanged({ ...base, standby: true }, base)).toBe(true)
  expect(presenceChanged({ ...base, standby: true }, { ...base, standby: true })).toBe(false)
})

/** An IO that records calls; `connect` drives `onConnected` the way `.info/connected` does. */
function fakeIO() {
  const listeners = new Set<(connected: boolean) => void>()
  const io = {
    write: vi.fn<PresenceIO['write']>(async () => {}),
    armDisconnect: vi.fn<PresenceIO['armDisconnect']>(async () => {}),
    remove: vi.fn<PresenceIO['remove']>(async () => {}),
    onConnected: vi.fn<PresenceIO['onConnected']>((cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }),
  }
  const connect = (connected: boolean) => listeners.forEach((cb) => cb(connected))
  return { io, connect }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const published = (p: PresenceInput) => ({ ...p, load: roundLoad(p.load) })

describe('writer (fake timers, fake IO)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('writes the first update at once and arms onDisconnect', async () => {
    const { io } = fakeIO()
    createPresenceWriterWith(io).write(base)
    await flush()
    expect(io.armDisconnect).toHaveBeenCalledTimes(1)
    expect(io.write).toHaveBeenCalledTimes(1)
    expect(io.write).toHaveBeenCalledWith({ ...base, load: 0.3 })
    expect(io.armDisconnect.mock.invocationCallOrder[0]).toBeLessThan(io.write.mock.invocationCallOrder[0])
  })

  it('coalesces changes inside the window into one trailing write with the latest value', async () => {
    const { io } = fakeIO()
    const writer = createPresenceWriterWith(io)
    writer.write(base)
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, load: 0.38 })
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, load: 0.52 })
    await vi.advanceTimersByTimeAsync(39_000)
    expect(io.write).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(io.write).toHaveBeenCalledTimes(2)
    expect(io.write).toHaveBeenLastCalledWith({ ...base, load: 0.5 })
    expect(io.armDisconnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(io.write).toHaveBeenCalledTimes(2)
  })

  it('skips the trailing write if the value went back to the last written', async () => {
    const { io } = fakeIO()
    const writer = createPresenceWriterWith(io)
    writer.write(base)
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, load: 0.38 })
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, load: 0.29 })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(io.write).toHaveBeenCalledTimes(1)
  })

  it('writes at once on reconnect, ignoring the throttle, and re-arms onDisconnect', async () => {
    const { io, connect } = fakeIO()
    const writer = createPresenceWriterWith(io)
    connect(false)
    writer.write(base)
    connect(true)
    await flush()
    expect(io.write).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    connect(false)
    connect(true)
    await flush()
    expect(io.write).toHaveBeenCalledTimes(2)
    expect(io.write).toHaveBeenLastCalledWith(published(base))
    expect(io.armDisconnect).toHaveBeenCalledTimes(2)
    expect(io.armDisconnect.mock.invocationCallOrder[1]).toBeLessThan(io.write.mock.invocationCallOrder[1])
  })

  it('publishes the latest value on reconnect and drops the pending trailing write', async () => {
    const { io, connect } = fakeIO()
    const writer = createPresenceWriterWith(io)
    connect(true)
    writer.write(base)
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, load: 0.38 })   // a trailing write due at 60 s
    connect(false)
    writer.write({ ...base, state: 'serving' })   // while the connection is down: kept for the reconnect
    await vi.advanceTimersByTimeAsync(5_000)
    expect(io.write).toHaveBeenCalledTimes(1)

    connect(true)
    await flush()
    expect(io.write).toHaveBeenCalledTimes(2)
    expect(io.write).toHaveBeenLastCalledWith(published({ ...base, state: 'serving' }))

    await vi.advanceTimersByTimeAsync(120_000)
    expect(io.write).toHaveBeenCalledTimes(2)
  })

  it('writes only after onDisconnect is armed', async () => {
    const { io } = fakeIO()
    let armed!: () => void
    io.armDisconnect.mockReturnValueOnce(new Promise<void>((resolve) => { armed = resolve }))
    createPresenceWriterWith(io).write(base)
    await flush()
    expect(io.armDisconnect).toHaveBeenCalledTimes(1)
    expect(io.write).not.toHaveBeenCalled()

    armed()
    await flush()
    expect(io.write).toHaveBeenCalledTimes(1)
  })

  it('the start-up connected events cause no extra write', async () => {
    // .info/connected emits false then true at start-up, before or around the first write.
    for (const order of [['down', 'write', 'up'], ['write', 'down', 'up']] as const) {
      const { io, connect } = fakeIO()
      const writer = createPresenceWriterWith(io)
      for (const step of order) {
        if (step === 'write') writer.write(base)
        else connect(step === 'up')
      }
      await vi.advanceTimersByTimeAsync(120_000)
      expect(io.write).toHaveBeenCalledTimes(1)
      expect(io.armDisconnect).toHaveBeenCalledTimes(1)
    }
  })

  it('stop cancels the pending write and removes presence', async () => {
    const { io, connect } = fakeIO()
    const writer = createPresenceWriterWith(io)
    connect(true)
    writer.write(base)
    await vi.advanceTimersByTimeAsync(10_000)
    writer.write({ ...base, state: 'serving' })   // a trailing write due at 60 s
    await writer.stop()
    expect(io.remove).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(120_000)
    connect(false)
    connect(true)
    writer.write({ ...base, state: 'loading' })
    await flush()
    expect(io.write).toHaveBeenCalledTimes(1)
  })

  it('stop resolves while the remove is still unacknowledged (RTDB unreachable)', async () => {
    const { io } = fakeIO()
    io.remove.mockReturnValueOnce(new Promise<void>(() => {}))
    const writer = createPresenceWriterWith(io)
    writer.write(base)
    await flush()
    let done = false
    void writer.stop().then(() => { done = true })
    await flush()
    expect(io.remove).toHaveBeenCalledTimes(1)
    expect(done).toBe(true)
  })

  // A first write is often denied until the owner's `/acl` mirror lists the new member.
  for (const failing of ['write', 'armDisconnect'] as const) {
    it(`a failed ${failing} is retried one interval after the attempt, even for the same value`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { io } = fakeIO()
      io[failing].mockRejectedValueOnce(new Error('PERMISSION_DENIED'))
      const writer = createPresenceWriterWith(io)
      writer.write(base)
      await flush()
      expect(io.write).toHaveBeenCalledTimes(failing === 'write' ? 1 : 0)

      await vi.advanceTimersByTimeAsync(10_000)
      writer.write(base)   // the same value: not skipped, but still throttled
      await vi.advanceTimersByTimeAsync(49_999)
      expect(io.write).toHaveBeenCalledTimes(failing === 'write' ? 1 : 0)

      await vi.advanceTimersByTimeAsync(1)
      expect(io.armDisconnect).toHaveBeenCalledTimes(failing === 'write' ? 1 : 2)   // a failed arm is re-armed
      expect(io.write).toHaveBeenCalledTimes(failing === 'write' ? 2 : 1)
      expect(io.write).toHaveBeenLastCalledWith(published(base))

      await vi.advanceTimersByTimeAsync(120_000)
      writer.write(base)
      await flush()
      expect(io.write).toHaveBeenCalledTimes(failing === 'write' ? 2 : 1)
    })
  }

  it('a failed write is retried at once on reconnect', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { io, connect } = fakeIO()
    io.write.mockRejectedValueOnce(new Error('PERMISSION_DENIED'))
    const writer = createPresenceWriterWith(io)
    connect(true)
    writer.write(base)
    await vi.advanceTimersByTimeAsync(10_000)
    connect(false)
    connect(true)
    await flush()
    expect(io.write).toHaveBeenCalledTimes(2)
    expect(io.write).toHaveBeenLastCalledWith(published(base))

    await vi.advanceTimersByTimeAsync(120_000)
    expect(io.write).toHaveBeenCalledTimes(2)
  })

  it('a failed write is not retried after stop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { io } = fakeIO()
    io.write.mockRejectedValueOnce(new Error('PERMISSION_DENIED'))
    const writer = createPresenceWriterWith(io)
    writer.write(base)
    await flush()
    await writer.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(io.write).toHaveBeenCalledTimes(1)
  })

  it('a write superseded while onDisconnect is still arming is never sent', async () => {
    const { io, connect } = fakeIO()
    const writer = createPresenceWriterWith(io)
    let firstArmed!: () => void
    io.armDisconnect.mockReturnValueOnce(new Promise<void>((resolve) => { firstArmed = resolve }))
    connect(true)
    writer.write(base)
    connect(false)   // the arm request is lost with the connection
    writer.write({ ...base, state: 'serving' })
    connect(true)
    await flush()
    expect(io.write).toHaveBeenCalledTimes(1)
    expect(io.write).toHaveBeenLastCalledWith(published({ ...base, state: 'serving' }))

    firstArmed()   // the first arm settles late: its older value must not overwrite the newer one
    await flush()
    expect(io.write).toHaveBeenCalledTimes(1)
  })
})
