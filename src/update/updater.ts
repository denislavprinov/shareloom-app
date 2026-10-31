// App updates: a launch check after FIRST_CHECK_MS, then one a day, plus manual checks. A found update downloads in
// the background; nothing installs until the person chooses Restart. Before the install every loom stops, because
// on Windows NSIS can't replace a running (locked) `shareloom-llama-server.exe`, and the updater only calls
// `cleanup_before_exit()` before it runs the installer.
import { isTauri } from '@tauri-apps/api/core'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater'
import { runtimeStatus, runtimeSync } from '../ipc/commands'

export type UpdaterState =
  | { kind: 'idle' }
  | { kind: 'checking' }                                   // manual checks only
  | { kind: 'up-to-date' }                                 // after a manual check
  | { kind: 'downloading'; version: string; percent: number | null }
  | { kind: 'ready'; version: string }
  | { kind: 'installing'; version: string }
  | { kind: 'error'; message: string }                     // manual checks and installs only

export const FIRST_CHECK_MS = 10_000
export const CHECK_EVERY_MS = 86_400_000
/** Plan 3's `runtime_sync([])` stops every sidecar within 6 s; this leaves headroom. */
export const STOP_WAIT_MS = 10_000
export const STOP_POLL_MS = 500
export const CHECK_FAILED = 'Couldn’t check for updates. Try again later.'
export const INSTALL_FAILED = 'Couldn’t install the update. Try again later.'

const CHECK_TIMEOUT_MS = 30_000   // a stalled check would keep `busy` set and block Restart

let state: UpdaterState = { kind: 'idle' }
const listeners = new Set<() => void>()
let busy = false                   // a check, download or install runs; launch checks stay `idle` meanwhile
let pending: Update | null = null  // the downloaded update, kept for Restart
let updating = false
const updatingListeners = new Set<(updating: boolean) => void>()

function set(next: UpdaterState) {
  state = next
  for (const cb of listeners) cb()
}

function setUpdating(next: boolean) {
  if (updating === next) return
  updating = next
  for (const cb of updatingListeners) cb(next)
}

/** The same object until the state changes (it backs `useSyncExternalStore`). */
export const getUpdaterState = (): UpdaterState => state

export function subscribeUpdater(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** True from Restart until the install fails: the runtime driver pushes nothing meanwhile. */
export const isUpdating = (): boolean => updating

export function onUpdatingChange(cb: (updating: boolean) => void): () => void {
  updatingListeners.add(cb)
  return () => {
    updatingListeners.delete(cb)
  }
}

/** Checks for an update and downloads a found one. Ignored while a check, download or install runs. */
export async function checkForUpdates({ manual }: { manual: boolean }): Promise<void> {
  if (busy) return
  busy = true
  try {
    if (manual) set({ kind: 'checking' })
    const update = await check({ timeout: CHECK_TIMEOUT_MS })
    if (!update) {
      // Nothing newer: a held update was rolled back (`latest.json` reverted), so drop it rather than install it.
      const dropped = pending
      pending = null
      if (dropped) void dropped.close().catch(() => {})
      if (manual) set({ kind: 'up-to-date' })
      else if (dropped) set({ kind: 'idle' })
      return
    }
    const version = update.version
    // Keyed on the held update, not the state: a manual check has just set `checking`.
    if (pending && pending.version === version) {
      void update.close().catch(() => {})   // already downloaded: free the new handle
      set({ kind: 'ready', version })
      return
    }
    let total: number | null = null
    let got = 0
    set({ kind: 'downloading', version, percent: null })
    await update.download((e: DownloadEvent) => {
      if (e.event === 'Started') total = e.data.contentLength ?? null
      if (e.event !== 'Progress') return
      got += e.data.chunkLength
      const percent = total ? Math.min(100, Math.floor((got / total) * 100)) : null
      if (state.kind === 'downloading' && state.percent !== percent) set({ kind: 'downloading', version, percent })
    })
    const replaced = pending
    pending = update
    if (replaced) void replaced.close().catch(() => {})
    set({ kind: 'ready', version })
  } catch {
    if (pending) set({ kind: 'ready', version: pending.version })   // keep offering the update already downloaded
    else set(manual ? { kind: 'error', message: CHECK_FAILED } : { kind: 'idle' })
  } finally {
    busy = false
  }
}

const stopped = (s: string) => s === 'idle' || s === 'paused' || s === 'error'

/** Empties the core's desired state, then waits until no loom runs, for at most STOP_WAIT_MS. */
async function stopLooms(): Promise<void> {
  try {
    await runtimeSync([])
  } catch {
    // the polls below still wait for the stop
  }
  for (let waited = 0; ; waited += STOP_POLL_MS) {
    const status = await runtimeStatus().catch(() => null)
    if (status && status.looms.every((l) => stopped(l.state))) return
    if (waited >= STOP_WAIT_MS) return
    await new Promise((r) => setTimeout(r, STOP_POLL_MS))
  }
}

/** Stops the looms, installs the downloaded update and relaunches. Only while `ready`; a second click is ignored. */
export async function restartToUpdate(): Promise<void> {
  if (busy || state.kind !== 'ready' || !pending) return
  const update = pending
  busy = true
  set({ kind: 'installing', version: state.version })
  setUpdating(true)
  try {
    await stopLooms()
    await update.install()   // Windows: exits the app; the passive installer restarts it
    await relaunch()
  } catch {
    setUpdating(false)
    set({ kind: 'error', message: INSTALL_FAILED })
  } finally {
    busy = false
  }
}

/** The launch check after FIRST_CHECK_MS, then one every CHECK_EVERY_MS. Off in dev and outside Tauri. */
export function startUpdateChecks(): () => void {
  if (import.meta.env.DEV || !isTauri()) return () => {}
  let every: ReturnType<typeof setInterval> | undefined
  const first = setTimeout(() => {
    void checkForUpdates({ manual: false })
    every = setInterval(() => {
      void checkForUpdates({ manual: false })
    }, CHECK_EVERY_MS)
  }, FIRST_CHECK_MS)
  return () => {
    clearTimeout(first)
    clearInterval(every)
  }
}
