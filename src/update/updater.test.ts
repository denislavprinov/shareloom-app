import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'

vi.mock('@tauri-apps/plugin-updater')
vi.mock('@tauri-apps/plugin-process')
vi.mock('../ipc/commands')
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...(await importOriginal<object>()), isTauri: vi.fn(() => true) }))

type Updater = typeof import('./updater')
let u: Updater
let check: Mock, relaunch: Mock, runtimeSync: Mock, runtimeStatus: Mock
let update: ReturnType<typeof fakeUpdate>

function fakeUpdate(version: string) {
  return {
    version, currentVersion: '0.3.0',
    download: vi.fn(async (onEvent?: (e: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 100 } })
      onEvent?.({ event: 'Finished' })
    }),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}
/** True when each mock was first called after the one before it. */
const callOrder = (...fns: Mock[]) => fns.every((f, i) => i === 0 || f.mock.invocationCallOrder[0] > fns[i - 1].mock.invocationCallOrder[0])
async function ready(version = '0.3.1') {
  update = fakeUpdate(version)
  check.mockResolvedValue(update)
  await u.checkForUpdates({ manual: false })
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  u = await import('./updater')
  ;({ check } = (await import('@tauri-apps/plugin-updater')) as unknown as { check: Mock })
  ;({ relaunch } = (await import('@tauri-apps/plugin-process')) as unknown as { relaunch: Mock })
  ;({ runtimeSync, runtimeStatus } = (await import('../ipc/commands')) as unknown as { runtimeSync: Mock; runtimeStatus: Mock })
  runtimeSync.mockResolvedValue(undefined)
  runtimeStatus.mockResolvedValue({ nodeAddr: null, looms: [] })
  relaunch.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it('launch check downloads a found update and ends ready', async () => {
  update = fakeUpdate('0.3.1')
  check.mockResolvedValue(update)
  await u.checkForUpdates({ manual: false })
  expect(update.download).toHaveBeenCalledOnce()
  expect(u.getUpdaterState()).toEqual({ kind: 'ready', version: '0.3.1' })
})

it('launch check that fails stays silent', async () => {
  check.mockRejectedValue(new Error('offline'))
  await u.checkForUpdates({ manual: false })
  expect(u.getUpdaterState()).toEqual({ kind: 'idle' })
})

it('manual check without an update says up to date', async () => {
  check.mockResolvedValue(null)
  await u.checkForUpdates({ manual: true })
  expect(u.getUpdaterState()).toEqual({ kind: 'up-to-date' })
})

it('manual check that fails shows the error', async () => {
  check.mockRejectedValue(new Error('offline'))
  await u.checkForUpdates({ manual: true })
  expect(u.getUpdaterState()).toEqual({ kind: 'error', message: u.CHECK_FAILED })
})

it('a second check while one runs is ignored', async () => {
  let resolve!: (v: null) => void
  check.mockReturnValue(new Promise((r) => { resolve = r }))
  const a = u.checkForUpdates({ manual: false })
  const b = u.checkForUpdates({ manual: true })
  resolve(null)
  await Promise.all([a, b])
  expect(check).toHaveBeenCalledOnce()
})

it('restart stops looms, then installs, then relaunches', async () => {
  await ready()
  runtimeStatus
    .mockResolvedValueOnce({ nodeAddr: null, looms: [{ loomId: 'LM-AAAA-BBBB', state: 'serving' } as never] })
    .mockResolvedValue({ nodeAddr: null, looms: [] })
  const p = u.restartToUpdate()
  expect(u.isUpdating()).toBe(true)
  await vi.advanceTimersByTimeAsync(u.STOP_POLL_MS)
  await p
  expect(runtimeSync).toHaveBeenCalledWith([])
  expect(callOrder(runtimeSync, update.install, relaunch)).toBe(true)
})

it('restart installs after STOP_WAIT_MS even if a loom still serves', async () => {
  await ready()
  runtimeStatus.mockResolvedValue({ nodeAddr: null, looms: [{ loomId: 'LM-AAAA-BBBB', state: 'serving' } as never] })
  const p = u.restartToUpdate()
  await vi.advanceTimersByTimeAsync(u.STOP_WAIT_MS - u.STOP_POLL_MS)
  expect(update.install).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(u.STOP_POLL_MS)
  await p
  expect(update.install).toHaveBeenCalledOnce()
})

it('a failed install clears updating and shows the error', async () => {
  await ready()
  update.install.mockRejectedValue(new Error('locked'))
  await u.restartToUpdate()
  expect(u.isUpdating()).toBe(false)
  expect(u.getUpdaterState()).toEqual({ kind: 'error', message: u.INSTALL_FAILED })
})

it('the same version found again is not downloaded twice', async () => {
  await ready('0.3.1')
  const first = update
  const again = fakeUpdate('0.3.1')
  check.mockResolvedValue(again)
  await u.checkForUpdates({ manual: false })
  expect(first.download).toHaveBeenCalledOnce()
  expect(again.download).not.toHaveBeenCalled()
  expect(again.close).toHaveBeenCalledOnce()
  expect(u.getUpdaterState()).toEqual({ kind: 'ready', version: '0.3.1' })
})

it('a manual check that finds the ready version keeps it ready without downloading again', async () => {
  await ready('0.3.1')
  const first = update
  const again = fakeUpdate('0.3.1')
  check.mockResolvedValue(again)
  await u.checkForUpdates({ manual: true })
  expect(first.download).toHaveBeenCalledOnce()
  expect(again.download).not.toHaveBeenCalled()
  expect(again.close).toHaveBeenCalledOnce()
  expect(u.getUpdaterState()).toEqual({ kind: 'ready', version: '0.3.1' })
})

it('a check that fails keeps a downloaded update ready, and checks run with a timeout', async () => {
  await ready('0.3.1')
  check.mockRejectedValue(new Error('offline'))
  await u.checkForUpdates({ manual: false })
  expect(u.getUpdaterState()).toEqual({ kind: 'ready', version: '0.3.1' })
  expect(check).toHaveBeenLastCalledWith({ timeout: expect.any(Number) })
})

it('a launch check that finds nothing after a rollback drops the downloaded update', async () => {
  await ready('0.3.1')
  check.mockResolvedValue(null)
  await u.checkForUpdates({ manual: false })
  expect(u.getUpdaterState()).toEqual({ kind: 'idle' })
  expect(update.close).toHaveBeenCalledOnce()
  await u.restartToUpdate()
  expect(update.install).not.toHaveBeenCalled()
  check.mockRejectedValue(new Error('offline'))
  await u.checkForUpdates({ manual: false })
  expect(u.getUpdaterState()).toEqual({ kind: 'idle' })
})

it('a manual check that finds nothing after a rollback drops the downloaded update', async () => {
  await ready('0.3.1')
  check.mockResolvedValue(null)
  await u.checkForUpdates({ manual: true })
  expect(u.getUpdaterState()).toEqual({ kind: 'up-to-date' })
  expect(update.close).toHaveBeenCalledOnce()
  check.mockRejectedValue(new Error('offline'))
  await u.checkForUpdates({ manual: true })
  expect(u.getUpdaterState()).toEqual({ kind: 'error', message: u.CHECK_FAILED })
})

it('a launch check that finds nothing leaves the state alone when nothing was downloaded', async () => {
  check.mockResolvedValue(null)
  const before = u.getUpdaterState()
  await u.checkForUpdates({ manual: false })
  expect(u.getUpdaterState()).toBe(before)
})

it('startUpdateChecks does nothing in dev', async () => {
  vi.stubEnv('DEV', true)
  const stop = u.startUpdateChecks()
  await vi.advanceTimersByTimeAsync(u.FIRST_CHECK_MS)
  expect(check).not.toHaveBeenCalled()
  stop()
})

it('startUpdateChecks does nothing outside Tauri', async () => {
  vi.stubEnv('DEV', false)
  const { isTauri } = (await import('@tauri-apps/api/core')) as unknown as { isTauri: Mock }
  isTauri.mockReturnValueOnce(false)
  const stop = u.startUpdateChecks()
  await vi.advanceTimersByTimeAsync(u.FIRST_CHECK_MS)
  expect(check).not.toHaveBeenCalled()
  stop()
})

it('startUpdateChecks: first check after 10 s, then daily', async () => {
  vi.stubEnv('DEV', false)
  check.mockResolvedValue(null)
  const stop = u.startUpdateChecks()
  await vi.advanceTimersByTimeAsync(u.FIRST_CHECK_MS - 1)
  expect(check).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(check).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(u.CHECK_EVERY_MS)
  expect(check).toHaveBeenCalledTimes(2)
  stop()
})
