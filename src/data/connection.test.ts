import { goOffline, goOnline } from 'firebase/database'
import { beforeEach, expect, it, vi } from 'vitest'
import { retainRealtime } from './connection'
import type { DataContext } from './context'

vi.mock('firebase/database', () => ({ goOnline: vi.fn(), goOffline: vi.fn() }))

const fakeContext = () => ({ db: {}, rtdb: {} }) as unknown as DataContext

beforeEach(() => {
  vi.clearAllMocks()
})

it('goes online on first retain and offline on last release; a double release is harmless', () => {
  const ctx = fakeContext()
  const first = retainRealtime(ctx)
  const second = retainRealtime(ctx)
  expect(goOnline).toHaveBeenCalledTimes(1)
  expect(goOnline).toHaveBeenCalledWith(ctx.rtdb)

  first()
  first()
  expect(goOffline).not.toHaveBeenCalled()

  second()
  expect(goOffline).toHaveBeenCalledTimes(1)
  expect(goOffline).toHaveBeenCalledWith(ctx.rtdb)
  second()
  expect(goOffline).toHaveBeenCalledTimes(1)

  retainRealtime(ctx)
  expect(goOnline).toHaveBeenCalledTimes(2)
})

it('counts each Database on its own', () => {
  const a = fakeContext()
  const b = fakeContext()
  const releaseA = retainRealtime(a)
  retainRealtime(b)
  expect(goOnline).toHaveBeenCalledTimes(2)
  releaseA()
  expect(goOffline).toHaveBeenCalledTimes(1)
  expect(goOffline).toHaveBeenCalledWith(a.rtdb)
})
