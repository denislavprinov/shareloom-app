import { expect, it, vi } from 'vitest'
import { ACL_RETRY_DELAYS_MS, withRetry, withTimeout } from './retry'

it('retries once per delay, then rethrows', async () => {
  const fn = vi.fn().mockRejectedValue(new Error('x')); const sleep = vi.fn().mockResolvedValue(undefined)
  await expect(withRetry(fn, [1, 2], sleep)).rejects.toThrow('x')
  expect(fn).toHaveBeenCalledTimes(3); expect(sleep.mock.calls).toEqual([[1], [2]])
})

it('stops at the first success', async () => {
  const fn = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok')
  const sleep = vi.fn().mockResolvedValue(undefined)
  await expect(withRetry(fn, [1, 2, 3], sleep)).resolves.toBe('ok')
  expect(fn).toHaveBeenCalledTimes(2); expect(sleep.mock.calls).toEqual([[1]])
})

it('defaults to ACL_RETRY_DELAYS_MS and rethrows the last error', async () => {
  const fn = vi.fn()
  ACL_RETRY_DELAYS_MS.forEach((_, i) => fn.mockRejectedValueOnce(new Error(`attempt ${i}`)))
  fn.mockRejectedValueOnce(new Error('last'))
  const sleep = vi.fn().mockResolvedValue(undefined)
  await expect(withRetry(fn, undefined, sleep)).rejects.toThrow('last')
  expect(sleep.mock.calls).toEqual([[1000], [2000], [4000], [8000], [16000]])
})

it('withTimeout passes a result through', async () => {
  await expect(withTimeout(Promise.resolve('ok'), 1000, 'x')).resolves.toBe('ok')
})

it('withTimeout passes a rejection through', async () => {
  await expect(withTimeout(Promise.reject(new Error('denied')), 1000, 'x')).rejects.toThrow('denied')
})

it('withTimeout rejects when nothing settles in time', async () => {
  vi.useFakeTimers()
  try {
    const seen = expect(withTimeout(new Promise(() => {}), 1000, '/acl add')).rejects.toThrow('/acl add timed out after 1000 ms')
    await vi.advanceTimersByTimeAsync(1000)
    await seen
  } finally {
    vi.useRealTimers()
  }
})
