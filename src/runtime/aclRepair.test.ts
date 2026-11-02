import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAclRepairer } from './aclRepair'

const A = 'LM-AAAA-AAAA'
const B = 'LM-BBBB-BBBB'
const FIRST = 100
const RETRY = 1000

const setup = () => {
  const repair = vi.fn<(loomId: string) => Promise<unknown>>().mockResolvedValue('fixed')
  return { repair, repairer: createAclRepairer({ repair }, { firstMs: FIRST, retryMs: RETRY }) }
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('repairs a drifted loom once the mirror had its chance', async () => {
  const { repair, repairer } = setup()
  repairer.update(new Set([A]))
  await advance(FIRST - 1)
  expect(repair).not.toHaveBeenCalled()
  await advance(1)
  expect(repair.mock.calls).toEqual([[A]])
})

it('further updates do not restart the wait', async () => {
  const { repair, repairer } = setup()
  repairer.update(new Set([A]))
  await advance(FIRST - 1)
  repairer.update(new Set([A]))
  await advance(1)
  expect(repair).toHaveBeenCalledTimes(1)
})

it('leaves a loom whose drift cleared during the wait', async () => {
  const { repair, repairer } = setup()
  repairer.update(new Set([A]))
  await advance(FIRST - 1)
  repairer.update(new Set())
  await advance(RETRY)
  expect(repair).not.toHaveBeenCalled()
})

it('handles looms independently', async () => {
  const { repair, repairer } = setup()
  repairer.update(new Set([A]))
  await advance(FIRST - 1)
  repairer.update(new Set([A, B]))
  await advance(1)
  expect(repair.mock.calls).toEqual([[A]])
  await advance(FIRST)
  expect(repair.mock.calls).toEqual([[A], [B]])
})

it('tries again while the drift stays, and stops once it clears', async () => {
  const { repair, repairer } = setup()
  repair.mockRejectedValueOnce(new Error('Client is offline.'))
  repairer.update(new Set([A]))
  await advance(FIRST)
  expect(repair).toHaveBeenCalledTimes(1)
  expect(console.warn).toHaveBeenCalledTimes(1)
  await advance(RETRY)
  expect(repair).toHaveBeenCalledTimes(2)
  repairer.update(new Set())
  await advance(RETRY * 2)
  expect(repair).toHaveBeenCalledTimes(2)
})

it('never runs two repairs of one loom at once', async () => {
  const { repair, repairer } = setup()
  let finish = () => {}
  repair.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve('fixed')
  }))
  repairer.update(new Set([A]))
  await advance(FIRST)
  repairer.update(new Set([A]))
  await advance(RETRY * 3)
  expect(repair).toHaveBeenCalledTimes(1)
  finish()
  await advance(RETRY)
  expect(repair).toHaveBeenCalledTimes(2)
})

it('stop cancels what is waiting and what would follow a running repair', async () => {
  const { repair, repairer } = setup()
  let finish = () => {}
  repair.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve('fixed')
  }))
  repairer.update(new Set([A]))
  await advance(FIRST)
  repairer.update(new Set([A, B]))
  repairer.stop()
  finish()
  await advance(RETRY * 3)
  expect(repair.mock.calls).toEqual([[A]])
  repairer.update(new Set([A]))
  await advance(RETRY * 3)
  expect(repair).toHaveBeenCalledTimes(1)
})
